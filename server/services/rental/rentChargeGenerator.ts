/**
 * Scheduled rent-charge generation.
 *
 * Rent charges were only ever created by an operator pressing "seed 12 months".
 * A landlord who never pressed it had an empty `rent_charges` table, so aging
 * buckets, the collected-% tile, the late-fee engine and every arrears number
 * computed over rent that was owed and never recorded. Nothing lied louder than
 * "$0 outstanding" on a unit that was two months behind.
 *
 * This module turns the lease's own schedule into the ledger, and it is
 * idempotent twice over:
 *   1. `planRentCharges` (pure, shared/rental/rentSchedule.ts) subtracts the
 *      periods already on the ledger, so a re-run plans nothing;
 *   2. the insert is `ON CONFLICT DO NOTHING` against
 *      `rent_charges_lease_month_uk (lease_id, charged_for_month)`, so even a
 *      concurrent double-run cannot double-charge.
 *
 * Partial first/final periods are NOT generated — proration is a lease term
 * AcreOS does not hold, and inventing a convention would overcharge somebody.
 * They come back as `skipped` for the operator to post at the agreed amount.
 *
 * Ledger only. No processor, no collection, no funds movement anywhere in this
 * file (founder ruling "be the rail, not the provider").
 */

import { and, eq, inArray, isNotNull, min, or, sql, type SQL } from "drizzle-orm";
import { db } from "../../db";
import { organizations, properties, rentCharges, rentalLeases, leaseRentSchedule } from "@shared/schema";
import { realLease } from "../onboarding/sampleFilters";
import {
  monthsBeforeLedger,
  planRentCharges,
  propertySaleOf,
  type LeaseScheduleInput,
  type PlannedRentCharge,
  type PropertySale,
  type SkippedRentPeriod,
} from "@shared/rental/rentSchedule";
import type { RentScheduleStepInput } from "@shared/rental/rentEscalation";
import { logger } from "../../utils/logger";
import { applyHeldRentCredit } from "./paymentPosting";

/**
 * Leases whose rent should be on the ledger. The list itself lives in
 * shared/rental/leaseActivation.ts — the same module that defines the
 * activation transition INTO `active` (S-04) — so "activated ⇒ charges
 * run" is one fact in one place. Re-exported here for existing importers.
 */
export { GENERATABLE_LEASE_STATUSES } from "@shared/rental/leaseActivation";
import { GENERATABLE_LEASE_STATUSES } from "@shared/rental/leaseActivation";

/**
 * A lease on a property the operator has NOT deleted. Deleting a property sets
 * `status = 'deleted'` and never touched its leases, so rent kept posting for a
 * building that was gone. New deletes are refused while a lease is running
 * (routes-properties.ts); this covers the rows already in that state.
 */
export const leaseOnLiveProperty = (): SQL =>
  sql`NOT EXISTS (SELECT 1 FROM ${properties} WHERE ${properties.id} = ${rentalLeases.propertyId} AND ${properties.status} = 'deleted')`;

/**
 * A lease the generator may post for: a running one, or one that was renewed
 * and still owes rent up to the day before its new term starts. A `renewed`
 * lease must carry an end date, because the planner stops only at one.
 */
export const generatableLease = (): SQL =>
  and(
    or(
      inArray(rentalLeases.status, [...GENERATABLE_LEASE_STATUSES]),
      and(eq(rentalLeases.status, "renewed"), isNotNull(rentalLeases.endDate)),
    ),
    leaseOnLiveProperty(),
  )!;

type TrackedLease = Pick<typeof rentalLeases.$inferSelect, "id" | "parentLeaseId" | "createdAt">;

/**
 * The month AcreOS started tracking each lease (YYYY-MM-01): the month its row
 * was created. A renewal is a new row for the same tenancy, so it takes the
 * earliest month of the leases it renewed, including the first month on their
 * ledgers. Otherwise a renewal recorded a month or two late would lose them.
 *
 * The scheduled cycle posts nothing before this month. Without that floor,
 * entering a sitting tenant with their real start date posted years of rent
 * overnight, all of it called late.
 */
