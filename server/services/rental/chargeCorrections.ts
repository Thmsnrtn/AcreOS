/**
 * Correcting a rent charge: void one posted in error, waive its late fee, or
 * charge a voided month again.
 *
 * Only a PAYMENT could be corrected. A charge posted for a month after the
 * tenant left, or by mistake, stayed in the balance, the aging and the rent
 * roll for good, and so did a late fee.
 *
 * WHY THE ROW IS KEPT AND ZEROED, not reversed by a second row the way a
 * payment is (paymentVoid.ts). A lease has one charge per month and kind, and
 * that unique key is what stops rent being posted twice. Keeping the row is
 * what stops the nightly job from posting the same month again tomorrow.
 * Charging the month again therefore puts the SAME row back in use, when the
 * landlord asks for it and at the amount they give (`chargeVoidedMonthAgain`).
 * Taking its live amounts to zero is what makes every SUM and every
 * "balance > 0" read right without each of them learning about voids. What the
 * charge was, who voided it, when and why stay on the row.
 *
 * MONEY ALREADY ON THE CHARGE is never lost: each payment gets back exactly
 * what it had put there (`released_cents` on its line, and its own allocated /
 * unapplied split, which still adds up to what was received), and then the
 * lease's existing credit rule (`applyHeldRentCredit`) puts it on the other
 * open charges or holds it as credit. If the ledger says more was paid than
 * its payments explain, the correction is refused rather than losing it.
 *
 * MONEY POSTURE: a ledger writer only. It moves no funds.
 */
