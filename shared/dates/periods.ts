/**
 * Where a customer's day, month and year begin and end.
 *
 * A payment is stored as an instant, and it belongs to the lender's own
 * calendar day (`dayInZone`, the rule Form 1098 Box 1 files by). Reports cut
 * their months and years at UTC midnight, which is seven in the evening in New
 * York: money received on the evening of December 31 was in the next year's
 * interest report and in this year's 1098.
 *
 * Pure and browser-safe, as `./calendar` is.
 */
import { calendarDayIn } from "./calendar";

type Zone = string | null | undefined;

/** How far the zone's wall clock is ahead of UTC at an instant, in ms. */
function zoneOffsetMs(at: number, timeZone: Zone): number {
  const fields = {
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
  } as const;
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = new Intl.DateTimeFormat("en-US", { ...fields, timeZone: timeZone || "UTC" }).formatToParts(at);
  } catch {
    return 0; // An unknown zone reads as UTC, as calendarDayIn does.
  }
  const f = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(f("year"), f("month") - 1, f("day"), f("hour"), f("minute"), f("second")) - at;
}

/** The instant a clock in `timeZone` shows `hour` o'clock on a `YYYY-MM-DD` day. */
export function hourOfDay(day: string, hour: number, timeZone: Zone): Date {
  const shown = Date.parse(`${day}T${String(hour).padStart(2, "0")}:00:00.000Z`);
  // Twice, because the offset at that hour in UTC can be the other side of a clock change.
  const near = shown - zoneOffsetMs(shown, timeZone);
  return new Date(shown - zoneOffsetMs(near, timeZone));
}

/**
 * The instant a `YYYY-MM-DD` day begins in `timeZone`. A period is
 * `>= dayStartsAt(first day)` and `< dayStartsAt(the day after its last)`.
 */
export function dayStartsAt(day: string, timeZone: Zone): Date {
  return hourOfDay(day, 0, timeZone);
}

/** The first and last instants of a calendar year where the lender is. */
export function yearIn(year: number, timeZone: Zone): { startsAt: Date; endsBefore: Date } {
  return { startsAt: dayStartsAt(`${year}-01-01`, timeZone), endsBefore: dayStartsAt(`${year + 1}-01-01`, timeZone) };
}

export interface MonthWindow {
  /** `YYYY-MM` */
  month: string;
  startsAt: Date;
  /** The next month's first instant: not part of this one. */
  endsBefore: Date;
}

/** The last `count` months up to the one it is now in `timeZone`, oldest first. */
export function monthsUpTo(now: Date, count: number, timeZone: Zone): MonthWindow[] {
  const today = calendarDayIn(now, timeZone);
  const first = (back: number) =>
    new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - back, 1)).toISOString().slice(0, 10);
  return Array.from({ length: count }, (_, i) => {
    const day = first(count - 1 - i);
    return { month: day.slice(0, 7), startsAt: dayStartsAt(day, timeZone), endsBefore: dayStartsAt(first(count - 2 - i), timeZone) };
  });
}

const dayFormats = new Map<string, Intl.DateTimeFormat>();

/**
 * The `YYYY-MM-DD` a moment is in `timeZone`. The formatter is kept, because a
 * report asks this of every payment in the book.
 */
export function dayIn(at: Date, timeZone: Zone): string {
  const zone = timeZone || "UTC";
  let format = dayFormats.get(zone);
  if (!format) {
    const fields = { year: "numeric", month: "2-digit", day: "2-digit" } as const;
    try {
      format = new Intl.DateTimeFormat("en-US", { ...fields, timeZone: zone });
    } catch {
      format = new Intl.DateTimeFormat("en-US", { ...fields, timeZone: "UTC" });
    }
    dayFormats.set(zone, format);
  }
  const [month, day, year] = format.format(at).split("/");
  return `${year}-${month}-${day}`;
}

/**
 * The calendar day a stored timestamp names. A date somebody picked is stored
 * at exactly UTC midnight and is that day everywhere; any other value is a
 * moment, and is the day it was where the organization is.
 */
export function recordedDay(value: Date | string, timeZone: Zone): string {
  const at = new Date(value);
  const iso = at.toISOString();
  return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : dayIn(at, timeZone);
}
