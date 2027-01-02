/**
 * How far a campaign's direct mail has got, saved piece by piece.
 *
 * The send runs inside the app that took the request, so a restart can stop it
 * anywhere. Every piece therefore has a row before anything is handed over:
 * `pending`, then `processing` while the mail service has it, then what became
 * of it. The sender touches the order before each piece. An order nobody has
 * touched for STALE_AFTER_MS has no sender, and `settleStoppedMailOrders` ends
 * it: pieces that never left are refunded, the one whose answer was lost is
 * looked up in the once-only record and never sent again on a guess, and the
 * team is told.
 *
 * Taking the order out of `sending` is also the fence: a sender that wakes up
 * late (a suspended machine) finds it gone and hands over nothing more.
 */
import { and, asc, eq, inArray, isNotNull, lt, ne, or, sql } from "drizzle-orm";
import {
  creditTransactions,
  financialLedger,
  leads,
  mailingOrderPieces,
  mailingOrders,
  organizations,
  outwardActions,
  TEST_MAIL_PIECE_STATUS,
  UNCONFIRMED_MAIL_PIECE_STATUS,
  type MailingOrder,
} from "@shared/schema";
import { db, withTransaction, type PrimaryDb } from "../db";
import { clock } from "../utils/clock";
import { logger } from "../utils/logger";
import { mailReallyPrints } from "./campaignMail";

/** One piece takes seconds, so an order untouched this long has no sender. */
const STALE_AFTER_MS = 15 * 60 * 1000;
/** An order from before pieces were saved up front: nothing touched it while it ran. */
const STALE_WITHOUT_ROWS_MS = 24 * 60 * 60 * 1000;
const ROWS_PER_INSERT = 500;
/** In the once-only record: this piece was called back before it was handed over. */
const NEVER_LEFT = "never-handed-over";

const PIECE_KINDS = ["physical_mail.letter", "physical_mail.postcard"];
const pieceKeysOf = (orderId: number) => `mailing-order:${orderId}:lead:`;
/** The once-only key a piece is sent under. */
export const mailPieceKey = (orderId: number, leadId: number) => `${pieceKeysOf(orderId)}${leadId}`;
/** The key the whole order is charged under; its refunds are keyed off it. */
export const mailOrderChargeKey = (orderId: number) => `mail:campaign:order:${orderId}`;
/** One piece's refund. The sender and the sweep use the same key, so it is given back once. */
export const mailPieceRefundKey = (chargeKey: string, leadId: number) => `${chargeKey}:lead:${leadId}:refund`;

export interface MailPieceRecipient {
  leadId: number;
  recipientName: string;
  recipientAddressLine1: string;
  recipientCity: string;
  recipientState: string;
  recipientZipCode: string;
  trackingCode: string;
}

/** What became of a piece that was handed over. */
export interface MailPieceOutcome {
  status: "sent" | typeof TEST_MAIL_PIECE_STATUS | "failed" | typeof UNCONFIRMED_MAIL_PIECE_STATUS;
  lobMailId?: string | null;
  lobUrl?: string;
  expectedDeliveryDate?: Date;
  errorMessage?: string;
}

type OrderRef = { id: number; campaignId: number | null };

const ofOrder = (organizationId: number, orderId: number) => and(eq(mailingOrders.id, orderId), eq(mailingOrders.organizationId, organizationId));

/** Open the send: the order reads `sending` and every piece has a row. Returns each lead's piece. */
export async function startMailPieces(organizationId: number, orderId: number, recipients: readonly MailPieceRecipient[]): Promise<Map<number, number>> {
  return withTransaction(async (tx) => {
    const now = clock.now();
    const opened = await tx
      .update(mailingOrders)
      .set({ status: "sending", startedAt: now, updatedAt: now })
      .where(and(eq(mailingOrders.id, orderId), eq(mailingOrders.organizationId, organizationId), eq(mailingOrders.status, "pending")))
      .returning({ id: mailingOrders.id });
    if (opened.length === 0) throw new Error(`mailing order ${orderId} is no longer waiting to be sent`);
    const pieceOf = new Map<number, number>();
    for (let i = 0; i < recipients.length; i += ROWS_PER_INSERT) {
      const rows = await tx
        .insert(mailingOrderPieces)
        .values(recipients.slice(i, i + ROWS_PER_INSERT).map((r) => ({ ...r, mailingOrderId: orderId, status: "pending" })))
        .returning({ id: mailingOrderPieces.id, leadId: mailingOrderPieces.leadId });
      for (const row of rows) if (row.leadId !== null) pieceOf.set(row.leadId, row.id);
    }
    return pieceOf;
  });
}

