/**
 * The time a cell in an uploaded file says, or null when it doesn't say one.
 *
 * `new Date(text)` is not used: it fills in 2001 when the year is missing, finds
 * a date in "row 5" and turns 30 February into 2 March. A wrong date decides
 * whether a STOP is older than somebody's permission, so every part is read here
 * and anything left over refuses the cell.
 */
import { dayStartsAt } from "@shared/dates/periods";
import { hourIn } from "../../utils/quietHours";

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const FULL_MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
/** Hours from UTC. */
const ZONES: Record<string, number> = { z: 0, utc: 0, gmt: 0, est: -5, edt: -4, cst: -6, cdt: -5, mst: -7, mdt: -6, pst: -8, pdt: -7 };

const WEEKDAY = /^(?:mon|tues?|wed(?:nes)?|thu(?:rs?)?|fri|sat(?:ur)?|sun)(?:day)?\.?,? /i;

interface Day { year: number; month: number; day: number }

function monthNamed(name: string): number {
  const word = name.toLowerCase();
  const full = FULL_MONTHS.indexOf(word);
  return (full >= 0 ? full : word === "sept" ? 8 : MONTHS.indexOf(word)) + 1;
}

/** The day at the start of the text, and what follows it. The year is always written. */
function readDay(text: string): { on: Day; rest: string } | null {
  let m = /^(\d{4})([-/])(\d{1,2})\2(\d{1,2})(?!\d)/.exec(text);
  let on: Day | null = null;
  if (m) on = { year: Number(m[1]), month: Number(m[3]), day: Number(m[4]) };
  else if ((m = /^(\d{1,2})([-/])(\d{1,2})\2(\d{4}|\d{2})(?!\d)/.exec(text))) {
    const year = Number(m[4]);
    on = { year: m[4].length === 4 ? year : year + (year < 50 ? 2000 : 1900), month: Number(m[1]), day: Number(m[3]) };
  } else if ((m = /^([a-z]{3,9})\.? (\d{1,2})(?:st|nd|rd|th)?,? (\d{4})(?!\d)/i.exec(text))) {
    on = { year: Number(m[3]), month: monthNamed(m[1]), day: Number(m[2]) };
  } else if ((m = /^(\d{1,2})(?:st|nd|rd|th)?[ -]([a-z]{3,9})\.?,?[ -](\d{4})(?!\d)/i.exec(text))) {
    on = { year: Number(m[3]), month: monthNamed(m[2]), day: Number(m[1]) };
  }
  if (!m || !on || on.year < 1900) return null;
  const real = new Date(Date.UTC(on.year, on.month - 1, on.day));
  if (real.getUTCMonth() !== on.month - 1 || real.getUTCDate() !== on.day) return null;
  return { on, rest: text.slice(m[0].length) };
}

/** Milliseconds into the day, and the zone's own offset when one is written. */
function readClock(rest: string): { ms: number; offsetMs: number | null } | null {
  const m = /^(?:t|,? (?:at )?)(\d{1,2})(?::(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)? ?([ap]\.?m\.?)?(?: ?(z|utc|gmt|[ecmp][sd]t))?(?: ?([+-])(\d{1,2})(?::?(\d{2}))?)?$/i.exec(rest);
  if (!m) return null;
  const [, h, min, sec, fraction, half, zone, sign, offH, offMin] = m;
  if (!min && !half) return null;
  let hour = Number(h);
  if (half) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (half.toLowerCase().startsWith("p") ? 12 : 0);
  }
  if (hour > 23 || Number(min ?? 0) > 59 || Number(sec ?? 0) > 59) return null;
  const ms = ((hour * 60 + Number(min ?? 0)) * 60 + Number(sec ?? 0)) * 1000 + Number((fraction ?? "").padEnd(3, "0").slice(0, 3));
  if (!zone && !sign) return { ms, offsetMs: null };
  const named = zone ? ZONES[zone.toLowerCase()] : 0;
  // "EST-0500" says it twice; only UTC's own names take a number after them.
  if (sign && named !== 0) return null;
  const minutes = sign ? (Number(offH) * 60 + Number(offMin ?? 0)) * (sign === "-" ? -1 : 1) : named * 60;
  if (Math.abs(minutes) > 14 * 60 || Number(offMin ?? 0) > 59) return null;
  return { ms, offsetMs: minutes * 60_000 };
}

/**
 * What a note in brackets after the time says about its zone: "(UTC)" and
 * "(Eastern Daylight Time)" are zones, "(Fri)" says nothing about one, and
 * "(Pacific Time)" is a zone whose offset the note doesn't give.
 */
function readBracket(note: string): number | "nothing" | "unclear" {
  const words = note.toLowerCase().trim();
  const long = /^(eastern|central|mountain|pacific) (standard|daylight) time$/.exec(words);
  const hours = ZONES[long ? `${long[1][0]}${long[2][0]}t` : words === "coordinated universal time" ? "utc" : words];
  if (hours !== undefined) return hours * 3_600_000;
  return !words || WEEKDAY.test(`${words} `) ? "nothing" : "unclear";
}

/** A time written without a zone is the time on the customer's own clock. */
export function readWrittenTime(raw: string, timeZone: string): Date | null {
  // Phone backups write milliseconds or seconds since 1970. No other bare number is a date: 45000 is a spreadsheet's.
  if (/^\d{13}$/.test(raw)) return new Date(Number(raw));
  if (/^\d{10}$/.test(raw)) return new Date(Number(raw) * 1000);

  // "Fri Mar 14 2025 16:05:00 GMT-0400 (Eastern Daylight Time)": the weekday adds nothing, nor the zone's name after its offset.
  const whole = raw.slice(0, 100).replace(/\s+/g, " ").trim();
  const note = / ?\(([a-z +:0-9-]*)\)$/i.exec(whole);
  const text = (note ? whole.slice(0, note.index) : whole).replace(WEEKDAY, "");
  const found = readDay(text);
  if (!found) return null;
  const { on: { year, month, day }, rest } = found;
  const two = (n: number) => String(n).padStart(2, "0");
  const midnight = () => dayStartsAt(`${year}-${two(month)}-${two(day)}`, timeZone).getTime();
  if (!rest) return new Date(midnight());

  const time = readClock(rest);
  if (!time) return null;
  // With no zone before it, the one in brackets is the only word on whose clock
  // this was. Dropped, "16:05 (UTC)" was read hours off, so an unclear one refuses.
  const bracket = note && time.offsetMs === null ? readBracket(note[1]) : "nothing";
  if (bracket === "unclear") return null;
  const offsetMs = bracket === "nothing" ? time.offsetMs : bracket;
  if (offsetMs !== null) return new Date(Date.UTC(year, month - 1, day) + time.ms - offsetMs);
  const at = midnight() + time.ms;
  // The two days a year the clocks change.
  const off = ((Math.floor(time.ms / 3_600_000) - hourIn(timeZone, new Date(at)) + 36) % 24) - 12;
  return new Date(at + off * 3_600_000);
}
