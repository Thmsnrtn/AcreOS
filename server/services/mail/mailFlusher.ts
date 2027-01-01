/**
 * Mail flusher worker (product-truth audit — the "charged-but-never-sent" fix).
 *
 * The /api/outreach/mail endpoint persists a `mail_shipments` row (status
 * `queued`), per-recipient `mail_shipment_pieces` (status `pending`), and debits
 * the customer's credit pool — then waits out a 30-minute hold window so the
 * send can be CANCELLED. The audit found there was NO worker on the other side:
 * once the window passed, queued shipments sat forever — charged, never mailed.
 *
 * This is that worker. Every cycle it atomically CLAIMS due shipments
 * (`queued` + `leaves_at <= now`, FOR UPDATE SKIP LOCKED so two workers never
 * double-fire), routes each through the real MailRouter → Lob, writes the
 * provider piece ids back, and marks the shipment `sent`. On a send FAILURE it
 * marks the shipment `failed` and REFUNDS the exact enqueue debit — the
 * load-bearing guarantee: a shipment is never charged-without-sent.
 *
 * The piece↔result mapping is by INDEX: lobAdapter.send emits results in the
 * same order it consumes `shipment.pieces`, and we build that array in the
 * pieces' `id` order. Config/identity failures (the common case) throw BEFORE
 * any piece is sent, so refund-full-on-failure is honest.
 *
 * A RESTART half-way loses nothing (2027-01-01). Mailings are claimed one at a
 * time, each piece is marked just before it is handed over and saved as soon as
 * it is accepted, and a mailing no worker has touched for STALE_AFTER_MS is
 * taken over with only the pieces that never left. The one piece whose answer
 * was lost is never sent again on a guess: a letter's answer is looked up in the
 * outward-action ledger, and anything still unknown is told to the team.
 */

import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "../../db";
import { leads, mailShipments, mailShipmentPieces, marketingSpend, organizations } from "@shared/schema";
import { MailRouter, PartialMailSendError, type PieceHandoff, type MailShipment, type MailPiece, type MailShipmentSpeed, type MailProviderName } from "./router";
import { qrRedirectUrl } from "./qrCodes";
import { refundPoolDebit } from "../creditPool";
import { logger } from "../../utils/logger";
import { leadMayBeMailedSql } from "../leadContactability";
import { mergeMailCopy } from "@shared/parcel/ownerName";
import type { ReturnAddress } from "@shared/outreach/returnAddress";
import { returnAddressChangedSince } from "./returnAddress";
import { scheduledWorkMayRunFilter } from "../orgOperating";
import { clock } from "../../utils/clock";
import { isShuttingDown } from "../../utils/shutdown";
import { PRINTING_UNKNOWN } from "@shared/outreach/mailFailure";
import { assertWritablePatch } from "../../utils/patch";

/** Minimal shipment shape the flusher needs (raw claim row OR a mapped row). */
export interface FlushShipment {
  id: number;
  organizationId: number;
  pieceType: string;
  speed: string;
  copySnapshot: string | null;
  debitEventKey: string | null;
  debitedCents: number | null;
  /** Pieces the debit paid for — the denominator of every per-piece refund share. */
  pieceCount?: number | null;
  /** The provider the shipment was quoted and funded for. */
  provider?: string | null;
  /** How the shipment is paid for (mail_shipments.funding_lane; null = queued before it was recorded). */
  fundingLane?: string | null;
  /**
   * Taken over from a worker that stopped while sending it. `unmarked`: from one
   * that did not yet record pieces as it went, so any of them may be printed.
   */
  resumed?: "marked" | "unmarked";
  /** The return address it was queued under (null = queued before it was kept). */
  returnAddress?: ReturnAddress | null;
  /** For the notice when it fails: what the customer called it, and who queued it. */
  label?: string | null;
  createdByUserId?: string | null;
}

export interface FlushPiece {
  id: number;
  recipientName: string | null;
  addressLine1: string;
  city: string;
  state: string;
  zip: string;
  /**
   * The per-piece attribution code minted at queue time
   * (`mail_shipment_pieces.qr_code`). NULL when this deployment has no
   * signing secret, or when the piece predates instrumentation — in which
   * case nothing about attribution is printed and every downstream surface
   * reports the piece as "not instrumented".
   */
  qrCode?: string | null;
}

/**
 * The response block actually PRINTED on an instrumented piece.
 *
 * Wave B audit (2026-07-29): the QR short code was minted, stored and read
 * back by the analytics surfaces, but NOTHING ever put it on the paper — the
 * flusher selected five address columns and fanned only the copy snapshot
 * into the provider payload. `/r/:code` was therefore unreachable by the one
 * person it exists for (the human holding the postcard), so
 * `qr_scan_count` could only ever stay zero while the API reported
 * `qrTrackingEnabled: true`. This is the missing half.
 *
 * It prints the short link as TEXT, not as a QR image: this codebase has no
 * QR encoder and inventing one here would be a bigger change than the audit
 * warrants. A typed short link is a real, honest attribution path — a scan of
 * it is a scan — and the day a renderer lands it draws from the same code.
 */
