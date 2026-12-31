/**
 * Give back money the customer did not owe, without being asked (founder
 * decision 2026-12-30). The amount is worked out by the caller from Stripe's
 * own records; this decides whether it goes out now, and makes sure it can go
 * out only once.
 *
 * ONCE: one row per charge and kind, inserted under the lock the executor's
 * claim takes on the charge. Whatever happened to that row (paid, held,
 * denied, outcome unknown) is the answer from then on; no second row is made.
 * A charge gets one refund, so another request for it that is still open (the
 * customer's own, or the other kind) is the answer too, and a row that can no
 * longer be sent is closed: the founder is not left with one whose approval
 * would be refused.
 *
 * NOT ON OUR OWN: above AUTOMATIC_CORRECTION_LIMIT_CENTS, or while the
 * platform-wide refund brake is on, the row waits for the founder.
 */
import { and, eq, sql } from "drizzle-orm";
import { refundRequests, type RefundRequest } from "@shared/schema";
import { db, withTransaction } from "../../db";
import { clock } from "../../utils/clock";
import { CORRECTION_REASON, correctionOf, type Correction } from "./correctionKind";
import { executeRefundRequest } from "./executeRefund";
import type { RefundBrakeCode } from "./guaranteeEligibility";
import type { StripeChargeLike } from "./guaranteeFacts";
import { raiseRefundQueueAlert } from "./refundAlerts";
import { AUTOMATIC_CORRECTION_LIMIT_CENTS, REFUND_DECISION_SLA_HOURS, REFUND_MAX_AUTO_ATTEMPTS } from "./refundConfig";
import { resolveAlertsFor } from "./refundQueue";
import { guaranteeRefundVelocity, pageVelocityTrip } from "./requestGuaranteeRefund";

export interface CorrectionOutcome {
  chargeId: string;
  amountCents: number;
  /**
   * refunded: it went out. waiting: the founder has it in the queue.
   * retrying: tried again on its own. unknown: Stripe did not say, the founder
   * has it. nothing_left: the charge had already been given back. by_hand: a
   * smaller refund of the charge went out earlier; the rest is for Stripe.
   */
  state: "refunded" | "waiting" | "retrying" | "unknown" | "denied" | "nothing_left" | "by_hand";
}

function stateOf(row: RefundRequest): CorrectionOutcome["state"] {
  if (row.status === "processed") return "refunded";
  if (row.status === "denied") return "denied";
  if (row.status === "uncertain") return "unknown";
  if (row.status === "processing") return "retrying";
  return row.brake || !row.autoApproved || row.attempts >= REFUND_MAX_AUTO_ATTEMPTS ? "waiting" : "retrying";
}

export async function refundUnowedCharge(args: {
  organization: { id: number; name: string };
  charge: StripeChargeLike;
  /** What is owed; lowered to what is still left on the charge. */
  owedCents: number;
  correction: Omit<Correction, "refundedBeforeCents">;
}): Promise<CorrectionOutcome> {
  const { organization: org, charge, correction } = args;
  const refundedBeforeCents = charge.amount_refunded ?? 0;
  const amountCents = Math.min(args.owedCents, charge.amount - refundedBeforeCents);
  const paymentIntentId = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;

  const velocity = await guaranteeRefundVelocity(Math.max(amountCents, 0));
  const brake: RefundBrakeCode | null = amountCents > AUTOMATIC_CORRECTION_LIMIT_CENTS ? "B8" : velocity.tripped ? "B7" : null;

  const { row, isNew, closed, restCents } = await withTransaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`refund_charge:${charge.id}`}))`);
    const rows = await tx
      .select()
      .from(refundRequests)
      .where(and(eq(refundRequests.organizationId, org.id), eq(refundRequests.stripeChargeId, charge.id)))
      .orderBy(refundRequests.id);
    const mine = rows.find((r) => correctionOf(r)?.kind === correction.kind);
    const others = rows.filter((r) => r !== mine);
    // The charge may have been read before one of these went out.
    const sentCents = others.reduce((n, r) => n + (r.status === "processed" ? r.amountCents : 0), 0);
    const restCents = Math.min(args.owedCents, charge.amount - Math.max(refundedBeforeCents, sentCents));
    const none = { row: undefined, isNew: false, closed: undefined, restCents };
    const spent = restCents <= 0 || sentCents > 0; // nothing more can be sent from here
    if (mine?.status === "pending" && spent) {
      const [closed] = await tx
        .update(refundRequests)
        .set({ status: "denied", deniedReason: "This charge was already refunded another way.", processedBy: "auto", processedAt: clock.now() })
        .where(and(eq(refundRequests.id, mine.id), eq(refundRequests.organizationId, org.id), eq(refundRequests.status, "pending")))
        .returning({ id: refundRequests.id });
      return { ...none, closed };
    }
    const isClosed = mine?.status === "denied" && (restCents <= 0 || mine.processedBy === "auto");
    const answer = mine && !isClosed ? mine : others.find((r) => ["pending", "processing", "uncertain"].includes(r.status));
    if (answer || spent) return { ...none, row: answer };
    const createdAt = clock.now();
    const [created] = await tx
      .insert(refundRequests)
      .values({
        organizationId: org.id,
        stripeChargeId: charge.id,
        stripePaymentIntentId: paymentIntentId,
        amountCents,
        reason: CORRECTION_REASON[correction.kind],
        status: "pending",
        autoApproved: brake === null,
        brake,
        eligibility: { correction: { ...correction, refundedBeforeCents } satisfies Correction },
        createdAt,
        dueAt: new Date(createdAt.getTime() + REFUND_DECISION_SLA_HOURS * 60 * 60 * 1000),
      })
      .returning();
    return { ...none, row: created, isNew: true };
  });
  if (closed) await resolveAlertsFor(closed.id);
  if (!row) return { chargeId: charge.id, amountCents: Math.max(restCents, 0), state: restCents > 0 ? "by_hand" : "nothing_left" };

  if (isNew && brake) {
    if (brake === "B7") await pageVelocityTrip(velocity, clock.nowMs());
    await raiseRefundQueueAlert({
      organizationId: org.id,
      organizationName: org.name,
      requestId: row.id,
      amountCents,
      brake,
      reason: row.reason,
      severity: "critical",
      unasked: true,
      note:
        `Nothing was refunded: ${brake === "B8" ? `refunds over $${AUTOMATIC_CORRECTION_LIMIT_CENTS / 100} are yours to decide` : "automatic refunds are paused"}. ` +
        `Approve it to send it: POST /api/founder/refund-requests/${row.id}/approve.`,
    });
  }

  // A row left untried is one whose first run died before it reached the
  // executor. A failed try has its own retry, in the refund sweep.
  if (row.status === "pending" && row.autoApproved && !row.brake && row.attempts === 0) {
    await executeRefundRequest({ requestId: row.id, organizationId: org.id, processedBy: "auto", trigger: "intake" });
  }
  const [now] = await db
    .select()
    .from(refundRequests)
    .where(and(eq(refundRequests.id, row.id), eq(refundRequests.organizationId, org.id)))
    .limit(1);
  return { chargeId: charge.id, amountCents: row.amountCents, state: stateOf(now ?? row) };
}
