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
 *
 * ONE WORKER SETTLES A MAILING. `sending_since` is the hold: each run remembers
 * the value it last wrote and moves it on only while it is still there. A run
 * whose print call hung until another took the mailing over finds it changed,
 * and writes no outcome and no refund (audit of 1858, 2027-01-01).
 *
 * The outcome is written in an order that can be cut anywhere: the pieces, then
 * what comes back, then the mailing itself. Until that last write the next run
 * finds the same pieces and the same refunds, each of which is made only once.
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
  /** The `sending_since` this run last wrote. Anything else there, and another run has the mailing. */
  heldSince?: Date;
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
async function flushOne(ship: FlushShipment): Promise<Outcome> {
  const done = ship.resumed ? await settleInterrupted(ship) : { ...NOTHING_DONE };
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
    done.suppressed += suppressed.size; // their share comes back when the mailing ends
    logger.info(`[mailFlusher] shipment ${ship.id}: ${suppressed.size} piece(s) suppressed during the hold`);
    for (let i = pieces.length - 1; i >= 0; i--) if (suppressed.has(pieces[i].id)) pieces.splice(i, 1);
  }
  // Nothing left to send: an earlier run got it all done, or everyone opted out.
  if (pieces.length === 0) return finish(ship, done);

  // ── 0b. What must still be true when the hold ends. Asked before anything is
  //    handed over, so nothing was billed and the whole charge goes back. ──
  const cannotGo = ship.copySnapshot?.trim()
    ? await returnAddressChangedSince(ship.organizationId, ship.returnAddress)
    : "This mailing has no message, so nothing was mailed. Write one, then send again.";
  if (cannotGo) return endPartWay(ship, pieces, done, { accepted: [], reason: cannotGo, failedPieceNotBilled: true });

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
      // Nobody is on it any more: whoever runs next may take it over at once.
      if (handoff.stoppedFor === "shutdown") await keepHold(ship, new Date(0));
      logger.info(`[mailFlusher] shipment ${ship.id} stopped part-way (${handoff.stoppedFor}); the rest goes on a later run`);
      return "stopped";
    }
    if (err instanceof PartialMailSendError) {
      await recordFirstLiveLetter(ship, err.provider, err.accepted.length);
      done.unbilled += handoff.unbilled;
      return endPartWay(ship, pieces, done, { provider: err.provider, accepted: err.accepted, reason: err.causeMessage, failedPieceNotBilled: err.failedPieceNotBilled });
    }
    const reason = err instanceof Error ? err.message : String(err);
    // Nothing was accepted. Every piece after the first was never attempted;
    // the FIRST may have been billed when the provider's answer was not a
    // certain rejection (a timeout, a 5xx) — its share is then kept.
    const { providerDidNotBill } = await import("./mailLane");
    return endPartWay(ship, pieces, done, { accepted: [], reason, failedPieceNotBilled: providerDidNotBill(err) });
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
  await bookFreeSendAcquisitionCogs(ship);
  await recordFirstLiveLetter(ship, route.chosenProvider, sentPieces.length);
  done.mailed += pieces.length;
  done.unbilled += Math.min(route.result.unbilledPieceCount ?? 0, sentPieces.length);
  const outcome = await finish(ship, done, { provider: route.chosenProvider });
  if (outcome === "stopped") return outcome;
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
  return outcome;
}

/**
 * The provider stopped taking this mailing, or it may not go at all. What it
 * accepted is printed: written back as `sent`, never sent again and never
 * refunded (DEFECT-0105). Everything after that is `failed`. Only the piece in
 * hand can have been billed, and keeps its mark unless it certainly was not.
 */
async function endPartWay(
  ship: FlushShipment,
  pieces: Array<{ id: number }>,
  done: Done,
  end: { provider?: string; accepted: PartialMailSendError["accepted"]; reason: string; failedPieceNotBilled: boolean },
): Promise<Outcome> {
  const k = Math.min(end.accepted.length, pieces.length);
  for (let i = 0; i < k; i++) {
    await db
      .update(mailShipmentPieces)
      .set({ status: "sent", providerPieceId: end.accepted[i].providerPieceId })
      .where(and(eq(mailShipmentPieces.id, pieces[i].id), eq(mailShipmentPieces.organizationId, ship.organizationId)));
  }
  if (!(await keepHold(ship))) return "stopped";
  const inHand = end.failedPieceNotBilled ? null : (pieces[k]?.id ?? null);
  // One statement: cut off here, all of it is written or none.
  await db
    .update(mailShipmentPieces)
    .set({ status: "failed", handedOverAt: sql`CASE WHEN ${mailShipmentPieces.id} = ${inHand} THEN coalesce(${mailShipmentPieces.handedOverAt}, ${clock.now()}) END` })
    .where(
      and(
        eq(mailShipmentPieces.shipmentId, ship.id),
        eq(mailShipmentPieces.organizationId, ship.organizationId),
        eq(mailShipmentPieces.status, "pending"),
      ),
    );
  done.mailed += k;
  done.unsent += pieces.length - k;
  done.refused += Math.max(0, pieces.length - k - (inHand === null ? 0 : 1));
  return finish(ship, done, { provider: end.provider, reason: end.reason });
}