export function responseBlockHtml(qrCode: string | null | undefined): string {
  if (!qrCode) return "";
  const url = qrRedirectUrl(qrCode);
  // The code is `[0-9a-z]+-[0-9a-z]{8}` by construction (services/mail/qrCodes.ts)
  // and the base URL is operator config, so there is nothing to escape — but
  // keep the markup trivial so no template engine can be tricked by it.
  return (
    `<div class="acreos-response-block">` +
    `<p>Respond online: <strong>${url.replace(/^https?:\/\//i, "")}</strong></p>` +
    `</div>`
  );
}

/**
 * Pure: map a persisted shipment + its pending pieces into the router's
 * MailShipment. The copy snapshot is fanned to every piece's content vars (the
 * lob adapter reads htmlContent for letters, frontHtml/backHtml for
 * postcards). An instrumented piece also carries its response block — on the
 * BACK for postcards (the front is the operator's artwork) and appended to the
 * body for letters. Pieces keep their DB order so the router's index-aligned
 * result maps straight back.
 */
export function buildRouterShipment(ship: FlushShipment, pieces: FlushPiece[]): MailShipment {
  const copy = ship.copySnapshot ?? "";
  const mailPieces: MailPiece[] = pieces.map((p) => {
    const [firstName, ...rest] = (p.recipientName ?? "").trim().split(/\s+/);
    const responseBlock = responseBlockHtml(p.qrCode);
    // Per piece: the same merge the composer's preview renders.
    const pieceCopy = mergeMailCopy(copy, { name: p.recipientName, city: p.city, state: p.state }, { html: true });
    return {
      recipient: {
        firstName: firstName || undefined,
        lastName: rest.length ? rest.join(" ") : undefined,
        address1: p.addressLine1,
        city: p.city,
        state: p.state,
        zip: p.zip,
      },
      pieceType: ship.pieceType as MailPiece["pieceType"],
      pieceRef: `mail_piece:${p.id}`,
      vars: {
        htmlContent: pieceCopy + responseBlock,
        frontHtml: pieceCopy,
        backHtml: responseBlock,
      },
    };
  });
  return {
    customerId: ship.organizationId,
    organizationId: ship.organizationId,
    pieces: mailPieces,
    speed: ship.speed as MailShipmentSpeed,
    personalizationRequired: false,
    feature: "outreach_mail_queue",
    // Only a shipment recorded as HOUSE-PREPAID (purchased credits debited at
    // queue for every piece) skips the per-piece charge at send; the flusher
    // returns the share of any piece that cost RangeMeridian nothing. Anything else
    // — a house letter charged at send, an own-key or pool-funded shipment —
    // is charged (or not) by the lane it resolves to at send.
    housePrepaid: ship.fundingLane === "house_prepaid" || (ship.fundingLane == null && (ship.debitedCents ?? 0) > 0 && ship.provider === "lob"),
    // Only the provider it was quoted and funded for: a shipment never falls
    // through to another provider or lane nobody paid for.
    ...(ship.provider ? { onlyProviders: [ship.provider as MailProviderName] } : {}),
  };
}

const router = new MailRouter();

/** Refund the exact enqueue debit for a shipment that did not (fully) send. */
async function refundShipment(ship: FlushShipment, reason: string, alreadyRefundedCents = 0): Promise<void> {
  if (!ship.debitEventKey || !ship.debitedCents || ship.debitedCents <= 0) return;
  await refundPoolDebit({
    organizationId: ship.organizationId,
    originalEventId: ship.debitEventKey,
    amountCents: ship.debitedCents - alreadyRefundedCents,
    reason,
  }).catch((err) =>
    logger.error("[mailFlusher] refund failed", err instanceof Error ? err : undefined, {
      metadata: { shipmentId: ship.id },
    }),
  );
}

/**
 * D4 (founder decision 2026-07-11): a FREE-tier org's send rides the capped
 * free first-send allowance, so its real postage cost is OUR acquisition
 * spend — book it into the marketing_spend ledger (channel "other",
 * campaignRef tags it machine-readably) so CAC math sees it. Actuals only:
 * booked on successful send, from the locked quote total, never at queue
 * time. Idempotent per shipment via the campaignRef tag. Best-effort — a
 * ledger hiccup must never fail a sent shipment.
 *
 * A shipment the org PAID for (house mail is pre-paid from purchased credits,
 * founder decision 2026-10-17 B) is not acquisition spend and is not booked.
 */
async function bookFreeSendAcquisitionCogs(ship: FlushShipment): Promise<void> {
  // Only a RangeMeridian-funded allowance (the credit pool) is acquisition spend.
  // House mail is paid by the org (purchased credits — at queue or per piece
  // at send) and an own-key shipment by the org's own Lob account.
  if (ship.fundingLane != null && ship.fundingLane !== "pool") return;
  if ((ship.debitedCents ?? 0) > 0) return;
  try {
    const [org] = await db
      .select({ tier: organizations.subscriptionTier })
      .from(organizations)
      .where(eq(organizations.id, ship.organizationId));
    if (((org?.tier ?? "free").toLowerCase()) !== "free") return;

    const [row] = await db
      .select({ totalCents: mailShipments.totalCents })
      .from(mailShipments)
      .where(eq(mailShipments.id, ship.id));
    const totalCents = row?.totalCents ?? 0;
    if (totalCents <= 0) return;

    const campaignRef = `free_first_send:ship=${ship.id}`;
    const existing = await db
      .select({ id: marketingSpend.id })
      .from(marketingSpend)
      .where(eq(marketingSpend.campaignRef, campaignRef));
    if (existing.length > 0) return;

    await db.insert(marketingSpend).values({
      channel: "other",
      amountCents: totalCents,
      spentAt: clock.now(),
      source: "autopilot",
      campaignRef,
      note: `Free first-send postage (D4 acquisition COGS) — org ${ship.organizationId}, shipment ${ship.id}`,
    });
  } catch (err) {
    logger.error("[mailFlusher] free-send COGS booking failed (send unaffected)", err instanceof Error ? err : undefined, {
      metadata: { shipmentId: ship.id },
    });
  }
}