import { and, asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { formatCents } from "@shared/finance/cents";
import { dayIn } from "@shared/dates/periods";
import { rentalLeases, rentCharges, rentPaymentAllocations, rentPayments, type RentCharge } from "@shared/schema";
import { clock } from "../../utils/clock";
import { applyHeldRentCredit, lockRentLedger, notVoidedPayment, type AppliedHeldCredit, type RentLedgerTx } from "./paymentPosting";

/** Every way a correction is refused, in the words the route answers with. */
export const CHARGE_CORRECTION_REFUSALS = {
  NOT_FOUND: "Rent charge not found",
  ALREADY_VOIDED: "This charge has already been voided.",
  NOT_VOIDED: "This charge is not voided, so its month is already charged. Void it first to charge a different amount.",
  MONTH_ON_RENEWAL:
    "This lease was renewed before that month, so the renewed lease charges it. Charging it here too would bill the tenant twice.",
  NO_LATE_FEE: "There is no late fee on this charge to waive.",
  PAID_AMOUNT_UNEXPLAINED:
    "This charge shows more paid than the payments recorded on the lease explain. Nothing was changed, " +
    "because the rest would be lost. Contact support to put the record right first.",
} as const;
export type ChargeCorrectionRefusalCode = keyof typeof CHARGE_CORRECTION_REFUSALS;

export class ChargeCorrectionRefused extends Error {
  constructor(readonly code: ChargeCorrectionRefusalCode) {
    super(CHARGE_CORRECTION_REFUSALS[code]);
    this.name = "ChargeCorrectionRefused";
  }
}

export interface CorrectChargeInput {
  organizationId: number;
  chargeId: string;
  reason: string;
  userId: string;
}

export interface ChargeCorrection {
  charge: RentCharge;
  /** Cents taken off what the tenant is billed: the charge and its fee, or the fee. */
  removedCents: number;
  /** Cents a tenant had already paid towards what was removed. */
  freedCents: number;
  /** Where the lease's credit went afterwards, by the existing rule. */
  credit: AppliedHeldCredit;
}

const LEGACY_LINE_RULE = "legacy_single_charge";

/** A payment that has cents on the charge being corrected. */
interface Holding {
  lineId: string;
  paymentId: string;
  /** Cents of the line still on the charge. */
  net: number;
  /** The part of `net` that went to the late fee. */
  fee: number;
}

/**
 * Lock the lease's ledger, then the payments that hold money on the charge, in
 * the order `applyHeldRentCredit` takes them, then the charge.
 */
async function lockCharge(tx: RentLedgerTx, input: Pick<CorrectChargeInput, "organizationId" | "chargeId">): Promise<RentCharge> {
  const mine = and(eq(rentCharges.id, input.chargeId), eq(rentCharges.organizationId, input.organizationId));
  const [found] = await tx.select({ leaseId: rentCharges.leaseId }).from(rentCharges).where(mine);
  if (!found) throw new ChargeCorrectionRefused("NOT_FOUND");
  await lockRentLedger(tx, { organizationId: input.organizationId, leaseId: found.leaseId });
  await tx
    .select({ id: rentPayments.id })
    .from(rentPayments)
    .where(and(eq(rentPayments.organizationId, input.organizationId), eq(rentPayments.leaseId, found.leaseId)))
    .orderBy(asc(rentPayments.receivedAt), asc(rentPayments.createdAt), asc(rentPayments.id))
    .for("update");
  const [charge] = await tx.select().from(rentCharges).where(mine).for("update");
  if (!charge) throw new ChargeCorrectionRefused("NOT_FOUND");
  return charge;
}

/** The same, for a correction to a charge that still stands. */
async function lockLiveCharge(tx: RentLedgerTx, input: CorrectChargeInput): Promise<RentCharge> {
  const charge = await lockCharge(tx, input);
  if (charge.voidedAt) throw new ChargeCorrectionRefused("ALREADY_VOIDED");
  return charge;
}

/** Every payment line with money on this charge, newest first. Void pairs net to nothing and are left out. */
async function holdingsOn(tx: RentLedgerTx, charge: RentCharge): Promise<Holding[]> {
  const org = charge.organizationId;
  const live = and(gt(rentPayments.amountCents, 0), notVoidedPayment());
  // A payment recorded before allocation lines existed credited its one
  // `rentChargeId` with all of it. Write that line down now, so what is freed
  // from it is recorded the same way as for every other payment.
  const direct = await tx.select().from(rentPayments).where(and(eq(rentPayments.organizationId, org), eq(rentPayments.rentChargeId, charge.id), live));
  const lined = new Set(
    direct.length === 0
      ? []
      : (
          await tx
            .select({ id: rentPaymentAllocations.paymentId })
            .from(rentPaymentAllocations)
            .where(and(eq(rentPaymentAllocations.organizationId, org), inArray(rentPaymentAllocations.paymentId, direct.map((p) => p.id))))
        ).map((l) => l.id),
  );
  for (const p of direct) {
    const applied = p.amountCents - p.unappliedCents;
    if (applied <= 0 || lined.has(p.id)) continue;
    await tx.insert(rentPaymentAllocations).values({
      organizationId: org,
      paymentId: p.id,
      rentChargeId: charge.id,
      leaseId: charge.leaseId,
      sequence: 1,
      appliedToRentCents: applied,
      appliedToLateFeeCents: 0,
      appliedCents: applied,
      balanceBeforeCents: applied,
      balanceAfterCents: 0,
      orderRule: LEGACY_LINE_RULE,
    });
  }

  const lines = await tx
    .select()
    .from(rentPaymentAllocations)
    .where(and(eq(rentPaymentAllocations.organizationId, org), eq(rentPaymentAllocations.rentChargeId, charge.id)));
  if (lines.length === 0) return [];
  const payments = await tx
    .select({ id: rentPayments.id })
    .from(rentPayments)
    .where(and(eq(rentPayments.organizationId, org), inArray(rentPayments.id, [...new Set(lines.map((l) => l.paymentId))]), live))
    .orderBy(desc(rentPayments.receivedAt), desc(rentPayments.createdAt), desc(rentPayments.id));
  return payments
    .flatMap((p) => lines.filter((l) => l.paymentId === p.id).sort((x, y) => y.sequence - x.sequence))
    .map((line) => {
      const net = line.appliedCents - line.releasedCents;
      return { lineId: line.id, paymentId: line.paymentId, net, fee: Math.min(net, Math.max(0, line.appliedToLateFeeCents - line.releasedCents)) };
    })
    .filter((h) => h.net > 0);
}

/** Give `cents` that sit on the charge back to the payments they came from. */
async function release(tx: RentLedgerTx, charge: RentCharge, cents: number): Promise<void> {
  if (cents <= 0) return;
  const holdings = await holdingsOn(tx, charge);
  let left = cents;
  const freed = new Map<string, { paymentId: string; cents: number }>();
  const take = (h: Holding, upTo: number) => {
    const sofar = freed.get(h.lineId)?.cents ?? 0;
    const n = Math.min(left, upTo - sofar);
    if (n <= 0) return;
    freed.set(h.lineId, { paymentId: h.paymentId, cents: sofar + n });
    left -= n;
  };
  // What a payment put on the late fee comes back before what it put on rent.
  for (const h of holdings) take(h, h.fee);
  for (const h of holdings) take(h, h.net);
  if (left > 0) {
    throw new ChargeCorrectionRefused("PAID_AMOUNT_UNEXPLAINED");
  }
  for (const [lineId, f] of freed) {
    await tx
      .update(rentPaymentAllocations)
      .set({ releasedCents: sql`${rentPaymentAllocations.releasedCents} + ${f.cents}` })
      .where(and(eq(rentPaymentAllocations.id, lineId), eq(rentPaymentAllocations.organizationId, charge.organizationId)));
    // Unapplied goes up by what came off; allocated is the rest of the money
    // received, so the two still add up to the payment.
    await tx
      .update(rentPayments)
      .set({
        unappliedCents: sql`${rentPayments.unappliedCents} + ${f.cents}`,
        allocatedCents: sql`${rentPayments.amountCents} - ${rentPayments.unappliedCents} - ${f.cents}`,
      })
      .where(and(eq(rentPayments.id, f.paymentId), eq(rentPayments.organizationId, charge.organizationId)));
  }
}

/** Void a rent charge. MUST run inside `db.transaction(...)`. */
export async function voidRentCharge(tx: RentLedgerTx, input: CorrectChargeInput): Promise<ChargeCorrection> {
  const before = await lockLiveCharge(tx, input);
  const now = clock.now();
  await release(tx, before, before.paidCents);
  const [charge] = await tx.update(rentCharges).set({
    amountCents: 0,
    lateFeeCents: 0,
    paidCents: 0,
    balanceCents: 0,
    voidedAt: now,
    voidedBy: input.userId,
    voidReason: input.reason.trim(),
    voidedAmountCents: before.amountCents,
    voidedLateFeeCents: before.lateFeeCents,
    // As for any charge with nothing left on it.
    legalPosture: "ok",
    legalPostureAt: before.legalPosture === "ok" ? before.legalPostureAt : now,
    updatedAt: now,
  }).where(and(eq(rentCharges.id, before.id), eq(rentCharges.organizationId, input.organizationId))).returning();
  const credit = await applyHeldRentCredit(tx, { organizationId: input.organizationId, leaseId: before.leaseId });
  return { charge, removedCents: before.amountCents + before.lateFeeCents, freedCents: before.paidCents, credit };
}

/** Waive the late fee on a rent charge; the rent stays. MUST run inside `db.transaction(...)`. */
export async function waiveRentLateFee(tx: RentLedgerTx, input: CorrectChargeInput): Promise<ChargeCorrection> {
  const before = await lockLiveCharge(tx, input);
  if (before.lateFeeCents <= 0) {
    throw new ChargeCorrectionRefused("NO_LATE_FEE");
  }
  const now = clock.now();
  // Rent is paid before fees, so only what came in past the rent was on the fee.
  const paidOnFee = Math.max(0, before.paidCents - before.amountCents);
  await release(tx, before, paidOnFee);
  const paidCents = before.paidCents - paidOnFee;
  const balanceCents = before.amountCents - paidCents;
  const cleared = balanceCents === 0;
  const reason = input.reason.trim();
  const [charge] = await tx.update(rentCharges).set({
    lateFeeCents: 0,
    paidCents,
    balanceCents,
    lateFeeWaivedAt: now,
    lateFeeWaivedBy: input.userId,
    // Waived before: both reasons stay.
    lateFeeWaiveReason: before.lateFeeWaiveReason ? `${before.lateFeeWaiveReason}\n${reason}` : reason,
    lateFeeWaivedCents: before.lateFeeWaivedCents + before.lateFeeCents,
    // Rent still owed keeps whatever posture the operator set.
    legalPosture: cleared ? "ok" : before.legalPosture,
    legalPostureAt: cleared && before.legalPosture !== "ok" ? now : before.legalPostureAt,
    updatedAt: now,
  }).where(and(eq(rentCharges.id, before.id), eq(rentCharges.organizationId, input.organizationId))).returning();
  const credit = await applyHeldRentCredit(tx, { organizationId: input.organizationId, leaseId: before.leaseId });
  return { charge, removedCents: before.lateFeeCents, freedCents: paidOnFee, credit };
}

export interface ChargeAgainInput {
  organizationId: number;
  chargeId: string;
  /** What the month is charged at now. The landlord's figure, never assumed. */
  amountCents: number;
  /** The organization's time zone, for the days written on the row. */
  timeZone: string | null | undefined;
}

export interface MonthChargedAgain {
  charge: RentCharge;
  /** Where the lease's held credit went afterwards, by the existing rule. */
  credit: AppliedHeldCredit;
}

/**
 * Charge a voided month again, on the row the void kept. Only ever because the
 * landlord asked: the scheduled posting still sees a row for the month and
 * leaves it alone. The void stays on record (what it was, who and why in its
 * columns, and the days in `notes`). The late fee it had does not come back.
 *
 * The lease is locked first, as renewing one does, so a renewal that takes the
 * month over and this cannot both charge it. MUST run inside `db.transaction(...)`.
 */
export async function chargeVoidedMonthAgain(tx: RentLedgerTx, input: ChargeAgainInput): Promise<MonthChargedAgain> {
  const org = input.organizationId;
  const [found] = await tx.select({ leaseId: rentCharges.leaseId }).from(rentCharges)
    .where(and(eq(rentCharges.id, input.chargeId), eq(rentCharges.organizationId, org)));
  if (!found) throw new ChargeCorrectionRefused("NOT_FOUND");
  const [lease] = await tx.select({ status: rentalLeases.status, endDate: rentalLeases.endDate }).from(rentalLeases)
    .where(and(eq(rentalLeases.id, found.leaseId), eq(rentalLeases.organizationId, org)))
    .for("update");
  const before = await lockCharge(tx, input);
  if (!before.voidedAt) throw new ChargeCorrectionRefused("NOT_VOIDED");
  if (
    lease?.status === "renewed" && before.chargeType === "base_rent" &&
    lease.endDate !== null && before.chargedForMonth > lease.endDate
  ) {
    throw new ChargeCorrectionRefused("MONTH_ON_RENEWAL");
  }

  const now = clock.now();
  const fee = before.voidedLateFeeCents ?? 0;
  const history =
    `Voided ${dayIn(before.voidedAt, input.timeZone)}: was ${formatCents(before.voidedAmountCents ?? 0)}` +
    `${fee > 0 ? ` plus a ${formatCents(fee)} late fee` : ""}. Reason: ${before.voidReason ?? "none given"}. ` +
    `Charged again ${dayIn(now, input.timeZone)} at ${formatCents(input.amountCents)}.`;
  // A voucher split adds up to the rent it was approved for, so on a different
  // amount it is left unset, not stretched (the same rule as a renewal's).
  const splitStillHolds = input.amountCents === before.voidedAmountCents;
  await tx.update(rentCharges).set({
    amountCents: input.amountCents,
    balanceCents: input.amountCents,
    lateFeeCents: 0,
    lateFeeAppliedAt: null,
    paidCents: 0,
    hapPortionCents: splitStillHolds ? before.hapPortionCents : null,
    tenantPortionCents: splitStillHolds ? before.tenantPortionCents : null,
    voidedAt: null,
    notes: before.notes ? `${before.notes}\n${history}` : history,
    updatedAt: now,
  }).where(and(eq(rentCharges.id, before.id), eq(rentCharges.organizationId, org)));
  const credit = await applyHeldRentCredit(tx, { organizationId: org, leaseId: before.leaseId });
  // Re-read: held credit may already have paid some of it.
  const [charge] = await tx.select().from(rentCharges)
    .where(and(eq(rentCharges.id, before.id), eq(rentCharges.organizationId, org)));
  return { charge, credit };
}