/**
 * Just before a piece is handed over: shows the sender is alive and marks the
 * piece. False when the order is no longer this sender's, and then nothing
 * more may be handed over.
 */
export async function takeMailPiece(organizationId: number, orderId: number, pieceId: number): Promise<boolean> {
  return withTransaction(async (tx) => {
    const now = clock.now();
    const ours = await tx
      .update(mailingOrders)
      .set({ updatedAt: now })
      .where(and(eq(mailingOrders.id, orderId), eq(mailingOrders.organizationId, organizationId), eq(mailingOrders.status, "sending")))
      .returning({ id: mailingOrders.id });
    if (ours.length === 0) return false;
    const taken = await tx
      .update(mailingOrderPieces)
      .set({ status: "processing", updatedAt: now })
      .where(and(eq(mailingOrderPieces.id, pieceId), eq(mailingOrderPieces.mailingOrderId, orderId), eq(mailingOrderPieces.status, "pending")))
      .returning({ id: mailingOrderPieces.id });
    return taken.length > 0;
  });
}

const notMailed = (status: string) => status === "failed" || status === UNCONFIRMED_MAIL_PIECE_STATUS;

/**
 * What became of a handed-over piece, counted on the order and the campaign in
 * the same step, so neither can miss it or count it twice. A piece already
 * called unconfirmed may still be answered late. False when the piece was not
 * waiting for an answer.
 */
export async function settleMailPiece(organizationId: number, order: OrderRef, pieceId: number, outcome: MailPieceOutcome): Promise<boolean> {
  return withTransaction(async (tx) => {
    const held = await tx.select({ id: mailingOrders.id }).from(mailingOrders).where(ofOrder(organizationId, order.id)).for("update");
    if (held.length === 0) return false;
    const [piece] = await tx
      .select({ status: mailingOrderPieces.status })
      .from(mailingOrderPieces)
      .where(and(eq(mailingOrderPieces.id, pieceId), eq(mailingOrderPieces.mailingOrderId, order.id)));
    if (piece?.status !== "processing" && piece?.status !== UNCONFIRMED_MAIL_PIECE_STATUS) return false;
    const now = clock.now();
    await tx
      .update(mailingOrderPieces)
      .set({ ...outcome, updatedAt: now })
      .where(and(eq(mailingOrderPieces.id, pieceId), eq(mailingOrderPieces.mailingOrderId, order.id)));
    const sent = outcome.status === "sent" ? 1 : 0;
    const unsent = Number(notMailed(outcome.status)) - Number(notMailed(piece.status));
    await tx
      .update(mailingOrders)
      .set({ sentPieces: sql`${mailingOrders.sentPieces} + ${sent}`, failedPieces: sql`${mailingOrders.failedPieces} + ${unsent}`, updatedAt: now })
      .where(ofOrder(organizationId, order.id));
    await countOnCampaign(tx, organizationId, order.campaignId, sent);
    return true;
  });
}

async function countOnCampaign(tx: PrimaryDb, organizationId: number, campaignId: number | null, sent: number): Promise<void> {
  if (campaignId === null || sent <= 0) return;
  const { storage } = await import("../storage");
  await storage.recordCampaignSends(organizationId, campaignId, sent, "active", tx);
}

interface Tally {
  mailed: number;
  unsure: number;
  failed: number;
  tests: number;
  /** No answer yet: `pending` never left, `processing` was being handed over. */
  pending: number;
  processing: number;
  rows: number;
  lobIds: string[];
}

async function tally(tx: PrimaryDb, orderId: number): Promise<Tally> {
  const pieces = await tx
    .select({ status: mailingOrderPieces.status, lobMailId: mailingOrderPieces.lobMailId })
    .from(mailingOrderPieces)
    .where(eq(mailingOrderPieces.mailingOrderId, orderId))
    .orderBy(asc(mailingOrderPieces.id));
  const t: Tally = { mailed: 0, unsure: 0, failed: 0, tests: 0, pending: 0, processing: 0, rows: pieces.length, lobIds: [] };
  for (const { status, lobMailId } of pieces) {
    if (lobMailId) t.lobIds.push(lobMailId);
    if (status === "pending" || status === "processing" || status === "failed") t[status]++;
    else if (status === UNCONFIRMED_MAIL_PIECE_STATUS) t.unsure++;
    else if (status === TEST_MAIL_PIECE_STATUS) t.tests++;
    else t.mailed++;
  }
  return t;
}

