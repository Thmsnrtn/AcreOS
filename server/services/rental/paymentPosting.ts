/**
 * Posting a rent payment to the ledger — the multi-charge allocation writer.
 *
 * The bug this replaces
 * ────────────────────
 * `POST /api/leases/:id/payments` selected the SINGLE oldest open charge
 * (`.limit(1)`) and credited the whole payment to it:
 *
 *     paidCents    = openCharge.paidCents + amountCents
 *     balanceCents = Math.max(0, amount + lateFee - newPaid)
 *
 * The `max(0, …)` silently swallowed every cent of overpayment. A tenant two
 * months behind who paid BOTH months got one month marked paid and the other
 * still showing a full balance — while the ledger's own totals said the money
 * had arrived. Aging buckets, the late-fee decision, `legalPosture`, the
 * collected-% tile and the notice-to-vacate math all keyed off that wrong
 * number. A mis-stated balance in landlord/tenant court is not a display bug;
 * it is the exhibit.
 *
 * What this module does instead
 * ─────────────────────────────
 *   1. Reads EVERY open charge for the lease `FOR UPDATE`, inside the caller's
 *      transaction, so two payments recorded at the same instant cannot both
 *      allocate against the same balance.
 *   2. Allocates with the shared pure rule (`@shared/rental/paymentAllocation`:
 *      oldest charge first, rent before late fees) and proves the split
 *      balances to the cent with `assertAllocationBalances` BEFORE anything is
 *      written. A violation aborts the transaction rather than surfacing as a
 *      wrong number weeks later.
 *   3. PERSISTS one `rent_payment_allocations` row per line, so every ledger
 *      entry can answer "why is this month's balance what it is" — which month
 *      each dollar cured, and how much went to a late fee rather than to rent.
 *   4. Handles overpayment EXPLICITLY: cents that outlive every open charge are
 *      recorded as `rent_payments.unapplied_cents`, an operator-visible credit.
 *      Never clamped away, never absorbed into a balance.
 *   5. Self-heals a balance the old writer mis-stated. The allocator derives
 *      each charge's outstanding from `amountCents + lateFeeCents - paidCents`
 *      (never from the stored `balanceCents`), and the update writes the
 *      derived figure back — so a ledger the old `max(0, …)` corrupted becomes
 *      correct the next time a payment touches the charge.
 *
 * Integer cents throughout. There is no division and no rounding in this
 * module or the allocator it calls, so there is no cent to lose.
 *
 * MONEY POSTURE (founder ruling #15, "be the rail, not the provider"): this is
 * a LEDGER writer. It touches no payment processor, moves no funds, and holds
 * nothing. A `rent_payments` row records money the landlord ALREADY received on
 * their own rails. The one tenant payment rail (P3-3, decided 2026-11-16) —
 * Checkout on the landlord's OWN connected Stripe account — posts through
 * this writer too (services/rental/rentCollection.ts), so card-collected rent
 * and hand-recorded rent land in the ledger by exactly the same rule.
 */

import { and, asc, eq, gt, max, sql, type SQL } from "drizzle-orm";
import type { db as database } from "../../db";
import { rentalLeases, rentCharges, rentPaymentAllocations, rentPayments } from "@shared/schema";
import type { RentCharge, RentPayment } from "@shared/schema";
import {
  ALLOCATION_ORDER_RULE,
  allocatePayment,
  assertAllocationBalances,
  type AllocationResult,
  type OpenChargeForAllocation,
} from "@shared/rental/paymentAllocation";
import { clock } from "../../utils/clock";

/**
 * The transaction handle drizzle hands to `db.transaction(tx => …)`. Derived
 * from the real client rather than hand-written, so a drizzle upgrade cannot
 * silently widen it (and so this file needs no `as any`).
 */
export type RentLedgerTx = Parameters<Parameters<(typeof database)["transaction"]>[0]>[0];