/**
 * Every piece has its final state: give back what comes back, end the mailing,
 * and tell the team when not all of it went. In that order, so a run cut off in
 * between leaves the next one to do the same again.
 */
async function finish(ship: FlushShipment, done: Done, how: { provider?: string; reason?: string } = {}): Promise<Outcome> {
  if (!(await keepHold(ship))) return "stopped";
  await giveBack(ship, done);
  const { mailed, unsure, unsent } = done;
  const total = mailed + unsure + unsent;
  // Whether the credits came back is read from the ledger, never written here.
  const cause = unsent > 0 ? (how.reason ?? "The sender stopped while writing down a refusal") : PRINTING_UNKNOWN;
  const everyoneOptedOut = total === 0 && done.suppressed > 0;
  const patch = {
    status: everyoneOptedOut ? "cancelled" : mailed > 0 || total === 0 ? "sent" : "failed",
    ...(everyoneOptedOut ? { cancelledAt: clock.now() } : mailed > 0 || total === 0 ? { sentAt: clock.now() } : {}),
    ...(how.provider ? { provider: how.provider } : {}),
    cancellationReason: everyoneOptedOut
      ? "every recipient opted out or was removed during the hold"
      : unsent > 0 && unsent === total
        ? cause.slice(0, 500)
        : unsent > 0
          ? `${mailed} of ${total} piece(s) were mailed; ${unsent} could not be — ${cause}`.slice(0, 500)
          : unsure > 0
            ? `${mailed} of ${total} piece(s) were mailed — ${cause}`
            : null,
  };
  const ended = await db
    .update(mailShipments)
    .set(assertWritablePatch(patch, "mail_shipments.finish"))
    .where(and(eq(mailShipments.organizationId, ship.organizationId), heldBy(ship)))
    .returning({ id: mailShipments.id });
  if (ended.length === 0) return "stopped";
  if (unsent + unsure > 0) {
    logger.warn(`[mailFlusher] shipment ${ship.id} ended ${patch.status}: ${patch.cancellationReason}`);
    await tellTeamOfFailure(ship, { unsentPieces: unsent + unsure, unsurePieces: unsure, mailedPieces: mailed, reason: cause });
  }
  return patch.status === "failed" ? "failed" : "sent";
}