/** What the order cost once it is over: the pieces that went out or may have. */
const keptCents = (order: Pick<MailingOrder, "costPerPiece">, t: Tally) => order.costPerPiece * (t.mailed + t.unsure);

/**
 * Close a send that reached its last piece. `note` is what the campaign says
 * about pieces that did not go out. False when a piece is still open or the
 * order is no longer this sender's.
 */
export async function finishMailOrder(organizationId: number, orderId: number, note: string | null): Promise<boolean> {
  return withTransaction(async (tx) => {
    const [order] = await tx.select().from(mailingOrders).where(ofOrder(organizationId, orderId)).for("update");
    if (order?.status !== "sending") return false;
    const t = await tally(tx, orderId);
    if (t.pending + t.processing > 0) return false;
    const now = clock.now();
    const cost = keptCents(order, t);
    await tx
      .update(mailingOrders)
      .set({ status: "completed", errorMessage: note, lobJobIds: t.lobIds, totalCost: cost, creditsUsed: cost, completedAt: now, updatedAt: now })
      .where(ofOrder(organizationId, orderId));
    return true;
  });
}

// ── A send that stopped part-way ───────────────────────────────────────────

/** What was charged, from the charge's own record: an order's figures can be edited, this cannot. */
async function chargeFor(organizationId: number, orderId: number): Promise<{ key: string; units: number; unitCents: number } | null> {
  const key = mailOrderChargeKey(orderId);
  const [row] = await db
    .select({ amountCents: creditTransactions.amountCents, metadata: creditTransactions.metadata })
    .from(creditTransactions)
    .where(
      and(
        eq(creditTransactions.organizationId, organizationId),
        eq(creditTransactions.type, "debit"),
        sql`${creditTransactions.metadata} ->> 'externalEventId' = ${key}`,
      ),
    )
    .limit(1);
  const units = Number(row?.metadata?.units);
  if (!row || !Number.isInteger(units) || units <= 0) return null;
  return { key, units, unitCents: Math.floor(Math.abs(row.amountCents) / units) };
}

/** What came back of a charge so far, as the ledger has it. */
async function returnedCents(organizationId: number, chargeKey: string): Promise<number> {
  const [row] = await db
    .select({ cents: sql<number>`coalesce(sum(abs(${financialLedger.amountCents})), 0)::int` })
    .from(financialLedger)
    .where(
      and(
        eq(financialLedger.book, "platform"),
        eq(financialLedger.organizationId, organizationId),
        eq(financialLedger.postedBy, "system:credit-pool:refund"),
        sql`starts_with(${financialLedger.externalEventId}, ${`${chargeKey}:`})`,
      ),
    );
  return Number(row?.cents ?? 0);
}

/** Lead → what the once-only record says about its piece. A lead that is not in it was never handed over. */
async function handedOver(organizationId: number, orderId: number): Promise<Map<number, { status: string; externalId: string | null }>> {
  const prefix = pieceKeysOf(orderId);
  const rows = await db
    .select({ key: outwardActions.idempotencyKey, status: outwardActions.status, externalId: outwardActions.externalId, hash: outwardActions.requestHash })
    .from(outwardActions)
    .where(
      and(
        eq(outwardActions.organizationId, organizationId),
        inArray(outwardActions.actionKind, PIECE_KINDS),
        sql`starts_with(${outwardActions.idempotencyKey}, ${prefix})`,
      ),
    );
  return new Map(rows.map((r) => [Number(r.key.slice(prefix.length)), r.hash === NEVER_LEFT ? { status: "failed", externalId: null } : r]));
}

