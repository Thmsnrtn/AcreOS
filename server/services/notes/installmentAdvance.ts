/**
 * DEFECT-0185, founder clarification 2026-12-12: a lump-sum payment advances
 * `notes.next_payment_date` by the number of whole installments it funds, so
 * the installments it paid stop reading as unpaid.
 *
 * Before, every posting advanced the date ONE month whatever it paid. A
 * borrower three behind who caught up in one payment still read two
 * installments behind, and the late-fee rule assessed the next one it had
 * funded.
 *
 * `postServicedNotePayment` — the one posting rule behind the portal, the
 * payment link and the lender's "Record payment" — uses it. The autopay
 * settlement does not: a debit is one period's by construction and moves the
 * note exactly one installment.
 */
import { addMonths } from "../../utils/dateUtils";

const DAY_MS = 24 * 60 * 60 * 1000;
const utcDayStart = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

interface InstallmentAdvanceInput {
  /**
   * Money toward installments: the payment less any late fee it collected,
   * plus what earlier part payments put toward the note's current installment
   * (`openInstallmentCredit`), so halves add up to a whole.
   */
  appliedCents: number;
  /** The note's scheduled installment; null on legacy rows with none. */
  scheduledCents: number | null;
  /** The note's current installment before this payment. */
  nextPaymentDate: Date | null;
  /** When the money was received. */
  paidAt: Date;
}

interface InstallmentAdvance {
  /** Installments this payment moves the note past: 0 for a partial payment. */
  installments: number;
  /** The note's next installment after it, or null when it does not move. */
  nextPaymentDate: Date | null;
}

/**
 * Unpaid installments due on or before `day`, counted from the oldest one. The
 * borrower portal's catch-up amount and the posting that applies it both count
 * with this, so paying that amount moves the note past exactly those.
 */
export function installmentsDueBy(nextPaymentDate: Date | null, day: Date): number {
  if (!nextPaymentDate) return 0;
  const dayEnds = utcDayStart(day).getTime() + DAY_MS;
  let due = 0;
  for (let d = new Date(nextPaymentDate); d.getTime() < dayEnds; d = addMonths(d, 1)) due++;
  return due;
}

/**
 * How many installments a payment moves the note past, and where that leaves
 * its next one.
 *
 * - A payment short of one installment moves nothing (as before).
 * - Otherwise: the whole installments it funds, but no further than the
 *   installments already DUE by the day it was received, and never fewer
 *   than one. So a catch-up of three missed installments moves three. A
 *   payment made AHEAD of schedule moves one, exactly as before: whether a
 *   prepayment excuses future installments is a term of the note, not
 *   something this rule decides. The money is applied the same either way;
 *   only the date is at stake.
 *
 * The date steps one month at a time (`addMonths` clamps to month end), the
 * same way the late-fee walk steps (the same `addMonths`), so both name an
 * installment by the same date.
 */
export function installmentAdvance(input: InstallmentAdvanceInput): InstallmentAdvance {
  const { appliedCents, scheduledCents, nextPaymentDate, paidAt } = input;
  if (scheduledCents !== null && appliedCents < scheduledCents) {
    return { installments: 0, nextPaymentDate: null };
  }
  const funded = scheduledCents === null || scheduledCents <= 0 ? 1 : Math.floor(appliedCents / scheduledCents);

  const installments = Math.max(1, Math.min(funded, installmentsDueBy(nextPaymentDate, paidAt)));

  let next = new Date(nextPaymentDate ?? paidAt);
  for (let i = 0; i < installments; i++) next = addMonths(next, 1);
  return { installments, nextPaymentDate: next };
}

/**
 * The advance above, read backwards for a payment being taken back: how many
 * installments the note moved past from `before` to `after`, and the due date
 * to go back to. Null when `after` is not a whole number of monthly steps from
 * `before`: somebody set the date by hand since, and the step is not ours to undo.
 */
export function installmentsPaidBetween(input: {
  before: Date | null;
  after: Date | null;
  /** When the payment was received: the date a note with no due date moves from. */
  paidAt: Date;
}): InstallmentAdvance | null {
  const { before, after, paidAt } = input;
  if (before === null) {
    if (after === null) return { installments: 0, nextPaymentDate: null };
    return after.getTime() === addMonths(paidAt, 1).getTime() ? { installments: 1, nextPaymentDate: null } : null;
  }
  if (after === null) return null;
  let installments = 0;
  let step = before;
  while (step.getTime() < after.getTime()) {
    step = addMonths(step, 1);
    installments++;
  }
  return step.getTime() === after.getTime() ? { installments, nextPaymentDate: before } : null;
}

/** Put the last `count` paid schedule rows back to pending. */
export function unmarkInstallmentsPaid<T extends { status: string }>(schedule: T[], count: number): T[] {
  const back = new Set(schedule.flatMap((s, i) => (s.status === "paid" ? [i] : [])).slice(-count));
  return schedule.map((s, i) => (back.has(i) ? { ...s, status: "pending" } : s));
}

/** Mark the first `count` pending schedule rows paid. */
export function markInstallmentsPaid<T extends { status: string }>(schedule: T[], count: number): T[] {
  let left = count;
  return schedule.map((s) => {
    if (left > 0 && s.status === "pending") {
      left--;
      return { ...s, status: "paid" };
    }
    return s;
  });
}
