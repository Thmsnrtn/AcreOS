/**
 * One tenant, one CAM statement, when the lease was renewed part-way through.
 *
 * A renewal is a new lease row that points at the old one, so a tenant who never
 * moved has two leases in the year they renewed. This finds the leases that are
 * one tenancy, and says whether they can be settled as one: the days must be
 * unbroken, and every term the calculation reads must be the same. If not, the
 * refusal names the days or the term, because splitting a period between two
 * sets of terms is the lease's decision, not ours.
 *
 * Pure: no DB, no clock.
 */
import { addDaysIso } from "../dates/calendar";
import { formatCents } from "../finance/cents";
import { camTermLabel, type CamPoolInput } from "./camReconciliation";
import { listed } from "./salesPeriods";

/** The columns of a lease read here. Dates are YYYY-MM-DD. */
export interface CamTenancyLease {
  id: string;
  parentLeaseId: string | null;
  status: string;
  startDate: string;
  endDate: string | null;
  unitId: string | null;
  unitLabel: string | null;
  leaseType: "gross" | "nnn" | "modified_gross" | null;
  camProRataBps: number | null;
  rentableSqft: number | null;
  camBaseYearStopCents: number | null;
}

export interface CamTenancy<T> {
  /** Every lease of the tenancy, earliest first. Always holds the lease asked about. */
  leases: T[];
  /** Two leases claim to carry on from this one, so none of them was joined. */
  forkedAt: T | null;
}

/** Only a `renewed` lease was carried on, and only by one that took effect: the pointer alone is not proof. */
const carriesOn = (parent: CamTenancyLease, child: CamTenancyLease): boolean =>
  child.parentLeaseId === parent.id &&
  parent.status === "renewed" &&
  child.status !== "draft" &&
  (child.endDate === null || child.endDate >= child.startDate);

/** The leases that are one tenancy with `lease`, out of the same account's leases on the same property. */
export function camTenancy<T extends CamTenancyLease>(lease: T, onProperty: readonly T[]): CamTenancy<T> {
  const leases = [onProperty.find((l) => l.id === lease.id) ?? lease];
  const alreadyIn = (l: T) => leases.some((known) => known.id === l.id);
  for (;;) {
    const parent = onProperty.find((l) => carriesOn(l, leases[0]) && !alreadyIn(l));
    if (!parent) break;
    leases.unshift(parent);
  }
  for (let i = 0; i < leases.length; i++) {
    const next = onProperty.filter((l) => carriesOn(leases[i], l));
    if (next.length > 1) return { leases: [lease], forkedAt: leases[i] };
    if (next.length === 1 && !alreadyIn(next[0])) leases.push(next[0]);
  }
  return { leases, forkedAt: null };
}

export type CamLeaseForPeriod<T> =
  | { refusedReason: string }
  | {
      refusedReason: null;
      /** The lease the statement is kept under and whose terms it uses: the same one whichever lease was asked from. */
      lease: T;
      /** The unbroken term that lease's terms ran for. */
      termStart: string;
      termEnd: string | null;
      /** The leases behind it, earliest first. */
      terms: T[];
    };

const LEASE_TYPE_NAMES = { nnn: "NNN", modified_gross: "modified gross", gross: "gross" } as const;
const NOT_RECORDED = "not recorded";

/** Each term the calculation reads that differs between two leases: its name, then, now. */
function changedTerms(was: CamTenancyLease, now: CamTenancyLease): Array<[string, string, string]> {
  const changed: Array<[string, string, string]> = [];
  const compare = (name: string, a: string | null, b: string | null) => {
    if (a !== b) changed.push([name, a ?? NOT_RECORDED, b ?? NOT_RECORDED]);
  };
  const share = (l: CamTenancyLease) => (l.camProRataBps === null ? null : `${l.camProRataBps / 100}%`);
  const area = (l: CamTenancyLease) => (l.rentableSqft === null ? null : `${l.rentableSqft.toLocaleString("en-US")} sq ft`);
  const stop = (l: CamTenancyLease) => (l.camBaseYearStopCents === null ? null : formatCents(l.camBaseYearStopCents));
  const type = (l: CamTenancyLease) => (l.leaseType === null ? null : LEASE_TYPE_NAMES[l.leaseType]);
  compare("lease type", type(was), type(now));
  compare("fixed CAM share", share(was), share(now));
  // The area sets the share only while no fixed share does, and the stop counts only on a modified gross lease.
  if (was.camProRataBps === null && now.camProRataBps === null) compare("rentable area", area(was), area(now));
  if (was.leaseType === "modified_gross" && now.leaseType === "modified_gross") compare("base-year stop", stop(was), stop(now));
  // A lease from before units were kept has no unit to compare.
  if (was.unitId !== null && now.unitId !== null && was.unitId !== now.unitId) {
    changed.push(["unit", was.unitLabel ?? "the whole property", now.unitLabel ?? "the whole property"]);
  }
  return changed;
}