/** Share of the shipment's debit that `pieces` of it paid for. */
function debitShareCents(ship: FlushShipment, pieces: number): number {
  const total = ship.pieceCount && ship.pieceCount > 0 ? ship.pieceCount : null;
  if (!ship.debitedCents || ship.debitedCents <= 0 || !total || pieces <= 0) return 0;
  return Math.floor((ship.debitedCents * pieces) / total);
}

/**
 * The hold exists so a send can be stopped. A seller who texts STOP (or is
 * deleted) AFTER the queue and before the provider handoff must not be
 * mailed: the queue's suppression check ran 30 minutes ago. Returns the
 * pending pieces whose lead is now suppressed; a piece with no lead (legacy
 * rows) is not second-guessed. Quality directive 2026-09-29.
 */
async function suppressedPieceIds(
  ship: FlushShipment,
  pieces: Array<{ id: number; leadId: number | null }>,
): Promise<Set<number>> {
  const leadIds = Array.from(new Set(pieces.map((p) => p.leadId).filter((x): x is number => x != null)));
  if (leadIds.length === 0) return new Set();
  const live = await db
    .select({ id: leads.id })
    .from(leads)
    .where(
      and(
        eq(leads.organizationId, ship.organizationId),
        inArray(leads.id, leadIds),
        sql`${leads.deletedAt} IS NULL`,
        leadMayBeMailedSql(),
      ),
    );
  const mailable = new Set(live.map((l) => l.id));
  return new Set(pieces.filter((p) => p.leadId != null && !mailable.has(p.leadId)).map((p) => p.id));
}

/**
 * The org's first PHYSICAL mail: a provider accepted a live piece. Recorded
 * here, from the provider's acceptance — not at queue time (the hold can be
 * cancelled, the provider can refuse) and never for a test-key send. Only
 * Lob and PostGrid distinguish live from test keys; any other provider's
 * acceptance is not claimed as live.
 */
async function recordFirstLiveLetter(ship: FlushShipment, provider: string, acceptedPieces: number): Promise<void> {
  if (acceptedPieces <= 0) return;
  let live = false;
  if (provider === "lob") live = (await import("./providers/lob")).lobSendsLive();
  else if (provider === "postgrid") {
    // PostGrid is own-key only (mail/mailLane.ts): the org's key decides.
    const { getByokCredential } = await import("../byok/key-vault");
    const key = await getByokCredential({ organizationId: ship.organizationId, channel: "postgrid" }, { touchLastUsed: false }).catch(() => null);
    live = (key ?? "").startsWith("live_");
  }
  if (!live) return;
  try {
    const { recordActivationEventAsync } = await import("../activation");
    recordActivationEventAsync({
      orgId: ship.organizationId,
      eventName: "first_letter_sent",
      eventValue: { shipmentId: ship.id, provider, acceptedPieces, source: "mail_flusher:provider_accepted" },
    });
  } catch {
    /* telemetry never fails a sent shipment */
  }
}

/**
 * Send one claimed shipment through the router; writeback or fail+refund.
 *
 * TENANCY. Every query below is pinned with `eq(<table>.organizationId,
 * ship.organizationId)` alongside the id. The claim query in
 * `flushDueMailShipments` already RETURNS `organization_id`, so the org is
 * carried in the `ship` row this function is handed — it was simply never put
 * in a WHERE clause. That made the safety of a send, a piece-status
 * writeback, a refund and a COGS booking depend on the ONE caller having
 * claimed the rows itself; a second caller passing a hand-built
 * `FlushShipment` would have mailed, and refunded against, another tenant's
 * shipment. `mail_shipments.organization_id` and
 * `mail_shipment_pieces.organization_id` are both NOT NULL, so the predicate
 * always applies and an org-mismatched `ship` now writes nothing.
 */
