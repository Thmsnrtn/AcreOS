/**
 * Voiding a mis-recorded rent payment — risk-money audit M9 (#1099).
 *
 * Nothing could correct a payment once recorded: a $14,000.00 typo for
 * $1,400.00 cleared every open month, left a large credit, and inflated every
 * summary and YTD total for good.
 *
 * A void does not delete or edit the payment. The rent ledger is append-only
 * history (a balance is an exhibit in landlord/tenant court, and the question
 * there is "how did you get that number"), so a void is a REVERSAL: a second
 * `rent_payments` row carrying the negative amount, dated the same day as the
 * original, with one negative allocation line per original line. Every charge
 * the payment cured is reopened by exactly what it was credited.
 *
 * Because the reversal is a row and not a flag, every reader that SUMS
 * `rent_payments.amount_cents` — the ledger totals, YTD, month-to-date, the
 * cash-basis T12, the vertical P&L — nets to the right figure without being
 * taught about voids, and a period total is corrected in the period the money
 * was (mis)recorded. Readers that COUNT payments must exclude both halves
 * (`isVoidReversal` / `voidOperationKey`).
 *
 * The reversal's `operation_key` is `void:<paymentId>`. The existing unique
 * index on (organization_id, operation_key) makes a second void of the same
 * payment impossible, and the lease's ledger is locked first, so two voids at
 * once serialize.
 *
 * The months it reopens may be months the tenant has other money for: credit
 * held from a different payment. `voidRentPayment` puts that credit on them,
 * by the rule every correction uses (`applyHeldRentCredit`). It used to wait
 * for the next month's rent to be posted, and the reopened month was called
 * late, and offered a late fee, with the tenant's money already in hand.
 *
 * Not voidable here:
 *  - a payment collected through the landlord's Stripe checkout: that money
 *    really moved on the processor, so the correction is a refund there, not
 *    a ledger edit. Once Stripe says it went back, rentMoneyBack.ts reverses
 *    it here with `moneyWentBack`: dated the day it went back, because the
 *    landlord did have the money until then;
 *  - a reversal itself.
 *
 * MONEY POSTURE: a ledger writer only. It moves no funds.
 */
import { and, asc, eq, inArray } from "drizzle-orm";
import { rentCharges, rentPaymentAllocations, rentPayments, type RentPayment } from "@shared/schema";
import { clock } from "../../utils/clock";
import { applyHeldRentCredit, lockRentLedger, type AppliedHeldCredit, type RentLedgerTx } from "./paymentPosting";

const VOID_ORDER_RULE = "void_reversal";
/** The order rule on a reversal written because the money went back to the tenant. */
export const MONEY_BACK_RULE = "money_back";
/** The same, where the total came from asking Stripe, so it can hold a lost dispute as well as refunds. */
export const MONEY_BACK_ASKED_RULE = "money_back_asked";
/** The order rule on the part of a payment that stayed when the rest went back. It is not a new payment. */
export const MONEY_KEPT_RULE = "money_kept";

/** The operation key of the reversal that voids `paymentId`. */
export const voidOperationKey = (paymentId: string): string => `void:${paymentId}`;

/** True for a reversal row written by `reverseRentPayment`. */
export const isVoidReversal = (p: Pick<RentPayment, "operationKey">): boolean =>
  typeof p.operationKey === "string" && p.operationKey.startsWith("void:");

/** True for a reversal written because the money went back, not because the payment was a mistake. */
export const isMoneyBack = (p: Pick<RentPayment, "operationKey" | "allocationOrderRule">): boolean =>
  isVoidReversal(p) && (p.allocationOrderRule === MONEY_BACK_RULE || p.allocationOrderRule === MONEY_BACK_ASKED_RULE);

export type VoidRefusalCode = "NOT_FOUND" | "IS_REVERSAL" | "ALREADY_VOIDED" | "COLLECTED_ONLINE";

export class RentPaymentVoidRefused extends Error {
  constructor(
    readonly code: VoidRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "RentPaymentVoidRefused";
  }
}

export interface VoidedCharge {
  chargeId: string;
  chargedForMonth: string;
  reopenedByCents: number;
  paidCents: number;
  balanceCents: number;
}