/** An older send saved a piece only once it was settled, so the one in hand has no row. Give it one. */
async function addUnrecordedPieces(organizationId: number, orderId: number, known: Map<number, { status: string }>): Promise<void> {
  const rows = await db.select({ leadId: mailingOrderPieces.leadId }).from(mailingOrderPieces).where(eq(mailingOrderPieces.mailingOrderId, orderId));
  const recorded = new Set(rows.map((r) => r.leadId));
  const missing = [...known].filter(([leadId, k]) => k.status !== "failed" && !recorded.has(leadId)).map(([leadId]) => leadId);
  if (missing.length === 0) return;
  const who = await db.select().from(leads).where(and(eq(leads.organizationId, organizationId), inArray(leads.id, missing)));
  const found = new Map(who.map((l) => [l.id, l]));
  // A lead erased since has no row to point at; its piece is added once.
  const toAdd = missing.filter((leadId) => found.has(leadId) || !recorded.has(null));
  if (toAdd.length === 0) return;
  await db.insert(mailingOrderPieces).values(
    toAdd.map((leadId) => {
      const lead = found.get(leadId);
      return {
        mailingOrderId: orderId,
        leadId: lead?.id ?? null,
        recipientName: `${lead?.firstName ?? ""} ${lead?.lastName ?? ""}`.trim() || "Property Owner",
        recipientAddressLine1: lead?.address ?? "",
        recipientCity: lead?.city ?? "",
        recipientState: lead?.state ?? "",
        recipientZipCode: lead?.zip ?? "",
        status: "processing",
      };
    }),
  );
}

/**
 * A piece taken but not in the once-only record was never handed over. Claim
 * it there, so a sender that was only asleep cannot hand it over after its
 * credits went back. False when the sender claimed it first.
 */
async function neverLeaves(order: Pick<MailingOrder, "id" | "organizationId" | "mailType">, leadId: number): Promise<boolean> {
  const claimed = await db
    .insert(outwardActions)
    .values({
      organizationId: order.organizationId,
      actionKind: `physical_mail.${order.mailType}`,
      idempotencyKey: mailPieceKey(order.id, leadId),
      requestHash: NEVER_LEFT,
      status: "ambiguous",
      lastError: "The send stopped before this piece was handed over, and its charge was returned",
      completedAt: clock.now(),
    })
    .onConflictDoNothing()
    .returning({ id: outwardActions.id });
  return claimed.length > 0;
}

/** Whether what this order sent was printed. Asked only of a piece whose own answer was not saved. */
async function orderPrints(organizationId: number, charged: boolean, t: Tally): Promise<boolean> {
  if (charged || t.mailed > 0) return true;
  if (t.tests > 0) return false;
  const [org] = await db.select().from(organizations).where(eq(organizations.id, organizationId));
  return !!org && mailReallyPrints(org);
}