export async function trackedFromMonths(
  organizationId: number,
  leases: readonly TrackedLease[],
): Promise<Map<string, string>> {
  const createdMonth = (l: TrackedLease) => `${l.createdAt.toISOString().slice(0, 7)}-01`;
  const renewed = new Map<string, TrackedLease>();
  let wanted = leases.map((l) => l.parentLeaseId).filter((id): id is string => id !== null);
  while (wanted.length > 0) {
    // Only a `renewed` parent is the same tenancy; the column alone is not proof.
    const parents = await db
      .select({ id: rentalLeases.id, parentLeaseId: rentalLeases.parentLeaseId, createdAt: rentalLeases.createdAt })
      .from(rentalLeases)
      .where(and(
        eq(rentalLeases.organizationId, organizationId),
        eq(rentalLeases.status, "renewed"),
        inArray(rentalLeases.id, [...new Set(wanted)]),
      ));
    for (const p of parents) renewed.set(p.id, p);
    wanted = parents.map((p) => p.parentLeaseId).filter((id): id is string => id !== null && !renewed.has(id));
  }
  const ledgers = renewed.size === 0 ? [] : await db
    .select({ leaseId: rentCharges.leaseId, first: min(rentCharges.chargedForMonth) })
    .from(rentCharges)
    .where(and(eq(rentCharges.organizationId, organizationId), inArray(rentCharges.leaseId, [...renewed.keys()])))
    .groupBy(rentCharges.leaseId);
  const firstPosted = new Map(ledgers.map((r) => [r.leaseId, r.first]));

  return new Map(leases.map((lease) => {
    const months = [createdMonth(lease)];
    const seen = new Set<string>();
    let parentId = lease.parentLeaseId;
    while (parentId !== null && renewed.has(parentId) && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = renewed.get(parentId)!;
      months.push(createdMonth(parent));
      const first = firstPosted.get(parentId);
      if (first) months.push(first);
      parentId = parent.parentLeaseId;
    }
    return [lease.id, months.sort()[0]];
  }));
}

/** Which of these properties are marked sold, and on what day. Asked for by everything that plans rent. */
export async function propertySales(
  organizationId: number,
  propertyIds: readonly number[],
  reader: Pick<typeof db, "select"> = db,
): Promise<Map<number, PropertySale>> {
  if (propertyIds.length === 0) return new Map();
  const rows = await reader
    .select({ id: properties.id, status: properties.status, soldDate: properties.soldDate, timeZone: organizations.timezone })
    .from(properties)
    .innerJoin(organizations, eq(organizations.id, properties.organizationId))
    .where(and(eq(properties.organizationId, organizationId), inArray(properties.id, [...new Set(propertyIds)]), eq(properties.status, "sold")));
  return new Map(rows.flatMap((p) => {
    const sale = propertySaleOf(p, p.timeZone);
    return sale ? [[p.id, sale] as const] : [];
  }));
}

export interface LeaseChargePlanView {
  leaseId: string;
  propertyId: number;
  unitLabel: string | null;
  monthlyRentCents: number;
  create: PlannedRentCharge[];
  skipped: SkippedRentPeriod[];
  /** Total cents that would be posted if the operator confirms. */
  totalToPostCents: number;
  /**
   * Months from before the first one on the ledger. NOT in `create` and never
   * posted by default: the operator posts them by naming a `fromMonth`.
   */
  earlier: PlannedRentCharge[];
}

/**
 * READ-ONLY. What generation WOULD post, per lease, through `throughDate`.
 * This is what the operator reviews before any charge is written.
 */