export interface VoidedRentPayment {
  original: RentPayment;
  reversal: RentPayment;
  charges: VoidedCharge[];
  /** What the payment had on each charge until now, in the order it was applied. */
  lines: Array<{ chargeId: string; rent: number; fee: number; applied: number }>;
}

interface ReverseRentPaymentInput {
  organizationId: number;
  paymentId: string;
  reason: string;
  /** The money itself went back to the tenant on this day (rentMoneyBack.ts). */
  moneyWentBack?: { on: string; note: string; askedStripe: boolean };
}

/** The reopened charges as they stand once the lease's other credit has been used on them. */
export function chargesAfterCredit(charges: VoidedCharge[], credit: AppliedHeldCredit): VoidedCharge[] {
  const now = new Map(credit.charges.map((c) => [c.chargeId, c]));
  return charges.map((c) => {
    const after = now.get(c.chargeId);
    return after ? { ...c, paidCents: after.paidCents, balanceCents: after.balanceCents } : c;
  });
}

/** Void a mis-recorded payment. MUST run inside `db.transaction(...)`. */
export async function voidRentPayment(
  tx: RentLedgerTx,
  input: Omit<ReverseRentPaymentInput, "moneyWentBack">,
): Promise<VoidedRentPayment & { credit: AppliedHeldCredit }> {
  const reversed = await reverseRentPayment(tx, input);
  const credit = await applyHeldRentCredit(tx, { organizationId: input.organizationId, leaseId: reversed.original.leaseId });
  return { ...reversed, charges: chargesAfterCredit(reversed.charges, credit), credit };
}

/**
 * Take one payment off the charges it had paid, and nothing more. The caller
 * settles what the tenant's other credit does next. MUST run inside
 * `db.transaction(...)`: the locks, the reversal rows and the charge updates
 * land together or not at all.
 */
