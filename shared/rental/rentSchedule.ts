/**
 * Rent-charge scheduling — which periods a lease owes, and which of those are
 * already on the ledger.
 *
 * What was missing
 * ────────────────
 * `POST /api/leases/:id/rent-charges/seed` existed, but nothing ever generated
 * a charge on the lease's own schedule. A landlord who never pressed "seed"
 * had an empty ledger, so aging buckets, the collected-% tile and the late-fee
 * engine were all computing over rent that was owed and never recorded.
 *
 * Three rules this module enforces
 * ────────────────────────────────
 * 1. IDEMPOTENT PER PERIOD. `planRentCharges` is given the set of months
 *    already on the ledger and returns only the missing ones. A second run
 *    with the first run's output folded in returns an empty `create` list.
 *    (The DB unique index `rent_charges_lease_month_uk` is the second line of
 *    defence; this planner is the first, so the common path never even
 *    attempts a duplicate insert.)
 * 2. NO INVENTED PRORATION. A lease that starts or ends mid-month owes a
 *    partial period whose amount depends on the proration convention written
 *    into the lease (monthly/30ths, actual days, half-month). We do not hold
 *    that term, so we do NOT compute an amount: the partial period comes back
 *    as a `skipped` entry with a reason, and the operator charges it at the
 *    figure they agreed (server/services/rental/partMonthCharge.ts). Charging a
 *    full month for a half month of tenancy would be an overcharge we invented.
 * 3. NO BACK-FILL BEFORE THE LEDGER'S FIRST MONTH. An imported lease keeps the
 *    seller's start date; the months before the import were never owed to the
 *    buyer, so planning starts at the first month already on the ledger when
 *    there is one.
 * 4. NOTHING POSTED UNATTENDED FROM BEFORE ACREOS TRACKED THE LEASE. A sitting
 *    tenant is entered with their real start date, sometimes years back. The
 *    daily job passes `notBeforeMonth` so it never turns that history into
 *    rent owed; the operator can still post those months by hand (`fromMonth`).
 * 5. NOTHING POSTED FOR A MONTH THAT STARTS AFTER THE PROPERTY WAS SOLD (founder
 *    decision 2026-12-30). The month the sale falls in is posted whole: a part
 *    month is never invented. Months are withheld, not marked: once the sold
 *    mark goes or its date moves later, the next run finds them missing from the
 *    ledger and posts them like any other gap.
 *
 * Pure module: no DB, no I/O. `throughDate` is passed in, never read from the
 * clock, so the planner is deterministic and testable.
 */

import {
  effectiveBaseRentForMonth,
  type RentScheduleStepInput,
} from "./rentEscalation";
import { recordedDay } from "../dates/periods";

export interface LeaseScheduleInput {
  /** YYYY-MM-DD, first day of the tenancy. */
  startDate: string;
  /** YYYY-MM-DD, last day of the tenancy. Null ⇒ month-to-month. */
  endDate: string | null;
  /** 1-31; clamped to the last day of short months. */
  rentDueDayOfMonth: number;
  /** Integer cents of full-period rent — the BASE before any escalation step. */
  monthlyRentCents: number;
  /**
   * Commercial rent-escalation steps (Wave 4). OPTIONAL and additive: omitted or
   * empty for every residential lease and every commercial lease without defined
   * escalation, in which case each period is billed the flat monthlyRentCents,
   * unchanged. When present, the amount for each period is the escalated base for
   * that month (see effectiveBaseRentForMonth).
   */
  scheduleSteps?: readonly RentScheduleStepInput[];
  /** Section 8 splits, carried onto the charge when present. */
  isSection8?: boolean;
  hapPortionCents?: number | null;
  tenantPortionCents?: number | null;
  /** Set while the property is marked sold (`propertySaleOf`). */
  propertySale?: PropertySale | null;
}

export interface PropertySale {
  /**
   * YYYY-MM-DD, or null when no sold date is recorded. Without one nothing new
   * is posted: a withheld month is posted as soon as the date is given, but one
   * posted in error stays on the tenant's ledger until somebody voids it.
   */
  soldOn: string | null;
}

/** What a property's own record says about a sale; null unless it is marked sold. */
export function propertySaleOf(
  property: { status: string | null; soldDate: Date | null } | null | undefined,
  timeZone: string | null | undefined,
): PropertySale | null {
  if (property?.status !== "sold") return null;
  return { soldOn: property.soldDate ? recordedDay(property.soldDate, timeZone) : null };
}

/** Is no rent posted for the month starting on this day (YYYY-MM-01), because the property was sold before it? */
export function withheldBySale(monthStart: string, sale: PropertySale | null | undefined): boolean {
  return !!sale && (sale.soldOn === null || monthStart > sale.soldOn);
}

