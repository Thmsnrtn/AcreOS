/**
 * Charge a part first or last month at the amount the landlord and tenant agreed.
 *
 * The schedule skips these months, because the app never works out rent for
 * part of a month (founder ruling 2026-12-08), and nothing else could charge
 * one. So a tenant's payment for it found no charge, was held as credit, and was
 * taken off the next month's rent, which then looked half paid.
 *
 * The amount is always the landlord's: nothing here works one out or suggests
 * one. What is posted is an ordinary `base_rent` row, so payments, late notices,
 * statements, the pay link, aging, voiding and waiving treat it like any other.
 * The row is also what keeps the nightly job off the month.
 *
 * The due date is the lease's own due day, moved into the days the lease covers
 * (`partMonthsOf`): rent due on the 1st, on a lease that starts on the 15th, is
 * due on the 15th.
 *
 * MONEY POSTURE: a ledger writer only. It moves no funds.
 */
import { and, asc, eq, inArray, isNull, ne, or, sum } from "drizzle-orm";
import { formatCents } from "@shared/finance/cents";
import {
  IMPORTED_LEASE_NOTE, monthName, PART_MONTH_NOTE, partMonthsOf, withheldBySale, type ChargeablePartMonth,
} from "@shared/rental/rentSchedule";
import { properties, rentalLeases, rentCharges, type RentCharge } from "@shared/schema";
import { db } from "../../db";
import { leaseRentForMonths } from "./leaseRent";
import { applyHeldRentCredit, type AppliedHeldCredit, type RentLedgerTx } from "./paymentPosting";
import { propertySales, trackedFromMonths } from "./rentChargeGenerator";

type Lease = typeof rentalLeases.$inferSelect;
type Reader = Pick<typeof db, "select">;

/** A refusal in words the landlord reads. */
export class PartMonthRefused extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
    this.name = "PartMonthRefused";
  }
}

const partMonths = (lease: Lease) => partMonthsOf({
  startDate: String(lease.startDate), endDate: lease.endDate, rentDueDayOfMonth: lease.rentDueDayOfMonth,
});

/**
 * The lease this one renewed, and the one that renewed it: the same tenant, so
 * when a new term starts mid-month both cover part of that month.
 */
async function leasesBesideIt(reader: Reader, lease: Lease): Promise<Lease[]> {
  const beside = [
    ...(lease.parentLeaseId ? [and(eq(rentalLeases.id, lease.parentLeaseId), eq(rentalLeases.status, "renewed"))] : []),
    ...(lease.status === "renewed" ? [and(eq(rentalLeases.parentLeaseId, lease.id), ne(rentalLeases.status, "draft"))] : []),
  ];
  if (beside.length === 0) return [];
  return reader.select().from(rentalLeases).where(and(eq(rentalLeases.organizationId, lease.organizationId), or(...beside)));
}

/** The most `lease` may be charged for `month`, and what the lease beside it already charges. */
async function roomIn(reader: Reader, lease: Lease, beside: readonly Lease[], months: readonly string[]) {
  const rentFor = await leaseRentForMonths(lease.organizationId, [lease, ...beside], reader);
  const rows = beside.length === 0 || months.length === 0 ? [] : await reader
    .select({ leaseId: rentCharges.leaseId, month: rentCharges.chargedForMonth, cents: sum(rentCharges.amountCents).mapWith(Number) })
    .from(rentCharges)
    .where(and(
      eq(rentCharges.organizationId, lease.organizationId),
      inArray(rentCharges.leaseId, beside.map((l) => l.id)),
      inArray(rentCharges.chargedForMonth, [...months]),
      eq(rentCharges.chargeType, "base_rent"),
      isNull(rentCharges.voidedAt),
    ))
    .groupBy(rentCharges.leaseId, rentCharges.chargedForMonth);
  return (month: string) => {
    const fullRentCents = rentFor(lease, month);
    const charged = rows.filter((r) => r.month === month && r.cents > 0);
    const besideCents = charged.reduce((s, r) => s + r.cents, 0);
    // The rent can change with the new term, so the two together may reach the higher one.
    const monthCents = Math.max(fullRentCents, ...charged.map((r) => rentFor(beside.find((l) => l.id === r.leaseId)!, month)));
    return { fullRentCents, besideCents, monthCents, maxCents: Math.max(0, Math.min(fullRentCents, monthCents - besideCents)) };
  };
}

/** A lease no rent is charged on: a draft, one that ended before it started, one on a deleted property. */
async function chargesNoRent(reader: Reader, lease: Lease): Promise<PartMonthRefused | null> {
  if (lease.status === "draft") {
    return new PartMonthRefused("LEASE_IS_A_DRAFT", "This lease is still a draft, so no rent is charged on it. Activate it first.");
  }
  if (lease.endDate !== null && lease.endDate < lease.startDate) {
    return new PartMonthRefused("LEASE_NEVER_STARTED", "This lease ended before it started, so no rent was ever due on it.");
  }
  const [property] = await reader.select({ status: properties.status }).from(properties)
    .where(and(eq(properties.id, lease.propertyId), eq(properties.organizationId, lease.organizationId)));
  if (!property || property.status === "deleted") {
    return new PartMonthRefused("PROPERTY_DELETED", "This lease's property was deleted, so no rent is charged on it.");
  }
  return null;
}

