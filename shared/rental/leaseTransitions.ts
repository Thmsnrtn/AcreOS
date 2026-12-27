/**
 * Ending and renewing a lease — the two ways an active tenancy stops running
 * on its current terms. Companion to leaseActivation.ts, which is the way in.
 *
 * Until these existed as customer actions, an active lease could never leave
 * `active`: the daily rent cycle charged a moved-out tenant every month, the
 * unit stayed occupied, and the deposit clock (which runs only for an
 * ended/terminated lease) never started.
 *
 * ENDING. The end date is a fact about the past or today: the day the tenant
 * moved out. A future date is refused, because the status, the vacant unit and
 * the deposit deadline would all start before the tenancy was over. Refusing it
 * costs nothing: rent is only ever posted for months that have begun.
 *
 * RENEWING. The new term is a new lease row. The old one becomes `renewed` with
 * an end date on the day before the new term starts, and keeps charging until
 * then (see `generatableLease` in the rent-charge generator).
 *
 * Pure — no DB, no clock, no I/O. "today" is passed in.
 */

export const LEASE_END_OUTCOMES = ["ended", "terminated"] as const;
export type LeaseEndOutcome = (typeof LEASE_END_OUTCOMES)[number];

/** Statuses a lease may be ended FROM: the ones whose rent is on the ledger. */
export const ENDABLE_LEASE_STATUSES = ["active", "pending_signature"] as const;

/** A real calendar date written YYYY-MM-DD ("2026-02-30" is not one). */
export function isIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/** `iso` moved by whole days, in calendar terms. */
function shiftIsoDate(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** The month key (YYYY-MM-01) a date falls in. */
export function monthKey(iso: string): string {
  return `${iso.slice(0, 7)}-01`;
}

/** The first day of the month after `iso`. */
function firstOfNextMonth(iso: string): string {
  return monthKey(shiftIsoDate(monthKey(iso), 31));
}

/** True when `iso` is the last day of its month. */
export function isLastDayOfMonth(iso: string): boolean {
  return shiftIsoDate(iso, 1).slice(8) === "01";
}

type LeaseEndRefusalCode =
  | "LEASE_NOT_ENDABLE_FROM_STATUS"
  | "LEASE_END_IN_FUTURE"
  | "LEASE_END_BEFORE_START";

type LeaseEndDecision =
  | { ok: true }
  | { ok: false; code: LeaseEndRefusalCode; reason: string };

export function evaluateLeaseEnd(args: {
  status: string;
  /** YYYY-MM-DD */
  startDate: string;
  /** The lease this one renewed, when it renewed one: the tenancy began there. */
  renewedFromStartDate: string | null;
  endDate: string;
  today: string;
}): LeaseEndDecision {
  const { status, startDate, renewedFromStartDate, endDate, today } = args;
  if (!(ENDABLE_LEASE_STATUSES as readonly string[]).includes(status)) {
    return {
      ok: false,
      code: "LEASE_NOT_ENDABLE_FROM_STATUS",
      reason:
        status === "renewed"
          ? "This lease was renewed, so the newer lease is the one that is running. End that one instead."
          : status === "draft"
            ? "This lease is still a draft. It charges no rent and runs no clocks, so there is nothing to end."
            : "This lease has already ended.",
    };
  }
  if (endDate > today) {
    return {
      ok: false,
      code: "LEASE_END_IN_FUTURE",
      reason:
        `${endDate} has not come yet. End the lease on or after the day the tenant moves out: ending it now would ` +
        "show the unit as vacant and start the deposit deadline while they still live there. " +
        "No rent is charged for a month before that month begins.",
    };
  }
  // A lease that never started (or a renewal the tenant did not stay for) is
  // ended before its own start date. Otherwise an earlier date is a typo.
  const neverStarted = startDate > today;
  const earliest = renewedFromStartDate ?? (neverStarted ? null : startDate);
  if (earliest !== null && endDate < earliest) {
    return {
      ok: false,
      code: "LEASE_END_BEFORE_START",
      reason: `The tenancy started ${earliest}, so it can't have ended ${endDate}. Check the date.`,
    };
  }
  return { ok: true };
}

type LeaseRenewalRefusalCode =
  | "LEASE_NOT_RENEWABLE_FROM_STATUS"
  | "RENEWAL_START_NOT_AFTER_CURRENT_START"
  | "RENEWAL_END_NOT_AFTER_START";

type LeaseRenewalDecision =
  | {
      ok: true;
      /** First day of the new term. */
      newStart: string;
      /** Last day the current lease bills. */
      currentEndDate: string;
      /**
       * The first month the new lease will charge for. A term that starts after
       * the 1st has a partial first month, which is never posted (AcreOS holds
       * no proration term).
       */
      firstChargedMonth: string;
    }
  | { ok: false; code: LeaseRenewalRefusalCode; reason: string };

/** Where a renewal starts when nobody says: the day after the current end, or next month. */
export function defaultRenewalStart(currentEndDate: string | null, today: string): string {
  return currentEndDate ? shiftIsoDate(currentEndDate, 1) : firstOfNextMonth(today);
}

export function evaluateLeaseRenewal(args: {
  status: string;
  startDate: string;
  endDate: string | null;
  newStartDate: string | null;
  /** null: month to month, with no end date. */
  newEndDate: string | null;
  today: string;
}): LeaseRenewalDecision {
  if (args.status !== "active") {
    return {
      ok: false,
      code: "LEASE_NOT_RENEWABLE_FROM_STATUS",
      reason:
        args.status === "renewed"
          ? "This lease has already been renewed. The newer lease is on your Leases page."
          : "Only an active lease can be renewed.",
    };
  }
  const newStart = args.newStartDate ?? defaultRenewalStart(args.endDate, args.today);
  if (newStart <= args.startDate) {
    return {
      ok: false,
      code: "RENEWAL_START_NOT_AFTER_CURRENT_START",
      reason: `The current lease starts ${args.startDate}, so the new term has to start after that.`,
    };
  }
  if (args.newEndDate !== null && args.newEndDate <= newStart) {
    return {
      ok: false,
      code: "RENEWAL_END_NOT_AFTER_START",
      reason: `The new term starts ${newStart}, so it has to end after that.`,
    };
  }
  const dayBefore = shiftIsoDate(newStart, -1);
  return {
    ok: true,
    newStart,
    // Never moved later: a gap between the terms is not ours to bill.
    currentEndDate: args.endDate && args.endDate < dayBefore ? args.endDate : dayBefore,
    firstChargedMonth: newStart.endsWith("-01") ? newStart : firstOfNextMonth(newStart),
  };
}