async function flushOne(ship: FlushShipment): Promise<"sent" | "failed" | "stopped"> {
  const before = ship.resumed ? await settleInterrupted(ship) : NOTHING_BEFORE;
  const pieces = await db
    .select({
      id: mailShipmentPieces.id,
      recipientName: mailShipmentPieces.recipientName,
      addressLine1: mailShipmentPieces.addressLine1,
      city: mailShipmentPieces.city,
      state: mailShipmentPieces.state,
      zip: mailShipmentPieces.zip,
      // Wave B audit fix: without this column the minted code never reached
      // the printed piece, so the public /r/:code scan path was unreachable.
      qrCode: mailShipmentPieces.qrCode,
      leadId: mailShipmentPieces.leadId,
    })
    .from(mailShipmentPieces)
    .where(
      and(
        eq(mailShipmentPieces.shipmentId, ship.id),
        eq(mailShipmentPieces.organizationId, ship.organizationId),
        eq(mailShipmentPieces.status, "pending"),
      ),
    )
    .orderBy(asc(mailShipmentPieces.id));

  // ── 0. Suppression during the hold. ─────────────────────────────────────
  let suppressedRefundCents = 0;
  const suppressed = await suppressedPieceIds(ship, pieces as Array<{ id: number; leadId: number | null }>);
  if (suppressed.size > 0) {
    await db
      .update(mailShipmentPieces)
      .set({ status: "suppressed" })
      .where(
        and(
          inArray(mailShipmentPieces.id, Array.from(suppressed)),
          eq(mailShipmentPieces.organizationId, ship.organizationId),
        ),
      );
    suppressedRefundCents = debitShareCents(ship, suppressed.size);
    if (ship.debitEventKey && suppressedRefundCents > 0) {
      await refundPoolDebit({
        organizationId: ship.organizationId,
        // Its own refund key: the refund ledger keeps ONE refund per event, and
        // a later partial-send refund must not be swallowed by this one.
        // The debit itself; this refund's own key keeps it apart from a
        // later failure refund of the same shipment (audit of 1694a0b).
        originalEventId: ship.debitEventKey,
        // One key gives back once, so those left out after a restart have their own.
        refundKey: `${ship.debitEventKey}:${before.suppressed > 0 ? "suppressed_later" : "suppressed"}:refund`,
        amountCents: suppressedRefundCents,
        reason: `${suppressed.size} piece(s) not sent — the recipient opted out or was removed during the hold`,
      }).catch((e) =>
        logger.error("[mailFlusher] suppression refund failed", e instanceof Error ? e : undefined, {
          metadata: { shipmentId: ship.id },
        }),
      );
    }
    logger.info(`[mailFlusher] shipment ${ship.id}: ${suppressed.size} piece(s) suppressed during the hold`);
    for (let i = pieces.length - 1; i >= 0; i--) if (suppressed.has(pieces[i].id)) pieces.splice(i, 1);
    if (pieces.length === 0 && before.mailed + before.unsure === 0) {
      await db
        .update(mailShipments)
        .set({ status: "cancelled", cancelledAt: clock.now(), cancellationReason: "every recipient opted out or was removed during the hold" })
        .where(and(eq(mailShipments.id, ship.id), eq(mailShipments.organizationId, ship.organizationId)));
      return "sent";
    }
  }

  if (pieces.length === 0 && before.unsure > 0) {
    await sayPrintingUnknown(ship, before.mailed, before.unsure);
    return before.mailed > 0 ? "sent" : "failed";
  }
  if (pieces.length === 0) {
    // Nothing to send (already flushed / empty) — mark sent, no charge change.
    await db
      .update(mailShipments)
      .set({ status: "sent", sentAt: clock.now() })
      .where(and(eq(mailShipments.id, ship.id), eq(mailShipments.organizationId, ship.organizationId)));
    return "sent";
  }

  // ── 0b. What must still be true when the hold ends. Asked before anything is
  //    handed over, so nothing was billed and the whole charge goes back. ──
  const cannotGo = ship.copySnapshot?.trim()
    ? await returnAddressChangedSince(ship.organizationId, ship.returnAddress)
    : "This mailing has no message, so nothing was mailed. Write one, then send again.";
  const keptCents = suppressedRefundCents + debitShareCents(ship, before.suppressed);
  const failTheRest = (reason: string, firstMayBeBilled: boolean) =>
    before.mailed + before.unsure > 0
      ? settlePartialShipment(
          ship,
          pieces,
          { provider: ship.provider ?? null, accepted: [], causeMessage: reason, failedPieceNotBilled: !firstMayBeBilled },
          before,
        )
      : failUnsentShipment(ship, pieces.length, reason, keptCents + (firstMayBeBilled ? debitShareCents(ship, 1) : 0));
  if (cannotGo) return failTheRest(cannotGo, false);

  // ── 1. The provider call. Only a failure HERE — nothing accepted — is a
  //    whole-shipment failure with a full refund (DEFECT-0105). ──────────
  let route: Awaited<ReturnType<MailRouter["route"]>>;
  const handoff = handoffFor(ship, pieces);
  try {
    route = await router.route({ ...buildRouterShipment(ship, pieces as FlushPiece[]), handoff });
  } catch (err) {
    if (handoff.stoppedFor) {
      // Nothing more was handed over, and nothing is settled: the pieces that
      // went are saved, and the next run sends the rest.
      if (err instanceof PartialMailSendError) await recordFirstLiveLetter(ship, err.provider, err.accepted.length);
      if (handoff.stoppedFor === "shutdown") await releaseForNextWorker(ship);
      logger.info(`[mailFlusher] shipment ${ship.id} stopped part-way (${handoff.stoppedFor}); the rest goes on a later run`);
      return "stopped";
    }
    if (err instanceof PartialMailSendError) {
      await recordFirstLiveLetter(ship, err.provider, err.accepted.length);
      return settlePartialShipment(ship, pieces, err, before);
    }
    const reason = err instanceof Error ? err.message : String(err);
    // Nothing was accepted. Every piece after the first was never attempted;
    // the FIRST may have been billed when the provider's answer was not a
    // certain rejection (a timeout, a 5xx) — its share is then kept.
    const { providerDidNotBill } = await import("./mailLane");
    return failTheRest(reason, !providerDidNotBill(err));
  }

  // ── 2. Everything below runs AFTER the provider accepted every piece. A
  //    failure here is a bookkeeping failure on mail that WAS sent: it is
  //    logged loudly with the provider ids for reconciliation and is never
  //    turned into "failed" + a refund, which used to reverse the charge on
  //    printed mail. ───────────────────────────────────────────────────────
  const sentPieces = route.result.pieces;
  try {
    // Index-aligned writeback (lobAdapter preserves order).
    for (let i = 0; i < pieces.length; i++) {
      const providerPieceId = sentPieces[i]?.providerPieceId ?? null;
      await db
        .update(mailShipmentPieces)
        .set({ status: "sent", providerPieceId })
        .where(
          and(
            eq(mailShipmentPieces.id, pieces[i].id),
            eq(mailShipmentPieces.organizationId, ship.organizationId),
          ),
        );
    }
    await db
      .update(mailShipments)
      .set({ status: "sent", sentAt: clock.now(), provider: route.chosenProvider })
      .where(and(eq(mailShipments.id, ship.id), eq(mailShipments.organizationId, ship.organizationId)));
  } catch (err) {
    logger.error(
      "[mailFlusher] provider ACCEPTED the shipment but the write-back failed — NOT refunded; reconcile by provider piece id",
      err instanceof Error ? err : undefined,
      {
        metadata: {
          shipmentId: ship.id,
          organizationId: ship.organizationId,
          provider: route.chosenProvider,
          providerPieceIds: sentPieces.map((p) => p.providerPieceId),
        },
      },
    );
    return "sent";
  }
  // Pre-paid pieces that cost RangeMeridian nothing (Lob's test environment, a
  // simulated send, or the org's own key at send) get their share back.
  const unbilled = Math.min(route.result.unbilledPieceCount ?? 0, sentPieces.length);
  if (unbilled > 0 && ship.debitEventKey && (ship.debitedCents ?? 0) > 0) {
    await refundPoolDebit({
      organizationId: ship.organizationId,
      originalEventId: ship.debitEventKey,
      refundKey: `${ship.debitEventKey}:unbilled:refund`,
      amountCents: debitShareCents(ship, unbilled),
      reason: `${unbilled} pre-paid piece(s) cost RangeMeridian nothing (test, simulated or own-key send)`,
    }).catch((e) =>
      logger.error("[mailFlusher] unbilled-piece refund failed", e instanceof Error ? e : undefined, { metadata: { shipmentId: ship.id } }),
    );
  }
  await bookFreeSendAcquisitionCogs(ship);
  await recordFirstLiveLetter(ship, route.chosenProvider, sentPieces.length);
  if (before.unsure > 0) await sayPrintingUnknown(ship, before.mailed + pieces.length, before.unsure);
  logger.info(`[mailFlusher] sent shipment ${ship.id} (${pieces.length} pieces via ${route.chosenProvider})`);
  // CP3 of Jarvis Phase 1 (Verified Act-and-Confirm) — after a REAL send,
  // enqueue an independent READ-ONLY verification of the shipment's own
  // record (piece accounting vs the locked quote, debit-ledger consistency,
  // compliance posture). Fire-and-forget: a verify hiccup must never fail a
  // shipment that already sent; verification only observes.
  void import("../solene/verifyQueue")
    .then(({ enqueueMailShipmentVerify }) => enqueueMailShipmentVerify(ship.id))
    .catch((err) =>
      logger.warn(
        `[mailFlusher] verify enqueue failed for shipment ${ship.id} (send unaffected): ${
          err instanceof Error ? err.message : String(err)
        }`,
      ),
    );
  return "sent";
}

