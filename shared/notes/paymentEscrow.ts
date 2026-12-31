/**
 * The escrow inside a bought note's monthly payment.
 *
 * `acquired_notes.payment_amount_cents` is what the borrower pays each month.
 * `payment_escrow_cents` says how much of that is escrow: a stated amount, 0
 * for none, or null when nobody has said. Null is never worked out from other
 * figures. It leaves every reader doing what it did before the field existed,
 * which is to treat the whole payment as principal and interest.
 */
import { installmentsDueCents } from "./installmentDue";

export interface MonthlyPayment {
  paymentAmountCents: number;
  paymentEscrowCents: number | null;
}

/** The part of the monthly payment that is principal and interest. */
export function principalAndInterestCents(note: MonthlyPayment): number {
  return Math.max(0, note.paymentAmountCents - (note.paymentEscrowCents ?? 0));
}

/**
 * What the next `count` monthly payments ask for. The principal and interest
 * stop at what is left on the note, the rule `installmentsDueCents` holds for a
 * loan the org made; the escrow part is asked for with each payment.
 */
export function boughtPaymentsDueCents(
  note: MonthlyPayment & { currentBalanceCents: number; interestRateBps: number },
  count: number,
): number {
  if (note.currentBalanceCents <= 0) return 0;
  const terms = {
    monthlyPayment: principalAndInterestCents(note) / 100,
    currentBalance: note.currentBalanceCents / 100,
    interestRate: note.interestRateBps / 100,
  };
  return installmentsDueCents(terms, count) + Math.min(note.paymentEscrowCents ?? 0, note.paymentAmountCents) * count;
}

/**
 * Escrow in a bought note's recorded payments. Every `note_payments` row counts:
 * a bounced payment is backed out by its own negative row, so the two net to
 * nothing. This is what came in, not what is still held.
 */
export function escrowInPaymentsCents(payments: ReadonlyArray<{ escrowCents: number }>): number {
  return payments.reduce((sum, p) => sum + p.escrowCents, 0);
}

export const ESCROW_OVER_PAYMENT = "The escrow in the payment can't be more than the monthly payment.";

/** The escrow is part of the payment, so it can't be larger than it. */
export function escrowExceedsPayment(note: MonthlyPayment): boolean {
  return note.paymentEscrowCents !== null && note.paymentEscrowCents > note.paymentAmountCents;
}