/** What a mailing's charge gives back: one refund for each reason, for all of it, and each only once. */
async function giveBack(ship: FlushShipment, done: Done): Promise<void> {
  const debited = ship.debitedCents ?? 0;
  if (!ship.debitEventKey || debited <= 0) return;
  const originalEventId = ship.debitEventKey;
  const suppressed = debitShareCents(ship, done.suppressed);
  const nothingWent = done.mailed + done.unsure === 0;
  const refunds = [
    // Each its own key: the refund ledger keeps ONE refund per key, and one
    // must not swallow another (audit of 1694a0b).
    { refundKey: `${originalEventId}:suppressed:refund`, amountCents: suppressed, reason: `${done.suppressed} piece(s) not sent — the recipient opted out or was removed during the hold` },
    // Pre-paid pieces that cost RangeMeridian nothing (Lob's test environment, a
    // simulated send, or the org's own key at send) get their share back.
    { refundKey: `${originalEventId}:unbilled:refund`, amountCents: debitShareCents(ship, Math.min(done.unbilled, done.mailed)), reason: `${done.unbilled} pre-paid piece(s) cost RangeMeridian nothing (test, simulated or own-key send)` },
    {
      refundKey: `${originalEventId}:refund`,
      amountCents:
        done.unsent === 0
          ? 0
          : nothingWent
            ? // All of it, less what came back above and the piece that may have been billed.
              debited - suppressed - debitShareCents(ship, done.unsent - done.refused)
            : ship.pieceCount
              ? // Against the pieces the debit PAID for, not those left after suppression.
                debitShareCents(ship, done.refused)
              : Math.floor((debited * done.refused) / (done.mailed + done.unsure + done.unsent)),
      reason: nothingWent ? "mail send failed — refunded (never charge-without-send)" : `mail partially sent — refunded ${done.refused} piece(s) not billed`,
    },
  ];
  for (const refund of refunds) {
    if (refund.amountCents <= 0) continue;
    await refundPoolDebit({ organizationId: ship.organizationId, originalEventId, ...refund }).catch((e) =>
      logger.error("[mailFlusher] refund failed", e instanceof Error ? e : undefined, { metadata: { shipmentId: ship.id, refundKey: refund.refundKey } }),
    );
  }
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

// ── A mailing another worker left part-way ─────────────────────────────────

type Outcome = "sent" | "failed" | "stopped";

/** What has happened to a mailing's pieces, over every run that worked on it. */
interface Done {
  mailed: number;
  /** Handed over, answer lost: may be printed. Neither sent again nor refunded. */
  unsure: number;
  suppressed: number;
  /** Will not be sent. */
  unsent: number;
  /** Of the unsent, those the provider certainly did not bill. */
  refused: number;
  /** Of the mailed, those pre-paid that cost us nothing. */
  unbilled: number;
}
const NOTHING_DONE: Done = { mailed: 0, unsure: 0, suppressed: 0, unsent: 0, refused: 0, unbilled: 0 };

/**
 * Sort out the piece that was being handed over when the last worker stopped,
 * then count what it got done. A letter runs under a durable key, so its answer
 * is on record: accepted, or certainly not sent. Everything else stays unknown.
 */
async function settleInterrupted(ship: FlushShipment): Promise<Done> {
  const { recordedOutcome } = await import("../actions/outwardAction");
  if (ship.resumed === "unmarked") {
    await db
      .update(mailShipmentPieces)
      .set({ handedOverAt: clock.now() })
      .where(and(eq(mailShipmentPieces.shipmentId, ship.id), eq(mailShipmentPieces.organizationId, ship.organizationId), inArray(mailShipmentPieces.status, ["pending", "failed"])));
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
  const counts = await db
    .select({
      status: mailShipmentPieces.status,
      n: sql<number>`count(*)::int`,
      // A failed piece that still has its mark may be printed; one without was refused.
      marked: sql<number>`(count(*) FILTER (WHERE ${mailShipmentPieces.handedOverAt} IS NOT NULL))::int`,
      unbilled: sql<number>`(count(*) FILTER (WHERE ${mailShipmentPieces.unbilled}))::int`,
    })
    .from(mailShipmentPieces)
    .where(and(eq(mailShipmentPieces.shipmentId, ship.id), eq(mailShipmentPieces.organizationId, ship.organizationId)))
    .groupBy(mailShipmentPieces.status);
  const done = { ...NOTHING_DONE };
  for (const { status, n, marked, unbilled } of counts) {
    if (status === "failed") {
      done.unsure += marked;
      done.unsent += n - marked;
      done.refused += n - marked;
    } else if (status === "suppressed") done.suppressed += n;
    else if (status !== "pending") {
      done.mailed += n;
      done.unbilled += unbilled;
    }
  }
  return done;
}

/** Untouched for this long, a mailing being sent has no worker on it: one piece takes seconds. */
const STALE_AFTER_MS = 15 * 60 * 1000;

/** The mailing, while this run still has it. */
const heldBy = (ship: FlushShipment) =>
  and(
    eq(mailShipments.id, ship.id),
    ship.heldSince ? eq(mailShipments.sendingSince, ship.heldSince) : sql`false`,
  );

/** Says this run is still on the mailing. False when another has taken it over. */
async function keepHold(ship: FlushShipment, at: Date = clock.now()): Promise<boolean> {
  const held = await db.update(mailShipments).set({ sendingSince: at }).where(and(eq(mailShipments.organizationId, ship.organizationId), heldBy(ship))).returning({ id: mailShipments.id });
  if (held.length === 0) {
    logger.warn(`[mailFlusher] shipment ${ship.id}: another run has it, so this one writes no outcome and no refund`);
    return false;
  }
  ship.heldSince = at;
  return true;
}

class HandoffStoppedError extends Error {}

/** Marks each piece just before it is handed over, and saves it once accepted. */
function handoffFor(
  ship: FlushShipment,
  pieces: Array<{ id: number }>,
): PieceHandoff & { stoppedFor: "shutdown" | "not ours" | "no record" | null; unbilled: number } {
  return {
    stoppedFor: null,
    unbilled: 0,
    async before(index) {
      if (isShuttingDown()) {
        this.stoppedFor = "shutdown";
        throw new HandoffStoppedError("The sender is stopping.");
      }
      // Without this record a piece could go twice, so no record, no handover.
      this.stoppedFor = "no record";
      const ours = (await keepHold(ship))
        ? await db
            .update(mailShipmentPieces)
            .set({ handedOverAt: clock.now() })
            .where(and(eq(mailShipmentPieces.id, pieces[index].id), eq(mailShipmentPieces.organizationId, ship.organizationId), eq(mailShipmentPieces.status, "pending"), sql`${mailShipmentPieces.handedOverAt} IS NULL`))
            .returning({ id: mailShipmentPieces.id })
        : [];
      if (ours.length === 0) {
        this.stoppedFor = "not ours";
        throw new HandoffStoppedError("Another worker has this mailing.");
      }
      this.stoppedFor = null;
    },
    async accepted(index, providerPieceId, costUsNothing = false) {
      if (costUsNothing) this.unbilled++;
      // Written again with the whole mailing below; this is what a restart leaves behind.
      await db
        .update(mailShipmentPieces)
        .set({ status: "sent", providerPieceId, unbilled: costUsNothing })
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
  const at = clock.now();
  // A read-only account's mailings are not claimed: they stay as they are, paid
  // for, and go out when the account is back.
  const claimed = await db.execute(sql`
    UPDATE mail_shipments s SET status = 'sending', sending_since = ${at}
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
    heldSince: at,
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