/**
 * Nothing in this mailing went out: mark it and its pieces failed with the
 * reason, give back what was charged less `keptCents` (already given back, or
 * for a piece the provider may have billed), and tell the team.
 */
async function failUnsentShipment(ship: FlushShipment, unsentPieces: number, reason: string, keptCents: number): Promise<"failed"> {
  await db
    .update(mailShipmentPieces)
    .set({ status: "failed" })
    .where(
      and(
        eq(mailShipmentPieces.shipmentId, ship.id),
        eq(mailShipmentPieces.organizationId, ship.organizationId),
      ),
    );
  await db
    .update(mailShipments)
    .set({ status: "failed", cancellationReason: reason.slice(0, 500) })
    .where(and(eq(mailShipments.id, ship.id), eq(mailShipments.organizationId, ship.organizationId)));
  await refundShipment(
    ship,
    `mail send failed — refunded (never charge-without-send): ${reason.slice(0, 120)}`,
    keptCents,
  );
  logger.warn(`[mailFlusher] shipment ${ship.id} FAILED + refunded: ${reason}`);
  await tellTeamOfFailure(ship, { unsentPieces, mailedPieces: 0, reason });
  return "failed";
}

/** After the outcome and its refund are written. A notice that fails changes nothing about the mailing. */
async function tellTeamOfFailure(ship: FlushShipment, outcome: { unsentPieces: number; mailedPieces: number; unsurePieces?: number; reason: string }): Promise<void> {
  try {
    const { creditsReturnedFor } = await import("./mailRefundState");
    const { tellTeamMailingFailed } = await import("../teamNotices");
    const returned = await creditsReturnedFor(ship.organizationId, [ship]);
    await tellTeamMailingFailed({
      orgId: ship.organizationId,
      shipmentId: ship.id,
      label: ship.label ?? null,
      queuedBy: ship.createdByUserId ?? null,
      creditsReturned: returned.get(ship.id) ?? null,
      ...outcome,
    });
  } catch (err) {
    logger.warn(`[mailFlusher] shipment ${ship.id}: failure notice skipped`, err instanceof Error ? err : undefined);
  }
}

