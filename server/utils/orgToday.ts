import { eq } from "drizzle-orm";
import { organizations } from "@shared/schema";
import { calendarDayIn } from "@shared/dates/calendar";
import { db } from "../db";
import { clock } from "./clock";
import { logger } from "./logger";

/** Whatever can read: the shared connection, or the caller's transaction. */
type Reader = Pick<typeof db, "select">;

/**
 * Today where the organization is, as the UTC midnight a picked date is stored
 * at. A due date is overdue when it is BEFORE this, and due today when it
 * equals it. An unreadable time zone reads as UTC, and says so in the log.
 */
export async function orgToday(orgId: number, now: Date = clock.now(), reader: Reader = db): Promise<Date> {
  try {
    const [row] = await reader
      .select({ timezone: organizations.timezone })
      .from(organizations)
      .where(eq(organizations.id, orgId))
      .limit(1);
    return calendarDayIn(now, row?.timezone);
  } catch (err) {
    logger.warn("[orgToday] could not read the organization's time zone; using UTC", {
      metadata: { orgId, error: err instanceof Error ? err.message : String(err) },
    });
    return calendarDayIn(now, null);
  }
}

/**
 * The same day written `YYYY-MM-DD`: what a `date` column holds, a letter is
 * dated and a payoff is quoted to. The server's own day is UTC's, which in the
 * US evening is already tomorrow. Pass the transaction as `reader` inside one.
 */
export async function orgTodayIso(orgId: number, now: Date = clock.now(), reader: Reader = db): Promise<string> {
  return (await orgToday(orgId, now, reader)).toISOString().slice(0, 10);
}

/** For a caller that already holds the organization's row (`req.organization`). */
export function zoneToday(timeZone: string | null | undefined, now: Date = clock.now()): Date {
  return calendarDayIn(now, timeZone);
}

/** `zoneToday`, written `YYYY-MM-DD`. */
export function zoneTodayIso(timeZone: string | null | undefined, now: Date = clock.now()): string {
  return zoneToday(timeZone, now).toISOString().slice(0, 10);
}
