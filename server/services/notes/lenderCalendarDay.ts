import { clock } from "../../utils/clock";
import { dayInZone, resolveOrgTimeZone } from "../form1098Batch";

/**
 * Today where the lender is, as the UTC midnight a due date is stored at.
 *
 * A due date is a calendar day. Measured against the clock, a payment due
 * January 1 read as a day late from 6pm on January 1 in Chicago, because UTC
 * was already on the 2nd. "Past due" starts the lender's next day.
 */
export async function lenderCalendarDay(orgId: number): Promise<Date> {
  const now = clock.now();
  const day = dayInZone(now, await resolveOrgTimeZone(orgId)) ?? now.toISOString().slice(0, 10);
  return new Date(`${day}T00:00:00.000Z`);
}