/**
 * A provider accepted the first k pieces and then failed (DEFECT-0105). The k
 * accepted pieces are printed: they are written back as `sent` with their
 * provider ids and are neither re-sent nor refunded. The rest are `failed`,
 * and ONLY their share of the debit is refunded. The shipment reads `sent`
 * (mail went out) with the partial outcome stated in its reason.
 */
async function settlePartialShipment(
  ship: FlushShipment,
  pieces: Array<{ id: number }>,
  err: Pick<PartialMailSendError, "accepted" | "causeMessage" | "failedPieceNotBilled"> & { provider: string | null },
  before: Before = NOTHING_BEFORE,
): Promise<"sent"> {
  const k = Math.min(err.accepted.length, pieces.length);
  for (let i = 0; i < pieces.length; i++) {
    const pieceScope = and(eq(mailShipmentPieces.id, pieces[i].id), eq(mailShipmentPieces.organizationId, ship.organizationId));
    if (i < k) {
      await db
        .update(mailShipmentPieces)
        .set({ status: "sent", providerPieceId: err.accepted[i].providerPieceId })
        .where(pieceScope);
    } else {
      await db.update(mailShipmentPieces).set({ status: "failed" }).where(pieceScope);
    }
  }
  const unsent = pieces.length - k;
  const mailed = before.mailed + k;
  const total = before.mailed + before.unsure + pieces.length;
  // The piece that failed may have been billed unless the provider certainly
  // rejected it; only pieces certainly not billed are refunded.
  const refundable = Math.max(0, unsent - (err.failedPieceNotBilled ? 0 : 1));
  const reason =
    // Whether the credits came back is read from the ledger, never written here.
    `${mailed} of ${total} piece(s) were mailed; ${unsent} could not be — ${err.causeMessage}`;
  await db
    .update(mailShipments)
    .set({ status: "sent", sentAt: clock.now(), provider: err.provider, cancellationReason: reason.slice(0, 500) })
    .where(and(eq(mailShipments.id, ship.id), eq(mailShipments.organizationId, ship.organizationId)));
  if (ship.debitEventKey && ship.debitedCents && ship.debitedCents > 0 && refundable > 0) {
    // Against the pieces the debit PAID for, not those left after suppression.
    const shareCents = ship.pieceCount ? debitShareCents(ship, refundable) : Math.floor((ship.debitedCents * refundable) / total);
    await refundPoolDebit({
      organizationId: ship.organizationId,
      originalEventId: ship.debitEventKey,
      amountCents: shareCents,
      reason: `mail partially sent — refunded ${refundable} of ${total} piece(s) not billed`,
    }).catch((e) =>
      logger.error("[mailFlusher] partial refund failed", e instanceof Error ? e : undefined, {
        metadata: { shipmentId: ship.id },
      }),
    );
  }
  logger.warn(`[mailFlusher] shipment ${ship.id} PARTIALLY sent: ${reason}`);
  await tellTeamOfFailure(ship, {
    unsentPieces: unsent + before.unsure,
    unsurePieces: before.unsure,
    mailedPieces: mailed,
    reason: err.causeMessage,
  });
  return "sent";
}

// ── A mailing another worker left part-way ─────────────────────────────────

/** What an earlier run already settled of a mailing this run has taken over. */
interface Before {
  mailed: number;
  /** Handed over, answer lost: may be printed. Neither sent again nor refunded. */
  unsure: number;
  suppressed: number;
}
const NOTHING_BEFORE: Before = { mailed: 0, unsure: 0, suppressed: 0 };

/**
 * Sort out the piece that was being handed over when the last worker stopped,
 * then count what it got done. A letter runs under a durable key, so its answer
 * is on record: accepted, or certainly not sent. Everything else stays unknown.
 */