export interface RecordRentPaymentInput {
  organizationId: number;
  leaseId: string;
  /** Integer cents the landlord received. */
  amountCents: number;
  /** YYYY-MM-DD. */
  receivedAt: string;
  method: string | null;
  referenceNumber: string | null;
  payorType: string;
  payorTenantId: string | null;
  /**
   * Operator's explicit acknowledgement that they accept a payment which
   * leaves a charge under a notice to vacate still short. Without it, such a
   * payment is REFUSED (see PartialPaymentUnderNoticeError).
   */
  acceptedDespitePartial: boolean;
  notes: string | null;
  /** The client's Idempotency-Key — unique per org (0258). Null when absent. */
  operationKey?: string | null;
  /**
   * The Stripe PaymentIntent id when the money arrived through the landlord's
   * own connected account (P3-3 rent checkout). Null for money the landlord
   * received on their own rails and recorded by hand.
   */
  stripePaymentIntentId?: string | null;
}

/** One charge row as it stands after the payment applied. */
export interface ChargeAfterPayment {
  chargeId: string;
  chargedForMonth: string;
  dueDate: string;
  paidCents: number;
  balanceCents: number;
  legalPosture: string;
  /** true when this payment took the charge to a zero balance. */
  clearedByThisPayment: boolean;
}

export interface RecordedRentPayment {
  payment: RentPayment;
  allocation: AllocationResult;
  charges: ChargeAfterPayment[];
  /**
   * The oldest charge the payment touched. `rent_payments.rentChargeId` points
   * at it for backwards compatibility with every existing ledger read; the
   * authoritative breakdown is the allocation rows.
   */
  firstCharge: ChargeAfterPayment | null;
  /** Rent principal of the first charge touched — for the workflow event. */
  firstChargeAmountCents: number | null;
  /**
   * true when the payment left the oldest charge it touched still short. This
   * is the flag `rent_payments.is_partial` has always carried.
   */
  isPartial: boolean;
}

/**
 * Imelda §2.5: "in Texas, accepting partial rent after filing a notice to
 * vacate can void the notice and force me to start over." Thrown from inside
 * the transaction, so the refusal rolls back rather than half-posting.
 */
export class PartialPaymentUnderNoticeError extends Error {
  readonly code = "PARTIAL_PAYMENT_VOIDS_NOTICE";
  readonly chargeId: string;
  readonly balanceAfterCents: number;
  readonly chargedForMonth: string;
  constructor(args: { chargeId: string; chargedForMonth: string; balanceAfterCents: number }) {
    super(
      `Payment leaves the ${args.chargedForMonth.slice(0, 7)} charge short by ` +
        `${args.balanceAfterCents} cents while it is under a notice to vacate.`,
    );
    this.name = "PartialPaymentUnderNoticeError";
    this.chargeId = args.chargeId;
    this.chargedForMonth = args.chargedForMonth;
    this.balanceAfterCents = args.balanceAfterCents;
  }
}

/** Narrow a `rent_charges` row to what the pure allocator needs. */
export function toAllocationCharge(charge: RentCharge): OpenChargeForAllocation {
  return {
    id: charge.id,
    chargedForMonth: String(charge.chargedForMonth).slice(0, 10),
    dueDate: String(charge.dueDate).slice(0, 10),
    amountCents: charge.amountCents,
    lateFeeCents: charge.lateFeeCents,
    paidCents: charge.paidCents,
    balanceCents: charge.balanceCents,
  };
}

/**
 * Hold a lease's ledger until this transaction ends. Everything that moves money
 * between a lease's payments and its charges takes this first, so two of them at
 * once run one after the other: neither can deadlock with the other, and the
 * second reads what the first one wrote. A payment recorded while a month is
 * being charged again therefore sees that month.
 */
export async function lockRentLedger(tx: RentLedgerTx, input: { organizationId: number; leaseId: string }): Promise<void> {
  await tx
    .select({ id: rentalLeases.id })
    .from(rentalLeases)
    .where(and(eq(rentalLeases.id, input.leaseId), eq(rentalLeases.organizationId, input.organizationId)))
    .for("update");
}

/**
 * Record one received payment against every open charge on the lease.
 *
 * MUST be called inside `db.transaction(...)` — the charge read takes row
 * locks that only mean anything for the life of a transaction, and the payment
 * row, the allocation rows and the charge updates have to land together or not
 * at all.
 *
 * The caller emits `payment.received` AFTER the transaction commits. This
 * function deliberately does not emit: a workflow fault must never be able to
 * roll back banked rent.
 */