export async function previewScheduledCharges(args: {
  organizationId: number;
  /** YYYY-MM-DD horizon; periods whose month starts on or before this. */
  throughDate: string;
  /** Limit to one lease. Omit for the whole org. */
  leaseId?: string;
  /**
   * Leave the "Try with sample data" lease out. The scheduled rent cycle sets
   * this: nothing may post charges, on a schedule, against a demonstration
   * lease. The operator's own button leaves it unset — posting a sample month
   * by hand is the operator's explicit act.
   */
  realLeasesOnly?: boolean;
  /**
   * Post nothing from before AcreOS was tracking the lease (`trackedFromMonths`).
   * Set wherever the operator is not looking at the months first: the scheduled
   * cycle and Pax. The Rent due card leaves it unset, because it lists them.
   */
  fromTrackedMonth?: boolean;
  /** YYYY-MM-01: the operator chose the first month to post. */
  fromMonth?: string;
}): Promise<{ leases: LeaseChargePlanView[]; totalToPostCents: number; chargeCount: number }> {
  const conditions = [
    eq(rentalLeases.organizationId, args.organizationId),
    generatableLease(),
  ];
  if (args.realLeasesOnly) conditions.push(realLease());
  if (args.leaseId) conditions.push(eq(rentalLeases.id, args.leaseId));

  const leases = await db.select().from(rentalLeases).where(and(...conditions));
  if (leases.length === 0) return { leases: [], totalToPostCents: 0, chargeCount: 0 };

  const leaseIds = leases.map((l) => l.id);
  const existing = await db
    .select({ leaseId: rentCharges.leaseId, chargedForMonth: rentCharges.chargedForMonth })
    .from(rentCharges)
    .where(and(eq(rentCharges.organizationId, args.organizationId), inArray(rentCharges.leaseId, leaseIds)));

  const existingByLease = new Map<string, string[]>();
  for (const row of existing) {
    const list = existingByLease.get(row.leaseId) ?? [];
    list.push(String(row.chargedForMonth).slice(0, 10));
    existingByLease.set(row.leaseId, list);
  }

  // Batch-load commercial escalation steps (Wave 4). Most leases have none, in
  // which case they stay out of this map entirely and planForLease bills the flat
  // monthly rent, exactly as before. Batched to avoid an N+1 across leases.
  const scheduleRows = await db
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
    .where(and(
      eq(leaseRentSchedule.organizationId, args.organizationId),
      inArray(leaseRentSchedule.leaseId, leaseIds),
    ));

  const stepsByLease = new Map<string, RentScheduleStepInput[]>();
  for (const row of scheduleRows) {
    const list = stepsByLease.get(row.leaseId) ?? [];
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
    stepsByLease.set(row.leaseId, list);
  }

  const sales = await propertySales(args.organizationId, leases.map((l) => l.propertyId));
  const trackedFrom = args.fromTrackedMonth ? await trackedFromMonths(args.organizationId, leases) : null;

  const views: LeaseChargePlanView[] = [];
  for (const lease of leases) {
    const schedule = scheduleInput(lease, sales.get(lease.propertyId) ?? null, stepsByLease.get(lease.id) ?? []);
    const existingMonths = existingByLease.get(lease.id) ?? [];
    const plan = planRentCharges({
      lease: schedule,
      existingMonths,
      throughDate: args.throughDate,
      notBeforeMonth: trackedFrom?.get(lease.id),
      fromMonth: args.fromMonth,
    });
    const earlier = args.fromTrackedMonth || args.fromMonth
      ? []
      : monthsBeforeLedger({ lease: schedule, existingMonths, notes: lease.notes, throughDate: args.throughDate });
    if (earlier.length === 0 && plan.create.length === 0 && plan.skipped.every((s) => s.code === "already_on_ledger")) continue;
    views.push({
      leaseId: lease.id,
      propertyId: lease.propertyId,
      unitLabel: lease.unitLabel,
      monthlyRentCents: lease.monthlyRentCents,
      create: plan.create,
      skipped: plan.skipped.filter((s) => s.code !== "already_on_ledger"),
      totalToPostCents: plan.create.reduce((s, c) => s + c.amountCents, 0),
      earlier,
    });
  }

  return {
    leases: views,
    totalToPostCents: views.reduce((s, v) => s + v.totalToPostCents, 0),
    chargeCount: views.reduce((s, v) => s + v.create.length, 0),
  };
}