async function settleInterrupted(ship: FlushShipment): Promise<Before> {
  const { recordedOutcome } = await import("../actions/outwardAction");
  if (ship.resumed === "unmarked") {
    await db
      .update(mailShipmentPieces)
      .set({ handedOverAt: clock.now() })
      .where(and(eq(mailShipmentPieces.shipmentId, ship.id), eq(mailShipmentPieces.organizationId, ship.organizationId), eq(mailShipmentPieces.status, "pending")));
  }
  // A Lob letter is on that record before it is handed over, so none means it never was.
  const noRecordMeansNotSent = ship.provider === "lob" && ship.pieceType.startsWith("letter");
  const handedOver = await db
    .select({ id: mailShipmentPieces.id })
    .from(mailShipmentPieces)
    .where(and(eq(mailShipmentPieces.shipmentId, ship.id), eq(mailShipmentPieces.organizationId, ship.organizationId), eq(mailShipmentPieces.status, "pending"), sql`${mailShipmentPieces.handedOverAt} IS NOT NULL`));
  for (const piece of handedOver) {
    const known = await recordedOutcome(ship.organizationId, "physical_mail.letter", `mail_piece:${piece.id}`);
    const patch =
      known?.status === "succeeded"
        ? { status: "sent", providerPieceId: known.externalId }
        : known?.status === "failed" || (!known && noRecordMeansNotSent)
          ? { handedOverAt: null }
          : { status: "failed" };
    await db
      .update(mailShipmentPieces)
      .set(assertWritablePatch(patch, "mail_shipment_pieces.settleHandedOver"))
      .where(and(eq(mailShipmentPieces.id, piece.id), eq(mailShipmentPieces.organizationId, ship.organizationId)));
  }
  // A piece this run failed for good is settled with its mailing in the same
  // pass, so 'failed' on a mailing still being sent is always a lost answer.
  const counts = await db
    .select({ status: mailShipmentPieces.status, n: sql<number>`count(*)::int` })
    .from(mailShipmentPieces)
    .where(and(eq(mailShipmentPieces.shipmentId, ship.id), eq(mailShipmentPieces.organizationId, ship.organizationId)))
    .groupBy(mailShipmentPieces.status);
  const before = { ...NOTHING_BEFORE };
  for (const { status, n } of counts) {
    if (status === "failed") before.unsure += n;
    else if (status === "suppressed") before.suppressed += n;
    else if (status !== "pending") before.mailed += n;
  }
  // The worker may have stopped between leaving people out and giving their
  // share back. Same key as then, so it is only ever given back once.
  const suppressedCents = debitShareCents(ship, before.suppressed);
  if (ship.debitEventKey && suppressedCents > 0) {
    await refundPoolDebit({
      organizationId: ship.organizationId,
      originalEventId: ship.debitEventKey,
      refundKey: `${ship.debitEventKey}:suppressed:refund`,
      amountCents: suppressedCents,
      reason: "opted out during the hold",
    });
  }
  return before;
}

/** The mailing is over and one piece's answer was lost. Say so on it, and tell the team. */
async function sayPrintingUnknown(ship: FlushShipment, mailed: number, unsure: number): Promise<void> {
  const reason = `${mailed} of ${mailed + unsure} piece(s) were mailed — ${PRINTING_UNKNOWN}`;
  await db
    .update(mailShipments)
    .set({ status: mailed > 0 ? "sent" : "failed", ...(mailed > 0 ? { sentAt: clock.now() } : {}), cancellationReason: reason })
    .where(and(eq(mailShipments.id, ship.id), eq(mailShipments.organizationId, ship.organizationId)));
  await tellTeamOfFailure(ship, { unsentPieces: unsure, unsurePieces: unsure, mailedPieces: mailed, reason: PRINTING_UNKNOWN });
}

/** Untouched for this long, a mailing being sent has no worker on it: one piece takes seconds. */
const STALE_AFTER_MS = 15 * 60 * 1000;

/** This process is stopping: whoever runs next may take the mailing over at once. */
async function releaseForNextWorker(ship: FlushShipment): Promise<void> {
  await db
    .update(mailShipments)
    .set({ sendingSince: new Date(0) })
    .where(and(eq(mailShipments.id, ship.id), eq(mailShipments.organizationId, ship.organizationId)));
}

class HandoffStoppedError extends Error {}

/** Marks each piece just before it is handed over, and saves it once accepted. */
function handoffFor(
  ship: FlushShipment,
  pieces: Array<{ id: number }>,
): PieceHandoff & { stoppedFor: "shutdown" | "not ours" | "no record" | null } {
  return {
    stoppedFor: null,
    async before(index) {
      if (isShuttingDown()) {
        this.stoppedFor = "shutdown";
        throw new HandoffStoppedError("The sender is stopping.");
      }
      const at = clock.now();
      // Without this record a piece could go twice, so no record, no handover.
      this.stoppedFor = "no record";
      await db
        .update(mailShipments)
        .set({ sendingSince: at })
        .where(and(eq(mailShipments.id, ship.id), eq(mailShipments.organizationId, ship.organizationId)));
      const ours = await db
        .update(mailShipmentPieces)
        .set({ handedOverAt: at })
        .where(and(eq(mailShipmentPieces.id, pieces[index].id), eq(mailShipmentPieces.organizationId, ship.organizationId), eq(mailShipmentPieces.status, "pending"), sql`${mailShipmentPieces.handedOverAt} IS NULL`))
        .returning({ id: mailShipmentPieces.id });
      if (ours.length === 0) {
        this.stoppedFor = "not ours";
        throw new HandoffStoppedError("Another worker has this mailing.");
      }
      this.stoppedFor = null;
    },
    async accepted(index, providerPieceId) {
      // Written again with the whole mailing below; this is what a restart leaves behind.
      await db
        .update(mailShipmentPieces)
        .set({ status: "sent", providerPieceId })
        .where(and(eq(mailShipmentPieces.id, pieces[index].id), eq(mailShipmentPieces.organizationId, ship.organizationId)))
        .catch((err: unknown) =>
          logger.error("[mailFlusher] accepted piece not saved as it went", err instanceof Error ? err : undefined, {
            metadata: { pieceId: pieces[index].id, providerPieceId },
          }),
        );
    },
  };
}