export async function reverseRentPayment(tx: RentLedgerTx, input: ReverseRentPaymentInput): Promise<VoidedRentPayment> {
  const mine = and(eq(rentPayments.id, input.paymentId), eq(rentPayments.organizationId, input.organizationId));
  const [found] = await tx.select({ leaseId: rentPayments.leaseId }).from(rentPayments).where(mine);
  if (!found) throw new RentPaymentVoidRefused("NOT_FOUND", "Payment not found");
  await lockRentLedger(tx, { organizationId: input.organizationId, leaseId: found.leaseId });
  const [original] = await tx.select().from(rentPayments).where(mine).for("update");
  if (!original) throw new RentPaymentVoidRefused("NOT_FOUND", "Payment not found");
  if (isVoidReversal(original) || original.amountCents < 0) {
    throw new RentPaymentVoidRefused("IS_REVERSAL", "This row is itself a void; it cannot be voided.");
  }
  const orderRule = input.moneyWentBack ? (input.moneyWentBack.askedStripe ? MONEY_BACK_ASKED_RULE : MONEY_BACK_RULE) : VOID_ORDER_RULE;
  if (original.stripePaymentIntentId && !input.moneyWentBack) {
    throw new RentPaymentVoidRefused(
      "COLLECTED_ONLINE",
      "This payment came in through your Stripe rent checkout, so the money really moved. Refund it in your Stripe account and this ledger will follow.",
    );
  }
  const [already] = await tx
    .select({ id: rentPayments.id })
    .from(rentPayments)
    .where(and(eq(rentPayments.organizationId, input.organizationId), eq(rentPayments.operationKey, voidOperationKey(original.id))))
    .limit(1);
  if (already) throw new RentPaymentVoidRefused("ALREADY_VOIDED", "This payment has already been voided.");

  const lines = await tx
    .select()
    .from(rentPaymentAllocations)
    .where(and(eq(rentPaymentAllocations.organizationId, input.organizationId), eq(rentPaymentAllocations.paymentId, original.id)))
    .orderBy(asc(rentPaymentAllocations.sequence));

  // A payment recorded before allocations existed credited its one
  // `rentChargeId` with the whole amount it allocated.
  //
  // A line the charge gave back (the charge was voided or its late fee waived,
  // chargeCorrections.ts) reopens only what is still on the charge; the rest is
  // in the payment's own unapplied credit, reversed below.
  const effective =
    lines.length > 0
      ? lines
          .map((l) => {
            const applied = l.appliedCents - l.releasedCents;
            const fee = Math.min(applied, Math.max(0, l.appliedToLateFeeCents - l.releasedCents));
            return { chargeId: l.rentChargeId, sequence: l.sequence, rent: applied - fee, fee, applied };
          })
          .filter((l) => l.applied > 0)
      : original.rentChargeId && original.allocatedCents > 0
        ? [{ chargeId: original.rentChargeId, sequence: 1, rent: original.allocatedCents, fee: 0, applied: original.allocatedCents }]
        : [];

  const chargeIds = effective.map((l) => l.chargeId);
  const chargeRows = chargeIds.length
    ? await tx
        .select()
        .from(rentCharges)
        .where(and(eq(rentCharges.organizationId, input.organizationId), inArray(rentCharges.id, chargeIds)))
        .for("update")
    : [];
  const chargeById = new Map(chargeRows.map((c) => [c.id, c]));

  const now = clock.now();
  // By charge: a payment can have two lines on one (chargeCorrections.ts), and
  // the second reopens what the first one left.
  const reopened = new Map<string, VoidedCharge>();
  const reversalLines: Array<typeof rentPaymentAllocations.$inferInsert> = [];
  for (const line of effective) {
    const charge = chargeById.get(line.chargeId);
    if (!charge) continue; // the charge was removed since; nothing to reopen
    const owed = charge.amountCents + charge.lateFeeCents;
    const paidBefore = reopened.get(charge.id)?.paidCents ?? charge.paidCents;
    const balanceBefore = Math.max(0, owed - paidBefore);
    const paidAfter = Math.max(0, paidBefore - line.applied);
    const balanceAfter = Math.max(0, owed - paidAfter);
    reopened.set(charge.id, {
      chargeId: charge.id,
      chargedForMonth: String(charge.chargedForMonth).slice(0, 10),
      reopenedByCents: charge.paidCents - paidAfter,
      paidCents: paidAfter,
      balanceCents: balanceAfter,
    });
    reversalLines.push({
      organizationId: input.organizationId,
      paymentId: "", // set once the reversal row exists
      rentChargeId: charge.id,
      leaseId: original.leaseId,
      sequence: line.sequence,
      appliedToRentCents: -line.rent,
      appliedToLateFeeCents: -line.fee,
      appliedCents: -line.applied,
      balanceBeforeCents: balanceBefore,
      balanceAfterCents: balanceAfter,
      orderRule,
    });
  }

  const charges = [...reopened.values()];

  const reason = input.reason.trim();
  const [reversal] = await tx
    .insert(rentPayments)
    .values({
      organizationId: input.organizationId,
      leaseId: original.leaseId,
      rentChargeId: original.rentChargeId,
      payorType: original.payorType,
      payorTenantId: original.payorTenantId,
      amountCents: -original.amountCents,
      // The same day as the original, so a period total is corrected in the
      // period the payment was recorded in. Money that went back later counts
      // on the day it went.
      receivedAt: input.moneyWentBack?.on ?? original.receivedAt,
      method: original.method,
      referenceNumber: original.referenceNumber,
      isPartial: false,
      acceptedDespitePartial: null,
      allocatedCents: -original.allocatedCents,
      unappliedCents: -original.unappliedCents,
      allocationOrderRule: orderRule,
      notes: input.moneyWentBack?.note ?? `Void of the ${(original.amountCents / 100).toFixed(2)} payment recorded for ${String(original.receivedAt).slice(0, 10)}: ${reason}`,
      operationKey: voidOperationKey(original.id),
    })
    .returning();
  if (!reversal) throw new Error("rent payment reversal insert returned no row");

  if (reversalLines.length > 0) {
    await tx.insert(rentPaymentAllocations).values(reversalLines.map((l) => ({ ...l, paymentId: reversal.id })));
  }
  for (const c of charges) {
    await tx
      .update(rentCharges)
      .set({ paidCents: c.paidCents, balanceCents: c.balanceCents, updatedAt: now })
      .where(and(eq(rentCharges.id, c.chargeId), eq(rentCharges.organizationId, input.organizationId)));
  }

  return { original, reversal, charges, lines: effective };
}
