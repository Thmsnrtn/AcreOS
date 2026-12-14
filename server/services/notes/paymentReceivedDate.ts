/**
 * The day a hand-recorded payment was RECEIVED (DEFECT-0265 (3)).
 *
 * A lender records a check on the 12th that arrived on the 3rd. The posting
 * rule measures the late fee, the payment row's date and the next due date
 * from the moment it is given, so recording it at entry time charged a
 * borrower who paid in time a fee for the days the check sat waiting to be
 * typed in. The finance page's "Record payment" may name the received day;
 * this decides what instant that day means, and refuses a day that cannot be
 * true.
 *
 *  - absent → `now` (the day it is recorded, as before);
 *  - today (UTC) → `now`, so a same-day entry is exactly what it was;
 *  - an earlier day → noon UTC of that day: the middle of the day, so no
 *    timezone the lender is in moves it to a neighbouring date when the
 *    late-fee rule counts whole days from the due date;
 *  - a day after today (UTC) → refused: money not yet received is not a
 *    payment;
 *  - a day before the note began → refused: no installment was owed.
 *
 * A late fee the daily job ALREADY assessed for the period is not reversed by
 * a backdated payment — that is the lender's waiver, a separate act.
 */
import { parseCalendarDate } from "@shared/dates/calendar";

export type ReceivedAt =
  | { ok: true; at: Date }
  | { ok: false; message: string };

function isoDayUtc(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export function receivedAtFor(receivedDate: string | undefined, now: Date, noteStartDate: Date | string | null): ReceivedAt {
  if (receivedDate === undefined) return { ok: true, at: now };
  // THE calendar rule (`2026-02-30` is not a day), not a local re-derivation.
  const day = /^\d{4}-\d{2}-\d{2}$/.test(receivedDate) ? parseCalendarDate(receivedDate) : null;
  if (!day) {
    return { ok: false, message: "receivedDate must be a real calendar date (YYYY-MM-DD)" };
  }
  const at = new Date(day.getTime() + 12 * 60 * 60 * 1000);
  const today = isoDayUtc(now);
  if (receivedDate > today) {
    return { ok: false, message: "The date received cannot be in the future. Record the payment on the day the money arrives." };
  }
  if (noteStartDate != null) {
    const start = typeof noteStartDate === "string" ? noteStartDate.slice(0, 10) : isoDayUtc(noteStartDate);
    if (receivedDate < start) {
      return { ok: false, message: `The date received is before this note began (${start}).` };
    }
  }
  if (receivedDate === today) return { ok: true, at: now };
  return { ok: true, at };
}
