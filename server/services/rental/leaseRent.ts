/**
 * What a lease's base rent IS, for a month.
 *
 * `rental_leases.monthly_rent_cents` is the STARTING rent. Scheduled increases
 * live in `lease_rent_schedule` and are never written back onto the lease,
 * because billing works every month out from the starting rent. So a place that
 * says what the rent is now asks here; only a place that shows, edits or copies
 * the lease's own terms reads the column (leaseRentReadersPopulation.test.ts).
 */
import { and, eq, inArray } from "drizzle-orm";
import { leaseRentSchedule, type rentalLeases } from "@shared/schema";
import { effectiveBaseRentForMonth, type RentScheduleStepInput } from "@shared/rental/rentEscalation";
import { db } from "../../db";
import { orgTodayIso } from "../../utils/orgToday";

/** Each lease's scheduled rent changes, in one query. A lease with none is not in the map. */
export async function rentStepsByLease(
  organizationId: number,
  leaseIds: readonly string[],
  reader: Pick<typeof db, "select"> = db,
): Promise<Map<string, RentScheduleStepInput[]>> {
  const byLease = new Map<string, RentScheduleStepInput[]>();
  const ids = [...new Set(leaseIds)];
  if (ids.length === 0) return byLease;
  const rows = await reader
    .select({
      leaseId: leaseRentSchedule.leaseId,
      effectiveMonth: leaseRentSchedule.effectiveMonth,
      stepType: leaseRentSchedule.stepType,
      amountCents: leaseRentSchedule.amountCents,
      pctBps: leaseRentSchedule.pctBps,
      cpiIndexBase: leaseRentSchedule.cpiIndexBase,
      cpiIndexCurrent: leaseRentSchedule.cpiIndexCurrent,
      floorPctBps: leaseRentSchedule.floorPctBps,
      ceilingPctBps: leaseRentSchedule.ceilingPctBps,
    })
    .from(leaseRentSchedule)
    .where(and(eq(leaseRentSchedule.organizationId, organizationId), inArray(leaseRentSchedule.leaseId, ids)));
  for (const row of rows) {
    const list = byLease.get(row.leaseId) ?? [];
    list.push({
      effectiveMonth: String(row.effectiveMonth).slice(0, 10),
      stepType: row.stepType,
      amountCents: row.amountCents ?? null,
      pctBps: row.pctBps ?? null,
      // numeric columns arrive as strings — normalise to number for the engine.
      cpiIndexBase: row.cpiIndexBase != null ? Number(row.cpiIndexBase) : null,
      cpiIndexCurrent: row.cpiIndexCurrent != null ? Number(row.cpiIndexCurrent) : null,
      floorPctBps: row.floorPctBps ?? null,
      ceilingPctBps: row.ceilingPctBps ?? null,
    });
    byLease.set(row.leaseId, list);
  }
  return byLease;
}

type LeaseRentTerms = Pick<typeof rentalLeases.$inferSelect, "id" | "monthlyRentCents">;
type LeaseWithEnd = LeaseRentTerms & { status: string; endDate: string | null };

/** The steps of these leases, loaded once: then any lease's rent for any month (YYYY-MM…). */
export async function leaseRentForMonths<L extends LeaseRentTerms>(
  organizationId: number,
  leases: readonly L[],
  reader: Pick<typeof db, "select"> = db,
): Promise<(lease: L, month: string) => number> {
  const steps = await rentStepsByLease(organizationId, leases.map((l) => l.id), reader);
  return (lease, month) => effectiveBaseRentForMonth(lease.monthlyRentCents, steps.get(lease.id) ?? [], month);
}

/**
 * Each lease's rent this month, by lease id. `today` is the account's own day
 * (YYYY-MM-DD); leave it out and it is looked up. A lease that is over keeps
 * the rent of its last month: an increase dated after it ended never happened.
 */
export async function currentLeaseRents(
  organizationId: number,
  leases: readonly LeaseWithEnd[],
  today?: string,
): Promise<Map<string, number>> {
  if (leases.length === 0) return new Map();
  const [rentFor, day] = await Promise.all([
    leaseRentForMonths(organizationId, leases),
    today ?? orgTodayIso(organizationId),
  ]);
  return new Map(leases.map((l) => {
    const last = l.status !== "active" && l.endDate !== null && l.endDate < day ? l.endDate : day;
    return [l.id, rentFor(l, last)] as const;
  }));
}