export async function recordRentPayment(
  tx: RentLedgerTx,
  input: RecordRentPaymentInput,
): Promise<RecordedRentPayment> {
  await lockRentLedger(tx, input);
  const openCharges = await tx
    .select()
    .from(rentCharges)
    .where(
      and(
        eq(rentCharges.leaseId, input.leaseId),
        eq(rentCharges.organizationId, input.organizationId),
        gt(rentCharges.balanceCents, 0),
      ),
    )
    // Same order as sortChargesForAllocation, so the SQL and the pure rule can
    // never disagree about what "oldest" means.
    .orderBy(asc(rentCharges.chargedForMonth), asc(rentCharges.dueDate), asc(rentCharges.id))
    // Row locks: two payments recorded in the same instant must not both
    // allocate against the same outstanding balance.
    .for("update");

  const chargeById = new Map<string, RentCharge>();
  for (const c of openCharges) chargeById.set(c.id, c);

  const allocation = allocatePayment(input.amountCents, openCharges.map(toAllocationCharge));
  // Proves every cent is either on a charge or explicitly unapplied, and that
  // no charge was credited past its outstanding balance. Throws → rollback.
  assertAllocationBalances(input.amountCents, allocation);

  const now = clock.now();
  const charges: ChargeAfterPayment[] = [];

  for (const line of allocation.allocations) {
    const charge = chargeById.get(line.chargeId);
    if (!charge) {
      // Cannot happen — every line comes from a row we just read — but a
      // missing charge here would mean writing an allocation against nothing.
      throw new Error(`rent allocation referenced an unread charge ${line.chargeId}`);
    }
    const cleared = line.balanceAfterCents === 0;
    if (!cleared && charge.legalPosture === "notice_served" && !input.acceptedDespitePartial) {
      throw new PartialPaymentUnderNoticeError({
        chargeId: charge.id,
        chargedForMonth: String(charge.chargedForMonth).slice(0, 10),
        balanceAfterCents: line.balanceAfterCents,
      });
    }
    charges.push({
      chargeId: charge.id,
      chargedForMonth: String(charge.chargedForMonth).slice(0, 10),
      dueDate: String(charge.dueDate).slice(0, 10),
      paidCents: line.paidAfterCents,
      balanceCents: line.balanceAfterCents,
      // A cleared charge returns to 'ok'. A charge still short keeps whatever
      // posture the operator set — a partial payment does not quietly cancel a
      // notice to vacate.
      legalPosture: cleared ? "ok" : charge.legalPosture,
      clearedByThisPayment: cleared,
    });
  }

  const firstCharge = charges[0] ?? null;
  const firstChargeRow = firstCharge ? chargeById.get(firstCharge.chargeId) ?? null : null;
  const isPartial = firstCharge !== null && firstCharge.balanceCents > 0;

  const [payment] = await tx
    .insert(rentPayments)
    .values({
      organizationId: input.organizationId,
      leaseId: input.leaseId,
      // Backwards compatibility: the oldest charge touched. The full breakdown
      // is in rent_payment_allocations.
      rentChargeId: firstCharge?.chargeId ?? null,
      payorType: input.payorType,
      payorTenantId: input.payorTenantId,
      amountCents: input.amountCents,
      receivedAt: input.receivedAt,
      method: input.method,
      referenceNumber: input.referenceNumber,
      stripePaymentIntentId: input.stripePaymentIntentId ?? null,
      isPartial,
      acceptedDespitePartial: isPartial ? input.acceptedDespitePartial : null,
      allocatedCents: allocation.appliedCents,
      unappliedCents: allocation.unappliedCents,
      allocationOrderRule: ALLOCATION_ORDER_RULE,
      notes: input.notes,
      operationKey: input.operationKey ?? null,
    })
    .returning();

  if (!payment) {
    throw new Error("rent payment insert returned no row");
  }

  if (allocation.allocations.length > 0) {
    await tx.insert(rentPaymentAllocations).values(
      allocation.allocations.map((line) => ({
        organizationId: input.organizationId,
        paymentId: payment.id,
        rentChargeId: line.chargeId,
        leaseId: input.leaseId,
        sequence: line.sequence,
        appliedToRentCents: line.appliedToRentCents,
        appliedToLateFeeCents: line.appliedToLateFeeCents,
        appliedCents: line.appliedCents,
        balanceBeforeCents: line.balanceBeforeCents,
        balanceAfterCents: line.balanceAfterCents,
        orderRule: allocation.orderRule,
      })),
    );
  }

  for (const applied of charges) {
    await tx
      .update(rentCharges)
      .set({
        paidCents: applied.paidCents,
        balanceCents: applied.balanceCents,
        legalPosture: applied.legalPosture,
        legalPostureAt: applied.clearedByThisPayment
          ? now
          : chargeById.get(applied.chargeId)?.legalPostureAt ?? null,
        updatedAt: now,
      })
      .where(
        and(
          eq(rentCharges.id, applied.chargeId),
          eq(rentCharges.organizationId, input.organizationId),
        ),
      );
  }

  return {
    payment,
    allocation,
    charges,
    firstCharge,
    firstChargeAmountCents: firstChargeRow?.amountCents ?? null,
    isPartial,
  };
}