export interface FlushSummary {
  claimed: number;
  sent: number;
  failed: number;
}

/**
 * Claim one due mailing: one whose hold is over, or one a stopped worker left
 * part-way. One at a time, so a restart leaves the others queued. A mailing
 * claimed before `sending_since` existed is taken over a day after it was due.
 */
async function claimNextShipment(now: Date): Promise<FlushShipment | null> {
  // A read-only account's mailings are not claimed: they stay as they are, paid
  // for, and go out when the account is back.
  const claimed = await db.execute(sql`
    UPDATE mail_shipments s SET status = 'sending', sending_since = ${clock.now()}
    FROM mail_shipments prior
    WHERE prior.id = s.id AND s.id = (
      SELECT id FROM mail_shipments
      WHERE (
          (status = 'queued' AND leaves_at <= ${now})
          OR (status = 'sending' AND coalesce(sending_since, leaves_at + interval '1 day') < ${new Date(now.getTime() - STALE_AFTER_MS)})
        )
        AND organization_id IN (${db.select({ id: organizations.id }).from(organizations).where(scheduledWorkMayRunFilter())})
      ORDER BY leaves_at ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    )
    RETURNING s.id, s.organization_id, s.piece_type, s.speed, s.copy_snapshot, s.debit_event_key, s.debited_cents, s.piece_count,
      s.provider, s.funding_lane, s.audience_filter, s.label, s.created_by_user_id, prior.status AS was, prior.sending_since AS was_sending_since
  `);
  const rows: any[] = Array.isArray(claimed) ? claimed : ((claimed as { rows?: unknown[] })?.rows ?? []);
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id,
    organizationId: r.organization_id,
    pieceType: r.piece_type,
    speed: r.speed,
    copySnapshot: r.copy_snapshot ?? null,
    debitEventKey: r.debit_event_key ?? null,
    debitedCents: r.debited_cents ?? null,
    pieceCount: r.piece_count ?? null,
    provider: r.provider ?? null,
    fundingLane: r.funding_lane ?? null,
    returnAddress: r.audience_filter?.returnAddress ?? null,
    label: r.label ?? null,
    createdByUserId: r.created_by_user_id ?? null,
    resumed: r.was !== "sending" ? undefined : r.was_sending_since ? "marked" : "unmarked",
  };
}

/**
 * Claim + flush all due mail shipments. Atomic claim (queued→sending, FOR
 * UPDATE SKIP LOCKED) makes it safe to run on every worker; bounded batch so a
 * single cycle can't run unbounded. Best-effort per shipment — one failure
 * never blocks the rest.
 */
export async function flushDueMailShipments(now: Date = clock.now(), limit = 50): Promise<FlushSummary> {
  // ── Outreach stop-loss gate (founder rulings #4/#5, 2026-07-28) ──────────
  // Checked BEFORE claiming so a paused cycle leaves every due shipment in
  // 'queued' — skipped, never dropped, never marked failed, never refunded.
  // getOutreachStopLossStatus never throws and fails CLOSED (unreadable
  // ledger → paused) per the capitalTracker precedent.
  const { getOutreachStopLossStatus, notifyOutreachPausedOnce } = await import("../outreachStopLoss");
  const stopLoss = await getOutreachStopLossStatus();
  if (stopLoss.paused) {
    logger.warn("[mailFlusher] outreach stop-loss paused — leaving due shipments queued", {
      metadata: {
        reason: stopLoss.reason,
        lineCents: stopLoss.lineCents,
        mtdSpendCents: stopLoss.mtdSpendCents,
        monthKey: stopLoss.monthKey,
      },
    });
    void notifyOutreachPausedOnce(stopLoss);
    return { claimed: 0, sent: 0, failed: 0 };
  }

  let claimed = 0;
  let sent = 0;
  let failed = 0;
  const seen = new Set<number>();
  while (claimed < limit && !isShuttingDown()) {
    const ship = await claimNextShipment(now);
    // One mailing is worked on once a cycle, whatever state it is left in.
    if (!ship || seen.has(ship.id)) break;
    seen.add(ship.id);
    claimed++;
    try {
      const outcome = await flushOne(ship);
      if (outcome === "sent") sent++;
      else if (outcome === "failed") failed++;
    } catch (err) {
      // A flushOne that throws OUTSIDE the send (e.g. a DB write error) leaves
      // the shipment 'sending'. Once it has gone stale a later cycle takes it over.
      failed++;
      logger.error("[mailFlusher] flushOne threw unexpectedly", err instanceof Error ? err : undefined, {
        metadata: { shipmentId: ship.id },
      });
    }
  }
  if (claimed > 0) logger.info(`[mailFlusher] cycle: claimed=${claimed} sent=${sent} failed=${failed}`);
  return { claimed, sent, failed };
}
