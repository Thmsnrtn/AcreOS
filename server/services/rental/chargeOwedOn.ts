/**
 * What one rent charge still owed on a given day.
 *
 * A charge row holds today's balance only. A late fee asked about for a past
 * day, or on a charge that was paid late and is now settled, needs what was
 * owed then: today's balance with every payment received since put back.
 */
import { and, eq, gt, inArray, or } from "drizzle-orm";
import { addDaysIso } from "@shared/dates/calendar";
import { rentPaymentAllocations, rentPayments, type RentCharge } from "@shared/schema";
import { db } from "../../db";
import { notVoidedPayment } from "./paymentPosting";

export interface ChargeOwed {
  /** The day the figures are for: the day asked about, or the day it was paid off if that came first. */
  day: string;
  balanceCents: number;
  /** Set when it was paid off by the day asked about. The balance is what that day's payment covered. */
  paidOn: string | null;
}

export async function chargeOwedOn(
  charge: Pick<RentCharge, "id" | "organizationId" | "leaseId" | "balanceCents">,
  day: string,
): Promise<ChargeOwed> {
  const lines = await db
    .select({
      paymentId: rentPaymentAllocations.paymentId,
      applied: rentPaymentAllocations.appliedCents,
      released: rentPaymentAllocations.releasedCents,
    })
    .from(rentPaymentAllocations)
    .where(and(eq(rentPaymentAllocations.organizationId, charge.organizationId), eq(rentPaymentAllocations.rentChargeId, charge.id)));
  const payments = await db
    .select({ id: rentPayments.id, receivedAt: rentPayments.receivedAt, amount: rentPayments.amountCents, unapplied: rentPayments.unappliedCents })
    .from(rentPayments)
    .where(and(
      eq(rentPayments.organizationId, charge.organizationId),
      gt(rentPayments.amountCents, 0),
      notVoidedPayment(),
      or(eq(rentPayments.rentChargeId, charge.id), inArray(rentPayments.id, lines.map((l) => l.paymentId))),
    ));
  const paid = payments
    .map((p) => {
      const mine = lines.filter((l) => l.paymentId === p.id);
      // A payment from before allocation lines existed went to its one charge.
      const cents = mine.length > 0 ? mine.reduce((s, l) => s + l.applied - l.released, 0) : p.amount - p.unapplied;
      return { on: String(p.receivedAt).slice(0, 10), cents };
    })
    .filter((p) => p.cents > 0);

  const owedAfter = (d: string) => charge.balanceCents + paid.filter((p) => p.on > d).reduce((s, p) => s + p.cents, 0);
  const balanceCents = owedAfter(day);
  if (balanceCents > 0) return { day, balanceCents, paidOn: null };
  const paidOn = paid.map((p) => p.on).filter((on) => on <= day).sort().at(-1);
  if (!paidOn) return { day, balanceCents: 0, paidOn: null };
  return { day: paidOn, balanceCents: owedAfter(addDaysIso(paidOn, -1)), paidOn };
}