export interface LedgerPartMonths {
  /** Part months with nothing charged, which the landlord can charge now. */
  open: Array<ChargeablePartMonth & {
    /** From before this lease was entered here, so the tenant may long since have paid it. */
    beforeTracking: boolean;
  }>;
  /** Charges posted for a part month, on a lease whose dates now cover the whole of it. */
  nowWholeChargeIds: string[];
}

/** What the lease's ledger says about its part months. Read only. */
export async function ledgerPartMonths(
  lease: Lease,
  charges: readonly RentCharge[],
  today: string,
): Promise<LedgerPartMonths> {
  const parts = partMonths(lease);
  const rent = charges.filter((c) => c.chargeType === "base_rent");
  const posted = rent.filter((c) => !c.voidedAt && c.notes?.startsWith(PART_MONTH_NOTE) && !parts.some((p) => p.chargedForMonth === c.chargedForMonth));
  const uncharged = parts.filter((p) =>
    !rent.some((c) => c.chargedForMonth === p.chargedForMonth) && !(p.code === "partial_final_period" && p.chargedForMonth > today));
  if (posted.length === 0 && uncharged.length === 0) return { open: [], nowWholeChargeIds: [] };
  if (await chargesNoRent(db, lease)) return { open: [], nowWholeChargeIds: [] };

  const org = lease.organizationId;
  const [beside, sales, tracked] = await Promise.all([
    leasesBesideIt(db, lease), propertySales(org, [lease.propertyId]), trackedFromMonths(org, [lease]),
  ]);
  const room = await roomIn(db, lease, beside, uncharged.map((p) => p.chargedForMonth));
  return {
    open: uncharged
      .filter((p) => !withheldBySale(p.chargedForMonth, sales.get(lease.propertyId)))
      .map((p) => ({
        ...p,
        maxCents: room(p.chargedForMonth).maxCents,
        isSection8: lease.isSection8,
        beforeTracking: p.chargedForMonth < tracked.get(lease.id)!,
      }))
      // Nothing left to charge: the lease beside it has the whole month. And an
      // imported tenant's rent from before the import was the seller's.
      .filter((p) => p.maxCents > 0 && !(p.beforeTracking && lease.notes?.startsWith(IMPORTED_LEASE_NOTE))),
    nowWholeChargeIds: posted
      .filter((c) => c.amountCents < room(c.chargedForMonth).fullRentCents && coversWholeMonth(lease, c.chargedForMonth))
      .map((c) => c.id),
  };
}

/** The part months a payment taken now could be meant for, while nothing is charged for them. */
export async function unchargedPartMonths(lease: Lease, today: string): Promise<string[]> {
  if (partMonths(lease).length === 0) return [];
  const charges = await db.select().from(rentCharges)
    .where(and(eq(rentCharges.organizationId, lease.organizationId), eq(rentCharges.leaseId, lease.id)));
  return (await ledgerPartMonths(lease, charges, today)).open.filter((p) => !p.beforeTracking).map((p) => monthName(p.chargedForMonth));
}

/** For a month that isn't a part month: does the lease reach it at all? */
const coversWholeMonth = (lease: Lease, month: string) =>
  month >= String(lease.startDate).slice(0, 10) && (lease.endDate === null || month <= lease.endDate);

export interface PostPartMonthInput {
  organizationId: number;
  leaseId: string;
  /** YYYY-MM-01. */
  month: string;
  amountCents: number;
  /** Both given on a lease a housing authority pays part of; neither on any other. */
  hapPortionCents?: number;
  tenantPortionCents?: number;
  /** The account's own day, YYYY-MM-DD. */
  today: string;
}

/**
 * Post it. The lease is locked first, and with it the one it renewed or was
 * renewed by, so two people at once post one charge and the two leases cannot
 * together pass a full month. Null: no such lease on this account. MUST run
 * inside `db.transaction(...)`.
 */