/** Which lease, over which unbroken term, a tenancy's share of a pool is worked out on. */
export function camLeaseForPeriod<T extends CamTenancyLease>(
  tenancy: CamTenancy<T>,
  pool: Pick<CamPoolInput, "periodStart" | "periodEnd">,
): CamLeaseForPeriod<T> {
  const { periodStart, periodEnd } = pool;
  const alone = (lease: T): CamLeaseForPeriod<T> =>
    ({ refusedReason: null, lease, termStart: lease.startDate, termEnd: lease.endDate, terms: [lease] });
  const covers = (l: T) => l.startDate <= periodStart && (l.endDate === null || l.endDate >= periodEnd);

  const wholePeriod = tenancy.leases.filter(covers).at(-1);
  if (wholePeriod) return alone(wholePeriod);
  if (tenancy.forkedAt) {
    return {
      refusedReason:
        `More than one lease is recorded as the renewal of the lease that ran ${camTermLabel(tenancy.forkedAt)}, so RangeMeridian ` +
        `can't tell which one this tenant carried on under, and no single lease covers the whole pool period ${periodStart} to ${periodEnd}.`,
    };
  }
  // One lease that doesn't cover the period is refused by the calculation itself, as it always was.
  if (tenancy.leases.length === 1) return alone(tenancy.leases[0]);

  const terms = tenancy.leases
    .filter((l) => l.startDate <= periodEnd && (l.endDate === null || l.endDate >= periodStart))
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
  const missing: string[] = [];
  let next = periodStart;
  for (const l of terms) {
    if (l.startDate > next) missing.push(`${next} to ${addDaysIso(l.startDate, -1)}`);
    const after = l.endDate === null ? addDaysIso(periodEnd, 1) : addDaysIso(l.endDate, 1);
    if (after > next) next = after;
  }
  if (next <= periodEnd) missing.push(`${next} to ${periodEnd}`);
  if (missing.length > 0) {
    return {
      refusedReason:
        `This tenant's leases don't cover the whole pool period ${periodStart} to ${periodEnd}: no lease covers ${listed(missing)}. ` +
        "A share for part of a period depends on the lease's proration clause, which RangeMeridian doesn't hold. " +
        "Use a pool whose period has no days missing.",
    };
  }

  const changes = terms.slice(1).flatMap((now, i) =>
    changedTerms(terms[i], now).map(([name, before, after]) => ({ on: now.startDate, name, before, after })));
  if (changes.length > 0) {
    const unrecorded = changes.some((c) => c.before === NOT_RECORDED || c.after === NOT_RECORDED);
    const hasStop = terms.some((l) => l.leaseType === "modified_gross" && l.camBaseYearStopCents !== null);
    return {
      refusedReason:
        `This lease was renewed during the pool period and its terms are not the same on each lease: ` +
        `${listed(changes.map((c) => `from ${c.on} the ${c.name} went from ${c.before} to ${c.after}`))}. ` +
        "RangeMeridian doesn't split one period between two sets of terms." +
        (unrecorded ? " If a term was the same all along, record it on both leases and settle again." : "") +
        // A base-year stop needs twelve months, so shorter pools would be refused too.
        (hasStop ? "" : " If it did change, use a separate pool for each lease's part of the period."),
    };
  }

  const last = terms[terms.length - 1];
  return {
    refusedReason: null,
    lease: last,
    termStart: terms[0].startDate,
    termEnd: terms.some((l) => l.endDate === null) ? null : terms.map((l) => l.endDate!).sort().at(-1)!,
    terms,
  };
}

/**
 * Why charges on the ledger can't be taken as all that was billed: some of the
 * leases behind the statement have CAM charges and some have none. Those months
 * may have been billed outside the ledger, and leaving them out would bill the
 * tenant again. Null when every lease has some, or none does.
 */
export function camBilledOnSomeLeasesOnly(
  terms: readonly CamTenancyLease[],
  charges: ReadonlyArray<{ leaseId: string; amountCents: number | string }>,
): string | null {
  if (charges.length === 0) return null;
  const without = terms.filter((l) => !charges.some((c) => c.leaseId === l.id));
  if (without.length === 0) return null;
  const total = formatCents(charges.reduce((sum, c) => sum + Math.round(Number(c.amountCents)), 0));
  return (
    `The ledger has ${total} of CAM charges for this period, and none on the lease that ran ${listed(without.map(camTermLabel))}. ` +
    `If ${total} is everything this tenant was billed for CAM in the period, enter it as the billed total and settle again.`
  );
}
