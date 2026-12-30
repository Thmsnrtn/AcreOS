/**
 * Calendar dates (a day, no time of day) carried in a timestamp column.
 *
 * An `<input type="date">` yields "2026-11-01". `new Date("2026-11-01")` parses
 * that as UTC MIDNIGHT, and formatting it in the viewer's local time put it on
 * the previous day anywhere west of UTC — a campaign planned for Nov 1 showed
 * as "Oct 31". These helpers keep the picked day the same day everywhere:
 *
 *  - a picked day is stored at 12:00 UTC (same calendar day from UTC-11 to
 *    UTC+11 even if some reader formats it in local time);
 *  - it is always READ back by its UTC calendar parts, which also renders the
 *    rows already stored at UTC midnight on the day the customer picked.
 */
import { parseCalendarDate } from "@shared/dates/calendar";

const CALENDAR_DATE_FMT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

const CALENDAR_DATE_LONG_FMT = new Intl.DateTimeFormat("en-US", {
  month: "long",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

const DAY_MS = 24 * 60 * 60 * 1000;

function toValidDate(value: Date | string | null | undefined): Date | null {
  if (value == null || value === "") return null;
  const d = value instanceof Date ? value : new Date(value);
  return isNaN(d.getTime()) ? null : d;
}

/** "2026-11-01" (from a date input) → 2026-11-01T12:00:00Z; "" → undefined. */
export function calendarDateFromInput(value: string): Date | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!m) return undefined;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  return isNaN(d.getTime()) ? undefined : d;
}

/** A stored calendar date → the "yyyy-MM-dd" a date input expects ("" if none). */
export function calendarDateToInput(value: Date | string | null | undefined): string {
  const d = toValidDate(value);
  if (!d) return "";
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${mo}-${day}`;
}

/** A stored calendar date in the house style: "Nov 1, 2026" ("—" if none). */
export function formatCalendarDate(value: Date | string | null | undefined): string {
  const d = toValidDate(value);
  return d ? CALENDAR_DATE_FMT.format(d) : "—";
}

/** A stored calendar date written out: "November 1, 2026" ("—" if none). */
export function formatCalendarDateLong(value: Date | string | null | undefined): string {
  const d = toValidDate(value);
  return d ? CALENDAR_DATE_LONG_FMT.format(d) : "—";
}

/** The month of a stored calendar date: "Nov 2026" ("—" if none). */
export function formatCalendarMonth(value: Date | string | null | undefined): string {
  const d = toValidDate(value);
  return d ? d.toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" }) : "—";
}

/** The day it is where the viewer is, in the form a calendar date is stored. */
export function viewerCalendarDay(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
}

/** The viewer's own calendar day at `now`, as the "yyyy-MM-dd" a date input expects. */
export function todayForInput(now: Date = new Date()): string {
  return calendarDateToInput(viewerCalendarDay(now));
}

/** The day `days` from the viewer's today (negative: before it), as a date input expects it. */
export function dayForInput(days: number, now: Date = new Date()): string {
  return todayForInput(new Date(now.getFullYear(), now.getMonth(), now.getDate() + days));
}

/**
 * Whole calendar days from the viewer's today to a stored calendar date:
 * 0 today, 1 tomorrow, -1 yesterday; null when the value is not a real day.
 * Never a difference of instants: a date column parses as UTC midnight, so
 * subtracting the clock from it read a day early every US evening.
 */
export function calendarDaysUntil(value: Date | string | null | undefined, now: Date = new Date()): number | null {
  const day = parseCalendarDate(value);
  if (!day) return null;
  return (day.getTime() - viewerCalendarDay(now).getTime()) / DAY_MS;
}
