/**
 * The installments a note still has to pay, in order, from today's balance.
 *
 * The one pay-down behind Finance > Portfolio (12-month income, payments and
 * interest remaining) and Finance > Forecast, so the two tabs cannot disagree
 * about the same note. Whole cents; each installment is split by
 * `splitPaymentCents`, the split a posted payment gets.
 *
 *  - A day that has passed brings in nothing. A late note's installments pick
 *    up at its next monthly due day, on the balance it still owes.
 *  - Installments stop when the balance is paid or the maturity month is over.
 *    What is owed after that is `atMaturity`: a lump the borrower owes, never
 *    counted as monthly income.
 *  - A payment smaller than the interest pays interest only: the ledger does
 *    not add the shortfall to the balance.
 */
import { parseCalendarDate } from "@shared/dates/calendar";
import { centsFromDecimal } from "@shared/finance/cents";
import type { Note } from "@shared/schema";
import { splitPaymentCents } from "../notePaymentMath";

/** Longer than any real note; it only bounds one that would never be paid off. */
export const LONGEST_NOTE_MONTHS = 1200;

export type InstallmentNote = Pick<Note, "currentBalance" | "interestRate" | "monthlyPayment" | "nextPaymentDate" | "maturityDate">;

export interface UpcomingInstallments {
  installments: Array<{ /** `YYYY-MM` */ month: string; principalCents: number; interestCents: number }>;
  /** Owed when the note matures, on top of the installments. The month can be in the past. */
  atMaturity: { month: string; cents: number } | null;
  /** Owed after the last installment listed. */
  balanceCents: number;
}

const monthIndex = (day: Date) => day.getUTCFullYear() * 12 + day.getUTCMonth();
const monthOf = (index: number) => `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
const lastDayOf = (index: number) => new Date(Date.UTC(Math.floor(index / 12), (index % 12) + 1, 0)).getUTCDate();

/** The month of the first installment due today or later. No due date on file reads as today. */
function firstDueMonth(nextPaymentDate: Date | null, today: Date): number {
  const due = parseCalendarDate(nextPaymentDate) ?? today;
  if (due >= today) return monthIndex(due);
  const thisMonth = monthIndex(today);
  return Math.min(due.getUTCDate(), lastDayOf(thisMonth)) >= today.getUTCDate() ? thisMonth : thisMonth + 1;
}

/** `today` is the lender's calendar day at UTC midnight (`orgToday` / `zoneToday`). */
export function upcomingInstallments(note: InstallmentNote, today: Date, count: number): UpcomingInstallments {
  const paymentCents = Math.max(0, centsFromDecimal(note.monthlyPayment));
  // "9.875" percent is 987.5 basis points, as the borrower's installment reads it.
  const annualRateBps = Math.max(0, centsFromDecimal(Number(note.interestRate) * 100) / 100);
  const maturity = parseCalendarDate(note.maturityDate ?? null);
  const lastMonth = maturity ? monthIndex(maturity) : null;
  const first = firstDueMonth(note.nextPaymentDate ?? null, today);
  let balanceCents = Math.max(0, centsFromDecimal(note.currentBalance));

  const installments: UpcomingInstallments["installments"] = [];
  let month = first;
  for (; installments.length < count && balanceCents > 0 && paymentCents > 0; month++) {
    if (lastMonth !== null && month > lastMonth) break;
    const split = splitPaymentCents({ paymentAmountCents: paymentCents, currentBalanceCents: balanceCents, annualRateBps });
    balanceCents -= split.principalCents;
    let principalCents = split.principalCents;
    // The last installment takes up what rounding left: less than one payment is not a lump.
    if (month === lastMonth && balanceCents < paymentCents) {
      principalCents += balanceCents;
      balanceCents = 0;
    }
    installments.push({ month: monthOf(month), principalCents, interestCents: split.interestCents });
  }

  const matured = lastMonth !== null && balanceCents > 0 && (month > lastMonth || paymentCents === 0);
  return {
    installments,
    atMaturity: matured ? { month: monthOf(lastMonth), cents: balanceCents } : null,
    balanceCents,
  };
}
