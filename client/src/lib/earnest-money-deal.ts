import { addDaysIso, daysUntilDay, isCalendarDate } from "@shared/dates/calendar";

/**
 * The deal page's Earnest money link (AssignmentPanel) opens the tracker as
 * `/earnest-money?dealId=N`. One builder and one parser, so the link and the
 * page cannot disagree about the parameter.
 */
export function earnestMoneyHrefForDeal(dealId: number): string {
  return `/earnest-money?dealId=${dealId}`;
}

/** `?dealId=N`: a positive integer, or null for anything else. */
export function dealIdFromSearch(search: string): number | null {
  const raw = new URLSearchParams(search).get("dealId");
  if (!raw || !/^[1-9][0-9]*$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/** What a deal's assignment record says about the purchase contract. */
export interface DealContract {
  status: string;
  originalContractDate: string | null;
}

/** The purchase contract's date on this deal, or null when none, or more than one, is recorded. */
export function contractDateOf(contracts: DealContract[] | undefined): string | null {
  const days = new Set(
    (contracts ?? []).flatMap((c) => (c.status !== "cancelled" && isCalendarDate(c.originalContractDate) ? [c.originalContractDate!] : [])),
  );
  return days.size === 1 ? [...days][0] : null;
}

/** The contract date plus the inspection days typed, or null when either is not known. */
export function lastRefundableDay(contractDate: string | null, days: string): string | null {
  const typed = days.trim();
  return contractDate !== null && /^\d{1,3}$/.test(typed) && Number(typed) <= 365 ? addDaysIso(contractDate, Number(typed)) : null;
}

/** Until this day the page worked the refundable-until date out from the deposit day; since then the person enters it. */
const DATE_ENTERED_SINCE = Date.parse("2027-01-02T00:00:00Z");

/**
 * Whether this deposit's refundable-until date is the old count: recorded
 * before the date was asked for, and still the deposit day plus the days. One
 * that was changed, or recorded since, is not called that.
 */
export function countedFromDeposit(hold: {
  depositedAt: string;
  inspectionPeriodDays: number;
  refundableUntilAt: string;
  createdAt?: string;
}): boolean {
  return (
    !!hold.createdAt &&
    Date.parse(hold.createdAt) < DATE_ENTERED_SINCE &&
    daysUntilDay(hold.refundableUntilAt, hold.depositedAt) === hold.inspectionPeriodDays
  );
}
