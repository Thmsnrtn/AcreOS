/**
 * What a note's schedule asks for in the next `days` days, in cents: every
 * monthly payment due from `today` to that day, both included. The one figure
 * Today quotes for both books.
 *
 * Until 2026-12-30 Today added one payment per note whatever the window, so 90
 * days of a monthly note read the same as 30.
 *
 * - A payment already missed is late, not coming due: it is not counted, but it
 *   is still owed first, so it uses up the balance before the ones that are.
 * - Nothing is due after maturity, or once the balance is paid off
 *   (`centsFor` stops at what is left).
 * - No due date on file: nothing is claimed.
 */
import { parseCalendarDate } from "@shared/dates/calendar";
import { installmentsDueBy } from "./installmentAdvance";

const DAY_MS = 24 * 60 * 60 * 1000;

export function paymentsDueWithinCents(input: {
  nextPaymentDate: string | Date | null | undefined;
  maturityDate: string | Date | null | undefined;
  /** The lender's calendar day (`lenderCalendarDay`). */
  today: Date;
  days: number;
  /** What the note's next `count` payments ask for, from the oldest unpaid one. */
  centsFor: (count: number) => number;
}): number {
  const { today, days, centsFor } = input;
  const next = parseCalendarDate(input.nextPaymentDate);
  if (!next) return 0;
  const windowEnds = new Date(today.getTime() + days * DAY_MS);
  const maturity = parseCalendarDate(input.maturityDate);
  const lastDay = maturity && maturity.getTime() < windowEnds.getTime() ? maturity : windowEnds;

  const missed = installmentsDueBy(next, new Date(today.getTime() - DAY_MS));
  const through = installmentsDueBy(next, lastDay);
  return through > missed ? centsFor(through) - centsFor(missed) : 0;
}