export async function postPartMonthRent(
  tx: RentLedgerTx,
  input: PostPartMonthInput,
): Promise<{ charge: RentCharge; credit: AppliedHeldCredit } | null> {
  const { organizationId: org, month, amountCents } = input;
  const [found] = await tx.select().from(rentalLeases)
    .where(and(eq(rentalLeases.id, input.leaseId), eq(rentalLeases.organizationId, org)));
  if (!found) return null;
  const family = [found, ...(await leasesBesideIt(tx, found))].map((l) => l.id);
  const locked = await tx.select().from(rentalLeases)
    .where(and(eq(rentalLeases.organizationId, org), inArray(rentalLeases.id, family)))
    .orderBy(asc(rentalLeases.id))
    .for("update");
  const lease = locked.find((l) => l.id === input.leaseId);
  if (!lease) return null;

  const noRent = await chargesNoRent(tx, lease);
  if (noRent) throw noRent;
  const named = monthName(month);
  const part = partMonths(lease).find((p) => p.chargedForMonth === month);
  if (!part) {
    throw new PartMonthRefused(
      "NOT_A_PART_MONTH",
      `${named} isn't a part month of this lease. Only the month a lease starts in after the 1st, or ends in before the last day, is charged this way.`,
    );
  }
  const [existing] = await tx.select({ voidedAt: rentCharges.voidedAt }).from(rentCharges)
    .where(and(
      eq(rentCharges.organizationId, org), eq(rentCharges.leaseId, lease.id),
      eq(rentCharges.chargedForMonth, month), eq(rentCharges.chargeType, "base_rent"),
    ));
  if (existing?.voidedAt) {
    throw new PartMonthRefused("MONTH_WAS_VOIDED", `${named} was charged on this lease and then voided. Use Charge again on that month in the lease's ledger.`);
  }
  if (existing) throw alreadyCharged(named);
  // The last part month can still move while the lease runs. The first can't,
  // and is often paid before the tenant moves in.
  if (part.code === "partial_final_period" && month > input.today) {
    throw new PartMonthRefused("MONTH_NOT_BEGUN", `${named} hasn't begun yet. Charge the last part month once it has, in case the lease's end date changes.`);
  }
  const sale = (await propertySales(org, [lease.propertyId], tx)).get(lease.propertyId);
  if (withheldBySale(month, sale)) {
    throw new PartMonthRefused("PROPERTY_SOLD", sale?.soldOn
      ? `The property was sold on ${sale.soldOn}, before ${named}, so that month's rent isn't yours to charge.`
      : "This lease's property is marked sold with no sold date, so no rent is charged on it. Add the date on the property first.");
  }

  const room = (await roomIn(tx, lease, await leasesBesideIt(tx, lease), [month]))(month);
  if (amountCents > room.maxCents) {
    const alone = amountCents > room.fullRentCents;
    throw new PartMonthRefused("MORE_THAN_A_FULL_MONTH", room.maxCents === 0 && room.besideCents > 0
      ? `The other lease for this tenancy, before or after its renewal, already charges a full month's rent for ${named}.`
      : alone && room.besideCents === 0
        ? `The lease covers only part of ${named}, so it can't be charged more than that month's full rent of ${formatCents(room.fullRentCents)}.`
        : `The other lease for this tenancy, before or after its renewal, already charges ${formatCents(room.besideCents)} for ${named}. ` +
          `The two together can't be more than a full month's rent, so enter ${formatCents(room.maxCents)} or less.`);
  }

  const { hapPortionCents: hap, tenantPortionCents: tenant } = input;
  if (lease.isSection8 && (hap === undefined || tenant === undefined)) {
    throw new PartMonthRefused(
      "SPLIT_NEEDED",
      "A housing authority pays part of this rent. Enter how much of this month it pays and how much the tenant pays. RangeMeridian doesn't work that out.",
    );
  }
  if (!lease.isSection8 && (hap !== undefined || tenant !== undefined)) {
    throw new PartMonthRefused("SPLIT_NOT_USED", "No housing authority pays part of this lease's rent, so there is nothing to split.");
  }
  if (hap !== undefined && tenant !== undefined && hap + tenant !== amountCents) {
    throw new PartMonthRefused("SPLIT_DOES_NOT_ADD_UP", `The two parts come to ${formatCents(hap + tenant)}, not ${formatCents(amountCents)}. They must add up to the amount charged.`);
  }

  const [created] = await tx.insert(rentCharges).values({
    organizationId: org,
    leaseId: lease.id,
    chargedForMonth: month,
    dueDate: part.dueDate,
    amountCents,
    hapPortionCents: hap ?? null,
    tenantPortionCents: tenant ?? null,
    paidCents: 0,
    balanceCents: amountCents,
    notes: `${PART_MONTH_NOTE} the lease ${part.code === "partial_first_period" ? "starts" : "ends"} ${part.leaseDay}. Amount entered by hand on ${input.today}.`,
  }).onConflictDoNothing().returning({ id: rentCharges.id });
  // The scheduled job does not lock the lease; the month's unique key settles it.
  if (!created) throw alreadyCharged(named);

  const credit = await applyHeldRentCredit(tx, { organizationId: org, leaseId: lease.id });
  // Re-read: held credit may already have paid some of it.
  const [charge] = await tx.select().from(rentCharges)
    .where(and(eq(rentCharges.id, created.id), eq(rentCharges.organizationId, org)));
  return { charge, credit };
}

const alreadyCharged = (named: string) =>
  new PartMonthRefused("MONTH_ALREADY_CHARGED", `${named} is already charged on this lease, so nothing was added.`);
