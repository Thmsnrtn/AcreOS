// ============================================================================
// A lease whose end date has passed while it is still marked active.
// ----------------------------------------------------------------------------
// planRentCharges stops at a lease's end date, on purpose: past it there is no
// agreement to charge under. But the lease stayed active, the unit still read
// as occupied, and nothing said that rent had stopped. A tenant who stayed two
// months past October owed nothing on any screen.
//
// Nothing here posts rent. It says what happened and what the choices are; the
// decision (renew, or end) is the operator's. Pure and browser-safe.
// ============================================================================
import { monthKey } from "./leaseTransitions";
import { PRODUCT_NAME } from "../brand";

export interface LeasePastEnd {
  /** YYYY-MM-DD, the last day on the lease. Already past. */
  endDate: string;
  /** YYYY-MM-01, the last month with rent on this lease's ledger; null for none. */
  rentPostedThrough: string | null;
}

/** What happened: the lease ended on a date, and what that did to rent. */
export function pastEndFact({ endDate, rentPostedThrough }: LeasePastEnd): string {
  const rent = rentPostedThrough !== null && rentPostedThrough > monthKey(endDate)
    ? `Rent is on its ledger through ${rentPostedThrough.slice(0, 7)}; ${PRODUCT_NAME} posts no more by itself.`
    : "No rent has been posted for any month after that.";
  return `This lease ended ${endDate} and is still marked active. ${rent}`;
}

export const PAST_END_CHOICES =
  "If the tenant stayed, renew it (month to month is fine). If they moved out, end it.";