/**
 * A payment that has not been voided. A void keeps the original row as it was,
 * credit included, and writes a reversal beside it (paymentVoid.ts), so a read
 * that picks out the payments still holding credit has to leave it out: the
 * credit of a voided $14,000 typo is not money anybody received.
 */
export const notVoidedPayment = (): SQL =>
  sql`NOT EXISTS (SELECT 1 FROM rent_payments v WHERE v.organization_id = ${rentPayments.organizationId} AND v.operation_key = 'void:' || ${rentPayments.id})`;

/** What applying a lease's held credit did. */
export interface AppliedHeldCredit {
  /** Cents moved from held credit onto charges. */
  appliedCents: number;
  /** Credit still held after every open charge is covered. */
  stillHeldCents: number;
  /** Charges the credit reached, as they stand afterwards. */
  charges: ChargeAfterPayment[];
}

/**
 * Apply money a tenant already paid, and that was held as credit, to the
 * lease's open charges (risk-money audit M3, #1099).
 *
 * `recordRentPayment` keeps cents that outlive every open charge as
 * `rent_payments.unapplied_cents`, "to be held as an explicit credit against
 * the next charge" (paymentAllocation.ts). Nothing ever applied it. A tenant
 * who paid January's rent on 28 December had the January charge created at
 * its full balance, flagged late after grace, and a statutory late fee
 * proposed, while their money sat in a column nothing read.
 *
 * The credit stays where it was received: each application is one
 * `rent_payment_allocations` row FROM THE PAYMENT THAT HELD IT, and the
 * payment's `allocated_cents` / `unapplied_cents` move by exactly that much.
 * So every applied cent still traces to money that arrived, and
 * `allocated_cents + unapplied_cents = amount_cents` holds afterwards.
 *
 * Oldest credit first (by the day it was received), and each credit is spread
 * by the same allocator a new payment uses: oldest charge first, rent before
 * late fees. A charge this payment already part-paid gets a further line: that
 * happens when another charge it had paid is voided (chargeCorrections.ts). A
 * charge under a notice to vacate is skipped: whether to accept money against it is the
 * operator's decision (see PartialPaymentUnderNoticeError).
 *
 * MUST run inside the caller's transaction: it locks the lease's ledger, the
 * credit payments and the open charges, so a payment recorded at the same
 * instant cannot spend the same balance. Idempotent: with no credit or no open charge
 * it writes nothing.
 */