/** A lease row in the shape the planner reads. The sale is asked for, so no caller can forget it. */
export function scheduleInput(
  lease: typeof rentalLeases.$inferSelect,
  propertySale: PropertySale | null,
  scheduleSteps: readonly RentScheduleStepInput[] = [],
): LeaseScheduleInput {
  return {
    startDate: String(lease.startDate).slice(0, 10),
    endDate: lease.endDate ? String(lease.endDate).slice(0, 10) : null,
    rentDueDayOfMonth: lease.rentDueDayOfMonth,
    monthlyRentCents: lease.monthlyRentCents,
    scheduleSteps,
    propertySale,
    isSection8: lease.isSection8,
    hapPortionCents: lease.hapPortionCents,
    tenantPortionCents: lease.tenantPortionCents,
  };
}

export interface GenerationResult {
  leasesConsidered: number;
  inserted: number;
  /** Planned but lost the ON CONFLICT race — proof of idempotency, not a fault. */
  skippedDuplicate: number;
  skippedPartialPeriods: SkippedRentPeriod[];
  insertedTotalCents: number;
  /** Held tenant credit applied to open charges this run (risk-money audit M3). */
  creditAppliedCents: number;
}

/**
 * Post the scheduled charges. Idempotent — a second run over the same horizon
 * inserts nothing.
 */
export async function generateScheduledCharges(args: {
  organizationId: number;
  throughDate: string;
  leaseId?: string;
  userId?: string;
  /** See previewScheduledCharges — set by the scheduled cycle only. */
  realLeasesOnly?: boolean;
  /** See previewScheduledCharges — set by the scheduled cycle and Pax. */
  fromTrackedMonth?: boolean;
  /** See previewScheduledCharges — the operator's own choice on Rent due. */
  fromMonth?: string;
}): Promise<GenerationResult> {
  const preview = await previewScheduledCharges(args);
  const result: GenerationResult = {
    leasesConsidered: preview.leases.length,
    inserted: 0,
    skippedDuplicate: 0,
    skippedPartialPeriods: [],
    insertedTotalCents: 0,
    creditAppliedCents: 0,
  };

  for (const view of preview.leases) {
    result.skippedPartialPeriods.push(...view.skipped);
    for (const c of view.create) {
      // ON CONFLICT DO NOTHING on (lease_id, charged_for_month): the unique
      // index IS the double-charge guard, exactly as
      // ach_debit_attempts_period_uidx is on the borrower side.
      const rows = await db
        .insert(rentCharges)
        .values({
          organizationId: args.organizationId,
          leaseId: view.leaseId,
          chargedForMonth: c.chargedForMonth,
          dueDate: c.dueDate,
          amountCents: c.amountCents,
          hapPortionCents: c.hapPortionCents,
          tenantPortionCents: c.tenantPortionCents,
          paidCents: 0,
          balanceCents: c.amountCents,
        })
        .onConflictDoNothing()
        .returning({ id: rentCharges.id, amountCents: rentCharges.amountCents });
      if (rows.length > 0) {
        result.inserted += 1;
        result.insertedTotalCents += rows[0].amountCents;
      } else {
        result.skippedDuplicate += 1;
      }
    }
    // Money the tenant already paid and that was held as credit goes onto
    // the charges now open — before the daily cycle can call them late
    // (risk-money audit M3). It runs for every lease in this run's plan, so a
    // credit stranded before this existed is applied (oldest open charge
    // first) the next time its lease has a charge to post.
    const credit = await db.transaction((tx) =>
      applyHeldRentCredit(tx, { organizationId: args.organizationId, leaseId: view.leaseId }),
    );
    result.creditAppliedCents += credit.appliedCents;
  }

  logger.info("[BH-3] scheduled rent charges posted", {
    orgId: args.organizationId,
    userId: args.userId,
    leaseId: args.leaseId ?? null,
    throughDate: args.throughDate,
    leasesConsidered: result.leasesConsidered,
    inserted: result.inserted,
    skippedDuplicate: result.skippedDuplicate,
    partialPeriodsSkipped: result.skippedPartialPeriods.length,
    insertedTotalCents: result.insertedTotalCents,
    creditAppliedCents: result.creditAppliedCents,
  });

  return result;
}
