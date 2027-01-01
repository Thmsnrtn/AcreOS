/**
 * Taking back a rent step or a meter reading that was typed wrong.
 *
 * Neither the rent charge nor the saved utility statement names the record it
 * was worked out from, so "used" is read from what would have been worked out:
 * the months a step sets, the two readings a statement bills between. A charge
 * or statement older than the record never used it. One that did is refused,
 * and the sentence says which.
 */
import { and, asc, eq, gte, isNull, lte } from "drizzle-orm";
import { leaseRentSchedule, meterReads, rentCharges, utilityBills } from "@shared/schema";
import { listed, periodName } from "@shared/rental/salesPeriods";
import { db } from "../../db";
import { lockRentLedger } from "./paymentPosting";

/** The record was used, so it was kept. The message says what used it. */
export class RecordInUse extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RecordInUse";
  }
}

/** Three names, or the ends of a longer run. */
const named = (sorted: readonly string[]) =>
  sorted.length <= 3 ? listed(sorted) : `${sorted[0]} to ${sorted[sorted.length - 1]} (${sorted.length} months)`;

/** Null when there is no such step on this lease. */
export async function removeRentStep(p: { organizationId: number; leaseId: string; stepId: string }): Promise<typeof leaseRentSchedule.$inferSelect | null> {
  return db.transaction(async (tx) => {
    await lockRentLedger(tx, p);
    const steps = await tx
      .select()
      .from(leaseRentSchedule)
      .where(and(eq(leaseRentSchedule.organizationId, p.organizationId), eq(leaseRentSchedule.leaseId, p.leaseId)))
      .orderBy(asc(leaseRentSchedule.effectiveMonth));
    const step = steps.find((s) => s.id === p.stepId);
    if (!step) return null;
    const from = `${step.effectiveMonth.slice(0, 7)}-01`;
    const charged = await tx
      .select({ month: rentCharges.chargedForMonth, createdAt: rentCharges.createdAt })
      .from(rentCharges)
      .where(and(
        eq(rentCharges.organizationId, p.organizationId),
        eq(rentCharges.leaseId, p.leaseId),
        eq(rentCharges.chargeType, "base_rent"),
        isNull(rentCharges.voidedAt),
        gte(rentCharges.chargedForMonth, from),
        gte(rentCharges.createdAt, step.createdAt),
      ))
      .orderBy(asc(rentCharges.chargedForMonth));
    // A later step to a set rent starts over, so this one plays no part from
    // there on. Only for rent charged once that later step was there.
    const startedOver = (c: (typeof charged)[number]) =>
      steps.some((s) =>
        s.effectiveMonth > step.effectiveMonth && s.effectiveMonth.slice(0, 7) <= c.month.slice(0, 7) &&
        s.stepType === "fixed_amount" && s.amountCents !== null && s.createdAt <= c.createdAt);
    const months = charged.filter((c) => !startedOver(c)).map((c) => c.month.slice(0, 7));
    if (months.length > 0) {
      throw new RecordInUse(
        `Rent for ${named(months)} was charged with this step, so it was kept. If the step is wrong, add the right one for ${from.slice(0, 7)} and it replaces this one. Rent already charged stays as it is.`,
      );
    }
    await tx.delete(leaseRentSchedule).where(and(eq(leaseRentSchedule.id, step.id), eq(leaseRentSchedule.organizationId, p.organizationId)));
    return step;
  });
}

/** Null when there is no such reading on this unit. */
export async function removeMeterRead(p: { organizationId: number; unitId: string; readId: string }): Promise<typeof meterReads.$inferSelect | null> {
  return db.transaction(async (tx) => {
    const [read] = await tx
      .select()
      .from(meterReads)
      .where(and(eq(meterReads.id, p.readId), eq(meterReads.unitId, p.unitId), eq(meterReads.organizationId, p.organizationId)))
      .for("update");
    if (!read) return null;
    const sameMeter = await tx
      .select({ id: meterReads.id, readOn: meterReads.readOn, createdAt: meterReads.createdAt })
      .from(meterReads)
      .where(and(eq(meterReads.organizationId, p.organizationId), eq(meterReads.unitId, p.unitId), eq(meterReads.utilityKind, read.utilityKind)))
      .orderBy(asc(meterReads.readOn));
    const bills = await tx
      .select({ periodStart: utilityBills.periodStart, periodEnd: utilityBills.periodEnd, generatedAt: utilityBills.generatedAt })
      .from(utilityBills)
      .where(and(
        eq(utilityBills.organizationId, p.organizationId),
        eq(utilityBills.unitId, p.unitId),
        eq(utilityBills.utilityKind, read.utilityKind),
        eq(utilityBills.method, "submeter"),
        lte(utilityBills.periodStart, read.readOn),
        gte(utilityBills.periodEnd, read.readOn),
      ))
      .orderBy(asc(utilityBills.periodStart));
    // A statement bills from the first reading in its period to the last one,
    // out of those recorded when it was made (pairPeriodReads).
    const usedBy = bills.filter((b) => {
      const seen = sameMeter.filter((r) =>
        r.readOn >= (b.periodStart ?? "") && r.readOn <= (b.periodEnd ?? "") && (b.generatedAt === null || r.createdAt <= b.generatedAt));
      return seen.length > 0 && (seen[0].id === read.id || seen[seen.length - 1].id === read.id);
    });
    if (usedBy.length > 0) {
      const periods = usedBy.map((b) => periodName({ periodStart: b.periodStart ?? "", periodEnd: b.periodEnd ?? "" }));
      throw new RecordInUse(
        `The saved ${read.utilityKind} statement for ${listed(periods)} was worked out from this reading, so it was kept. ` +
          `If the reading is wrong, record the right one for ${read.readOn} and it replaces this one. Then split that bill again.`,
      );
    }
    await tx.delete(meterReads).where(and(eq(meterReads.id, read.id), eq(meterReads.organizationId, p.organizationId)));
    return read;
  });
}