export interface PlannedRentCharge {
  /** YYYY-MM-01 — the period key, and the ledger's uniqueness key. */
  chargedForMonth: string;
  /** YYYY-MM-DD the rent is due for that period. */
  dueDate: string;
  amountCents: number;
  hapPortionCents: number | null;
  tenantPortionCents: number | null;
}

export interface SkippedRentPeriod {
  chargedForMonth: string;
  reason: string;
  /** Machine-readable so the UI can group. */
  code: "partial_first_period" | "partial_final_period" | "already_on_ledger";
  /** Set on a part month: what the landlord is shown when charging it by hand. */
  part?: ChargeablePartMonth;
}

/** A part month with what bounds the amount the landlord types. Never an amount to charge. */
export interface ChargeablePartMonth extends PartMonth {
  /** The most it may be charged at: a full month's rent, less what a renewal's other lease charges. */
  maxCents: number;
  /** A housing authority pays part, so the split has to be given too. */
  isSection8: boolean;
}

export interface RentChargePlan {
  create: PlannedRentCharge[];
  skipped: SkippedRentPeriod[];
  /** Periods the planner considered, whatever their fate. */
  periodsConsidered: number;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Days in a (1-based) month. */
export function daysInMonth(year: number, month1: number): number {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

function parseYmd(iso: string): { y: number; m: number; d: number } | null {
  const t = String(iso).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return null;
  const y = Number(t.slice(0, 4));
  const m = Number(t.slice(5, 7));
  const d = Number(t.slice(8, 10));
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  return { y, m, d };
}

/** monthKey for a date: YYYY-MM-01. */
function monthKeyOf(iso: string): string | null {
  const p = parseYmd(iso);
  return p ? `${p.y}-${pad2(p.m)}-01` : null;
}

/** Months between two month keys, inclusive of both ends. */
function monthSpan(fromKey: string, toKey: string): string[] {
  const from = parseYmd(fromKey);
  const to = parseYmd(toKey);
  if (!from || !to) return [];
  const out: string[] = [];
  let y = from.y;
  let m = from.m;
  // Guard against a runaway loop on absurd inputs (cap at 25 years).
  for (let i = 0; i < 300; i++) {
    const key = `${y}-${pad2(m)}-01`;
    out.push(key);
    if (y === to.y && m === to.m) return out;
    if (y > to.y || (y === to.y && m > to.m)) return out.slice(0, -1);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return out;
}

/** Due date for a period: the lease's due day, clamped to the month's length. */
function dueDateForPeriod(monthKey: string, rentDueDayOfMonth: number): string {
  const p = parseYmd(monthKey);
  if (!p) return monthKey;
  const clamped = Math.min(Math.max(1, Math.trunc(rentDueDayOfMonth)), daysInMonth(p.y, p.m));
  return `${p.y}-${pad2(p.m)}-${pad2(clamped)}`;
}

/**
 * The earliest whole month on a lease's ledger, or null for none. A part first
 * month is charged by hand, sometimes long after the fact, so it does not say
 * where the record begins: counting it would post every month since the lease
 * started on a tenant who was entered with their real start date.
 */
function firstMonthOnLedger(existingMonths: readonly string[], leaseStart: string): string | null {
  return existingMonths.map(monthKeyOf).filter((k): k is string => k !== null && k >= leaseStart.slice(0, 10)).sort()[0] ?? null;
}

interface PartMonth {
  /** YYYY-MM-01. */
  chargedForMonth: string;
  code: "partial_first_period" | "partial_final_period";
  /** The day in that month the lease starts or ends. */
  leaseDay: string;
  /** The lease's due day, moved into the days the lease covers. */
  dueDate: string;
}

/**
 * The months a lease covers only part of: the one it starts in after the 1st,
 * and the one it ends in before the last day. One entry when both are the same
 * month. The one rule for what the schedule skips and what may be charged by hand.
 */
export function partMonthsOf(lease: Pick<LeaseScheduleInput, "startDate" | "endDate" | "rentDueDayOfMonth">): PartMonth[] {
  const start = parseYmd(lease.startDate);
  const end = lease.endDate ? parseYmd(lease.endDate) : null;
  const startKey = monthKeyOf(lease.startDate);
  const endKey = lease.endDate ? monthKeyOf(lease.endDate) : null;
  const firstDay = lease.startDate.slice(0, 10);
  const lastDay = lease.endDate?.slice(0, 10) ?? null;
  // It ended before it started, so it covers no month at all.
  if (lastDay !== null && lastDay < firstDay) return [];
  const dueIn = (key: string) => {
    const due = dueDateForPeriod(key, lease.rentDueDayOfMonth);
    const notBefore = due < firstDay ? firstDay : due;
    return lastDay !== null && notBefore > lastDay ? lastDay : notBefore;
  };
  const parts: PartMonth[] = [];
  if (start && startKey && start.d !== 1) {
    parts.push({ chargedForMonth: startKey, code: "partial_first_period", leaseDay: firstDay, dueDate: dueIn(startKey) });
  }
  if (end && endKey && lastDay && end.d !== daysInMonth(end.y, end.m) && endKey !== parts[0]?.chargedForMonth) {
    parts.push({ chargedForMonth: endKey, code: "partial_final_period", leaseDay: lastDay, dueDate: dueIn(endKey) });
  }
  return parts;
}

/** How every charge entered for a part month is marked on the ledger (`rent_charges.notes`). */
export const PART_MONTH_NOTE = "Part month:";

/** Where and how the landlord charges a part month. One wording for every place that says it. */
export const POST_PART_MONTH_HOW =
  "To charge the amount the landlord and tenant agreed, open the lease's ledger on the Rent roll and use Post part month.";

/**
 * Plan the charges a lease owes through `throughDate`, minus the periods
 * already on the ledger, and never before the first month already on it.
 *
 * @param existingMonths month keys (YYYY-MM-01) already present in
 *        `rent_charges` for this lease. Pass every one of them — a partial set
 *        is what would let a duplicate through, and the earliest one bounds
 *        the plan.
 */
export function planRentCharges(args: {
  lease: LeaseScheduleInput;
  existingMonths: readonly string[];
  /** YYYY-MM-DD — generate periods whose month starts on or before this. */
  throughDate: string;
  /**
   * YYYY-MM-01: a lease with nothing on its ledger is planned from here, not
   * from an earlier start. Set by unattended callers (see `trackedFromMonths`).
   */
  notBeforeMonth?: string | null;
  /**
   * YYYY-MM-01: the operator chose the first month to post, so it replaces the
   * ledger's first month and `notBeforeMonth`. Never before the lease's start.
   */
  fromMonth?: string | null;
}): RentChargePlan {
  const { lease } = args;
  const startKey = monthKeyOf(lease.startDate);
  const throughKey = monthKeyOf(args.throughDate);
  if (!startKey || !throughKey) {
    return { create: [], skipped: [], periodsConsidered: 0 };
  }

  const endKeyFromLease = lease.endDate ? monthKeyOf(lease.endDate) : null;
  // Never generate past the lease's own end, and never past the horizon.
  const lastKey =
    endKeyFromLease && endKeyFromLease < throughKey ? endKeyFromLease : throughKey;
  // Or it ended before it started, in the same month: no rent was ever due on it.
  const neverStarted = !!lease.endDate && lease.endDate.slice(0, 10) < lease.startDate.slice(0, 10);
  if (lastKey < startKey || neverStarted) {
    return { create: [], skipped: [], periodsConsidered: 0 };
  }

  const existing = new Set(args.existingMonths.map((m) => String(m).slice(0, 10)));
  const parts = new Map(partMonthsOf(lease).map((p) => [p.chargedForMonth, p]));
  // No steps ⇒ effectiveBaseRentForMonth returns monthlyRentCents unchanged
  // (the residential invariant); steps ⇒ the escalated base for that month.
  const fullRent = (key: string) => effectiveBaseRentForMonth(lease.monthlyRentCents, lease.scheduleSteps ?? [], key);

  // NEVER BACK-FILL BEFORE THE LEDGER'S FIRST MONTH. A rent-roll import keeps
  // the SELLER's lease start and seeds the import month's charge, so planning
  // from the lease start put every month before the acquisition on the buyer's
  // ledger as rent owed to them — money nobody owed this operator. The first
  // month already on a lease's ledger is where RangeMeridian's record of the tenancy
  // begins; months before it are not planned. A lease with nothing on its
  // ledger still plans from its own start, unless the caller says otherwise.
  const floorKey = args.fromMonth ?? firstMonthOnLedger(args.existingMonths, lease.startDate) ?? args.notBeforeMonth ?? null;
  const firstKey = floorKey && floorKey > startKey ? floorKey : startKey;
  if (lastKey < firstKey) {
    return { create: [], skipped: [], periodsConsidered: 0 };
  }

  const create: PlannedRentCharge[] = [];
  const skipped: SkippedRentPeriod[] = [];
  const periods = monthSpan(firstKey, lastKey).filter((key) => !withheldBySale(key, lease.propertySale));

  for (const key of periods) {
    if (existing.has(key)) {
      skipped.push({ chargedForMonth: key, code: "already_on_ledger", reason: "Already on the ledger." });
      continue;
    }

    // The tenancy covers only part of this month.
    const part = parts.get(key);
    if (part) {
      skipped.push({
        chargedForMonth: key,
        code: part.code,
        reason:
          `The lease ${part.code === "partial_first_period" ? "starts" : "ends"} ${part.leaseDay}, so ${key.slice(0, 7)} is a part month. ` +
          `RangeMeridian doesn't work out rent for part of a month. ${POST_PART_MONTH_HOW}`,
        part: {
          ...part,
          maxCents: fullRent(key),
          isSection8: lease.isSection8 === true,
        },
      });
      continue;
    }

    create.push({
      chargedForMonth: key,
      dueDate: dueDateForPeriod(key, lease.rentDueDayOfMonth),
      amountCents: fullRent(key),
      hapPortionCents: lease.isSection8 ? lease.hapPortionCents ?? null : null,
      tenantPortionCents: lease.isSection8 ? lease.tenantPortionCents ?? null : null,
    });
  }

  return { create, skipped, periodsConsidered: periods.length };
}

/**
 * The note every rent-roll import writes on its leases. It is also how the
 * months before an import are kept off the operator's Rent due list: they were
 * the seller's, so nobody owes them here.
 */
export const IMPORTED_LEASE_NOTE = "Imported from seller's rent roll at acquisition.";

/**
 * Months the lease ran before the first one on its ledger. Nothing posts them
 * by itself; Rent due offers them for the operator to post. Empty when the
 * ledger is empty (the ordinary plan covers it) and for an imported lease.
 */
export function monthsBeforeLedger(args: {
  lease: LeaseScheduleInput;
  existingMonths: readonly string[];
  notes: string | null;
  throughDate: string;
}): PlannedRentCharge[] {
  const first = firstMonthOnLedger(args.existingMonths, args.lease.startDate);
  if (!first || args.notes?.startsWith(IMPORTED_LEASE_NOTE)) return [];
  return planRentCharges({
    lease: args.lease,
    existingMonths: args.existingMonths,
    throughDate: args.throughDate,
    fromMonth: monthKeyOf(args.lease.startDate),
  }).create.filter((c) => c.chargedForMonth < first);
}

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/** "2026-12-01" → "December 2026". */
export function monthName(key: string): string {
  const p = parseYmd(key);
  return p ? `${MONTH_NAMES[p.m - 1]} ${p.y}` : key;
}

/**
 * One plain sentence for a lease that started before RangeMeridian was tracking it:
 * which months will be posted for the operator and which will not. Null when
 * the lease has no such months. `trackedFromMonth` is the server's answer
 * (`trackedFromMonths`), the same one the daily job posts from.
 */
export function earlierStartNotice(args: {
  lease: LeaseScheduleInput;
  existingMonths: readonly string[];
  trackedFromMonth: string;
  /** False while the lease is a draft: nothing posts until it is activated. */
  running: boolean;
}): string | null {
  const { lease } = args;
  const startKey = monthKeyOf(lease.startDate);
  const from = firstMonthOnLedger(args.existingMonths, lease.startDate) ?? args.trackedFromMonth;
  if (!startKey || startKey >= from) return null;
  // Sold before then: nothing is posted from there on, and the lease page says why.
  if (withheldBySale(from, lease.propertySale)) return null;

  // The whole months before `from`. A part-month is charged by hand, on its own.
  const before = planRentCharges({ lease, existingMonths: [], throughDate: from })
    .create.map((c) => c.chargedForMonth)
    .filter((m) => m < from);
  // Only the part month came before, and it is already charged.
  if (before.length === 0 && args.existingMonths.some((m) => monthKeyOf(m) === startKey)) return null;
  const last = before[before.length - 1];
  const span = before.length === 1
    ? `the month before that (${monthName(last)})`
    : `the ${before.length} months before that (${monthName(before[0])} to ${monthName(last)})`;
  const byHand = "post those yourself under Rent due on the Rent roll if the tenant still owes any";

  if (lease.endDate && String(lease.endDate) < from) {
    return "This lease's end date is before RangeMeridian started tracking it, so no rent is posted on it for you" +
      (before.length > 0 ? `; ${byHand}.` : ".");
  }
  return `${args.running ? "RangeMeridian posts" : "Once you activate it, RangeMeridian posts"} rent on this lease from ${monthName(from)}` +
    (before.length > 0 ? `, and does not post ${span}; ${byHand}.` : ", and does not post the part-month before that; to charge what you agreed for it, use Post part month in this lease's ledger on the Rent roll.");
}