const count = (n: number, one: string, many: string) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** What the campaign and the notice say about a send that stopped part-way. */
function stoppedWords(o: { mailed: number; neverSent: number; failed: number; unsure: number; returned: number; charged: boolean; chargeUnknown: boolean }): string {
  const unsent = o.neverSent + o.failed;
  return [
    "This mailing stopped before it was finished.",
    o.mailed + o.unsure === 0
      ? "Nothing was mailed."
      : `${count(o.mailed, "piece was", "pieces were")} mailed${unsent > 0 ? ` and ${unsent.toLocaleString("en-US")} ${unsent === 1 ? "was" : "were"} not` : ""}.`,
    o.returned > 0 ? `$${(o.returned / 100).toFixed(2)} went back to your credits.` : null,
    o.chargeUnknown ? "We could not work out what should go back to your credits. Contact support and we will." : null,
    o.unsure > 0
      ? `We can't tell whether ${count(o.unsure, "more piece was", "more pieces were")} printed, so ${o.unsure === 1 ? "it was" : "they were"} not sent again${o.charged ? ` and what ${o.unsure === 1 ? "it" : "they"} cost was not returned` : ""}.`
      : null,
    o.neverSent > 0 ? "To mail the rest, send the campaign again. Anyone already mailed is left out." : null,
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * End a send that stopped: the sender itself calls this when it cannot go on,
 * and the sweep for one whose sender is gone. The order must already be
 * `settling`. Safe to run again from any point: pieces are frozen once the
 * order leaves `sending`, and every refund has its own key.
 */
async function endStoppedOrder(organizationId: number, orderId: number): Promise<void> {
  const [order] = await db.select().from(mailingOrders).where(ofOrder(organizationId, orderId));
  if (order?.status !== "settling") return;
  const charge = await chargeFor(organizationId, orderId);
  // Sent under a charge that kept no record of its own (before house mail).
  const chargeUnknown = !charge && order.startedAt !== null && order.creditsUsed > 0;

  // 1. Whatever was in hand when the sender stopped.
  const known = await handedOver(organizationId, orderId);
  await addUnrecordedPieces(organizationId, orderId, known);
  const inHand = await db
    .select({ id: mailingOrderPieces.id, leadId: mailingOrderPieces.leadId })
    .from(mailingOrderPieces)
    .where(and(eq(mailingOrderPieces.mailingOrderId, orderId), eq(mailingOrderPieces.status, "processing")));
  const prints = inHand.length > 0 && (await orderPrints(organizationId, charge !== null, await tally(db, orderId)));
  for (const piece of inHand) {
    const record = piece.leadId === null ? null : known.get(piece.leadId);
    if (record?.status === "failed" || (!record && piece.leadId !== null && (await neverLeaves(order, piece.leadId)))) {
      await db
        .update(mailingOrderPieces)
        .set({ status: "pending" })
        .where(and(eq(mailingOrderPieces.id, piece.id), eq(mailingOrderPieces.mailingOrderId, orderId), eq(mailingOrderPieces.status, "processing")));
    } else if (record?.status === "succeeded") {
      await settleMailPiece(organizationId, order, piece.id, { status: prints ? "sent" : TEST_MAIL_PIECE_STATUS, lobMailId: record.externalId });
    } else {
      await settleMailPiece(organizationId, order, piece.id, { status: UNCONFIRMED_MAIL_PIECE_STATUS, errorMessage: "The send stopped while this piece was being handed over" });
    }
  }

  // 2. The money, before the pieces read as settled: a run cut off here starts over.
  const before = await tally(db, orderId);
  const neverSent = before.pending + Math.max(0, (charge?.units ?? order.totalPieces) - before.rows);
  if (charge) {
    const { refundPoolDebit } = await import("./creditPool");
    const giveBack = async (refundKey: string, amountCents: number, reason: string) => {
      const outcome = await refundPoolDebit({ organizationId, originalEventId: charge.key, refundKey, amountCents, reason });
      if (outcome === "failed") throw new Error(`mailing order ${orderId}: refund ${refundKey} could not be written`);
    };
    // The sender refunds these as it goes, under the same keys; it may have
    // stopped between recording a piece and paying for it.
    const owed = await db
      .select({ leadId: mailingOrderPieces.leadId })
      .from(mailingOrderPieces)
      .where(and(eq(mailingOrderPieces.mailingOrderId, orderId), inArray(mailingOrderPieces.status, ["failed", TEST_MAIL_PIECE_STATUS])));
    for (const { leadId } of owed) {
      if (leadId !== null) await giveBack(mailPieceRefundKey(charge.key, leadId), charge.unitCents, `Direct mail piece to lead ${leadId} was not sent`);
    }
    if (neverSent > 0) {
      await giveBack(`${charge.key}:unsettled:refund`, neverSent * charge.unitCents, `${neverSent} direct mail piece(s) not mailed: the send stopped part-way`);
    }
  }
  const returned = charge ? await returnedCents(organizationId, charge.key) : 0;

  // 3. What the campaign says from now on.
  const done = await withTransaction(async (tx) => {
    const [current] = await tx.select().from(mailingOrders).where(ofOrder(organizationId, orderId)).for("update");
    if (current?.status !== "settling") return null;
    const now = clock.now();
    await tx
      .update(mailingOrderPieces)
      .set({ status: "failed", errorMessage: "The send stopped before this piece was handed over", updatedAt: now })
      .where(and(eq(mailingOrderPieces.mailingOrderId, orderId), eq(mailingOrderPieces.status, "pending")));
    const t = await tally(tx, orderId);
    const testOnly = t.tests > 0 && t.mailed + t.unsure === 0;
    const words = neverSent + t.unsure === 0 ? null
      : testOnly ? "This test mailing stopped before it was finished. Nothing was printed or charged."
      : stoppedWords({ mailed: t.mailed, neverSent, failed: t.failed - before.pending, unsure: t.unsure, returned, charged: charge !== null, chargeUnknown });
    const cost = charge ? charge.unitCents * (t.mailed + t.unsure) : chargeUnknown ? order.totalCost : 0;
    await tx
      .update(mailingOrders)
      .set({
        status: t.mailed + t.unsure + t.tests > 0 ? "completed" : "failed",
        sentPieces: t.mailed,
        failedPieces: t.unsure + t.failed + neverSent - before.pending,
        lobJobIds: t.lobIds,
        totalCost: cost,
        creditsUsed: cost,
        errorMessage: words,
        // The same send asked for again is a new one, for whoever is left.
        ...(neverSent > 0 ? { operationKey: null } : {}),
        completedAt: now,
        updatedAt: now,
      })
      .where(ofOrder(organizationId, orderId));
    // An older send counted on the campaign only at its end.
    await countOnCampaign(tx, organizationId, order.campaignId, t.mailed - current.sentPieces);
    return { words, mailed: t.mailed, unsent: t.unsure + t.failed, tell: words !== null && !testOnly };
  });
  if (!done) return;

  logger.warn(`[campaign-mail] order ${orderId} ended after its sender stopped`, {
    metadata: { organizationId, mailed: done.mailed, neverSent, unsure: before.unsure, returnedCents: returned, chargeUnknown },
  });
  if (charge && done.mailed > 0) {
    const { usageMeteringService } = await import("./credits");
    await usageMeteringService
      .recordUsage(organizationId, "direct_mail", done.mailed, { campaignId: order.campaignId ?? undefined, mailingOrderId: orderId }, false)
      .catch((err: unknown) => logger.error("[campaign-mail] usage of an ended send not recorded", err instanceof Error ? err : undefined));
  }
  if (done.words && done.tell && order.campaignId !== null) {
    const { tellTeamMailingFailed } = await import("./teamNotices");
    const { storage } = await import("../storage");
    const campaign = await storage.getCampaign(organizationId, order.campaignId);
    await tellTeamMailingFailed({
      orgId: organizationId,
      shipmentId: orderId,
      campaignId: order.campaignId,
      label: campaign?.name ?? null,
      queuedBy: null,
      unsentPieces: done.unsent,
      mailedPieces: done.mailed,
      reason: done.words,
      creditsReturned: null,
    });
  }
}

/** The sender cannot go on: end its order now. Nothing happens when the order is no longer its own. */
export async function stopMailOrder(organizationId: number, orderId: number): Promise<void> {
  const claimed = await db
    .update(mailingOrders)
    .set({ status: "settling", updatedAt: clock.now() })
    .where(and(eq(mailingOrders.id, orderId), eq(mailingOrders.organizationId, organizationId), eq(mailingOrders.status, "sending")))
    .returning({ id: mailingOrders.id });
  if (claimed.length > 0) await endStoppedOrder(organizationId, orderId);
}

const OPEN = ["pending", "sending", "settling"];

/** Campaign mailings, of every account, that nobody has worked on for too long. */
async function abandonedOrders(stale: Date) {
  return db
    .select({ id: mailingOrders.id, organizationId: mailingOrders.organizationId })
    .from(mailingOrders)
    .innerJoin(organizations, eq(organizations.id, mailingOrders.organizationId))
    .where(
      and(
        inArray(mailingOrders.status, OPEN),
        isNotNull(mailingOrders.campaignId),
        lt(mailingOrders.updatedAt, stale),
        or(
          ne(mailingOrders.status, "sending"),
          lt(mailingOrders.updatedAt, new Date(clock.nowMs() - STALE_WITHOUT_ROWS_MS)),
          sql`(SELECT count(*) FROM mailing_order_pieces p WHERE p.mailing_order_id = mailing_orders.id) >= mailing_orders.total_pieces`,
        ),
      ),
    )
    .orderBy(asc(mailingOrders.updatedAt))
    .limit(50);
}

/** End every campaign mailing whose sender is gone. Runs with the mail sender's job, and never fails it. */
export async function settleStoppedMailOrders(): Promise<number> {
  const stale = new Date(clock.nowMs() - STALE_AFTER_MS);
  const found = await abandonedOrders(stale).catch((err: unknown) => {
    logger.error("[campaign-mail] stopped mailings could not be looked up", err instanceof Error ? err : undefined);
    return [];
  });
  let ended = 0;
  for (const { id, organizationId } of found) {
    try {
      const claimed = await db
        .update(mailingOrders)
        .set({ status: "settling", updatedAt: clock.now() })
        .where(and(eq(mailingOrders.id, id), eq(mailingOrders.organizationId, organizationId), inArray(mailingOrders.status, OPEN), lt(mailingOrders.updatedAt, stale)))
        .returning({ id: mailingOrders.id });
      if (claimed.length === 0) continue;
      await endStoppedOrder(organizationId, id);
      ended++;
    } catch (err) {
      // Left `settling`: a later run takes it up again.
      logger.error(`[campaign-mail] order ${id} could not be ended`, err instanceof Error ? err : undefined, { metadata: { organizationId } });
    }
  }
  return ended;
}
