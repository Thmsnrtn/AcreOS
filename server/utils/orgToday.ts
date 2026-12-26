import { eq } from "drizzle-orm";
import { organizations } from "@shared/schema";
import { calendarDayIn } from "@shared/dates/calendar";
import { db } from "../db";
import { clock } from "./clock";
import { logger } from "./logger";

/**
 * Today where the organization is, as the UTC midnight a picked date is stored
 * at. A due date is overdue when it is BEFORE this, and due today when it
 * equals it. An unreadable time zone reads as UTC, and says so in the log.
 */
export async function orgToday(orgId: number, now: Date = clock.now()): Promise<Date> {
  try {
    const [row] = await db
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