export async function applyHeldRentCredit(
  tx: RentLedgerTx,
  input: { organizationId: number; leaseId: string },
): Promise<AppliedHeldCredit> {
  await lockRentLedger(tx, input);
  const credits = await tx
    .select()
    .from(rentPayments)
    .where(
      and(
        eq(rentPayments.leaseId, input.leaseId),
        eq(rentPayments.organizationId, input.organizationId),
        gt(rentPayments.unappliedCents, 0),
        notVoidedPayment(),
      ),
    )
    .orderBy(asc(rentPayments.receivedAt), asc(rentPayments.createdAt), asc(rentPayments.id))
    .for("update");
  const heldBefore = credits.reduce((sum, p) => sum + p.unappliedCents, 0);
  if (credits.length === 0) return { appliedCents: 0, stillHeldCents: 0, charges: [] };

  const openRows = await tx
    .select()
    .from(rentCharges)
    .where(
      and(
        eq(rentCharges.leaseId, input.leaseId),
        eq(rentCharges.organizationId, input.organizationId),
        gt(rentCharges.balanceCents, 0),
      ),
    )
    .orderBy(asc(rentCharges.chargedForMonth), asc(rentCharges.dueDate), asc(rentCharges.id))
    .for("update");
  if (openRows.length === 0) return { appliedCents: 0, stillHeldCents: heldBefore, charges: [] };

  // The charges as they stand, updated in memory as each credit lands, so the
  // second credit sees what the first one left.
  const live = new Map<string, OpenChargeForAllocation & { legalPosture: string; legalPostureAt: Date | null }>();
  for (const c of openRows) {
    live.set(c.id, { ...toAllocationCharge(c), legalPosture: c.legalPosture, legalPostureAt: c.legalPostureAt ?? null });
  }
  const touched = new Map<string, ChargeAfterPayment>();
  const now = clock.now();
  let appliedTotal = 0;

  for (const credit of credits) {
    // A charge under a notice to vacate is the operator's call, never this
    // job's: accepting rent against it can void the notice
    // (PartialPaymentUnderNoticeError). The credit waits for them.
    const candidates = [...live.values()].filter(
      (c) => c.legalPosture !== "notice_served" && c.amountCents + c.lateFeeCents - c.paidCents > 0,
    );
    if (candidates.length === 0) continue;

    const allocation = allocatePayment(credit.unappliedCents, candidates);
    assertAllocationBalances(credit.unappliedCents, allocation);
    if (allocation.appliedCents === 0) continue;

    const [{ lastSequence }] = await tx
      .select({ lastSequence: max(rentPaymentAllocations.sequence) })
      .from(rentPaymentAllocations)
      .where(
        and(
          eq(rentPaymentAllocations.paymentId, credit.id),
          eq(rentPaymentAllocations.organizationId, input.organizationId),
        ),
      );
    const base = Number(lastSequence ?? 0);

    await tx.insert(rentPaymentAllocations).values(
      allocation.allocations.map((line) => ({
        organizationId: input.organizationId,
        paymentId: credit.id,
        rentChargeId: line.chargeId,
        leaseId: input.leaseId,
        sequence: base + line.sequence,
        appliedToRentCents: line.appliedToRentCents,
        appliedToLateFeeCents: line.appliedToLateFeeCents,
        appliedCents: line.appliedCents,
        balanceBeforeCents: line.balanceBeforeCents,
        balanceAfterCents: line.balanceAfterCents,
        orderRule: allocation.orderRule,
      })),
    );

    await tx
      .update(rentPayments)
      .set({
        allocatedCents: credit.allocatedCents + allocation.appliedCents,
        unappliedCents: allocation.unappliedCents,
      })
      .where(and(eq(rentPayments.id, credit.id), eq(rentPayments.organizationId, input.organizationId)));

    for (const line of allocation.allocations) {
      const c = live.get(line.chargeId)!;
      const cleared = line.balanceAfterCents === 0;
      c.paidCents = line.paidAfterCents;
      c.balanceCents = line.balanceAfterCents;
      if (cleared) {
        c.legalPosture = "ok";
        c.legalPostureAt = now;
      }
      const prior = touched.get(c.id);
      touched.set(c.id, {
        chargeId: c.id,
        chargedForMonth: c.chargedForMonth,
        dueDate: c.dueDate,
        paidCents: c.paidCents,
        balanceCents: c.balanceCents,
        legalPosture: c.legalPosture,
        clearedByThisPayment: cleared || (prior?.clearedByThisPayment ?? false),
      });
    }
    appliedTotal += allocation.appliedCents;
  }

  for (const applied of touched.values()) {
    const c = live.get(applied.chargeId)!;
    await tx
      .update(rentCharges)
      .set({
        paidCents: applied.paidCents,
        balanceCents: applied.balanceCents,
        legalPosture: applied.legalPosture,
        legalPostureAt: c.legalPostureAt,
        updatedAt: now,
      })
      .where(and(eq(rentCharges.id, applied.chargeId), eq(rentCharges.organizationId, input.organizationId)));
  }

  return { appliedCents: appliedTotal, stillHeldCents: heldBefore - appliedTotal, charges: [...touched.values()] };
}
