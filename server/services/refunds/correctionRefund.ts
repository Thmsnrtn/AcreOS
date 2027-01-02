/**
 * Give back money the customer did not owe, without being asked (founder
 * decision 2026-12-30). The amount is worked out by the caller from Stripe's
 * own records; this decides whether it goes out now, and makes sure it can go
 * out only once.
 *
 * ONCE: one row per charge and kind, inserted under the lock the executor's
 * claim takes on the charge. Whatever happened to that row (paid, held,
 * denied, outcome unknown) is the answer from then on; no second row is made.
 *
 * NOT ON OUR OWN: above AUTOMATIC_CORRECTION_LIMIT_CENTS, or while the
 * platform-wide refund brake is on, the row waits for the founder.
 */
import { and, eq, sql } from "drizzle-orm";
import { refundRequests, type RefundRequest } from "@shared/schema";
import { db, withTransaction } from "../../db";
import { clock } from "../../utils/clock";
import { CORRECTION_REASON, type Correction } from "./correctionKind";
import { executeRefundRequest } from "./executeRefund";
import type { RefundBrakeCode } from "./guaranteeEligibility";
import type { StripeChargeLike } from "./guaranteeFacts";
import { raiseRefundQueueAlert } from "./refundAlerts";
import { AUTOMATIC_CORRECTION_LIMIT_CENTS, REFUND_DECISION_SLA_HOURS, REFUND_MAX_AUTO_ATTEMPTS } from "./refundConfig";
import { guaranteeRefundVelocity, pageVelocityTrip } from "./requestGuaranteeRefund";

export interface CorrectionOutcome {
  chargeId: string;
  amountCents: number;
  /**
   * refunded: it went out. waiting: the founder has it in the queue.
   * retrying: tried again on its own. unknown: Stripe did not say, the founder
   * has it. nothing_left: the charge had already been given back.
   */
  state: "refunded" | "waiting" | "retrying" | "unknown" | "denied" | "nothing_left";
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

  const { row, isNew } = await withTransaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`refund_charge:${charge.id}`}))`);
    const [existing] = await tx
      .select()
      .from(refundRequests)
      .where(
        and(
          eq(refundRequests.organizationId, org.id),
          eq(refundRequests.stripeChargeId, charge.id),
          sql`${refundRequests.eligibility} -> 'correction' ->> 'kind' = ${correction.kind}`,
        ),
      )
      .limit(1);
    if (existing || amountCents <= 0) return { row: existing, isNew: false };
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
    return { row: created, isNew: true };
  });
  if (!row) return { chargeId: charge.id, amountCents: 0, state: "nothing_left" };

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
