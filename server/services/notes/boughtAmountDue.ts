/**
 * What the next monthly payments on a bought note still ask for, and how the
 * first of them splits.
 *
 * The full payments come from the same rule a loan the org made uses
 * (`installmentsDueCents`). Money the borrower already paid toward the month
 * comes off, as it does on the borrower portal:
 *  - `carried` was applied to the loan but didn't complete a month;
 *  - `heldCents` is held and not applied yet.
 */
import { installmentsDueCents, monthlyInterestCents } from "@shared/notes/installmentDue";
import { principalAndInterestCents, type MonthlyPayment } from "@shared/notes/paymentEscrow";
import type { CarriedInstallment } from "./acquiredNoteSchedule";

export interface BoughtAmountDue {
  /** principal + interest + escrow */
  totalCents: number;
  principalCents: number;
  interestCents: number;
  escrowCents: number;
}

export function boughtAmountDue(
  note: MonthlyPayment & { currentBalanceCents: number; interestRateBps: number },
  payments: number,
  paid: { carried: CarriedInstallment; heldCents: number },
): BoughtAmountDue {
  if (note.currentBalanceCents <= 0) return { totalCents: 0, principalCents: 0, interestCents: 0, escrowCents: 0 };
  const loanPayment = principalAndInterestCents(note);
  const escrowPayment = note.paymentAmountCents - loanPayment;
  // A note that doesn't say how much of its payment is escrow counts all of a
  // part payment toward the month (`creditInstallment`).
  const escrowPaid = note.paymentEscrowCents === null ? 0 : paid.carried.escrowCents;
  const loanPaid = paid.carried.cents - escrowPaid;
  const monthInterest = monthlyInterestCents(note.currentBalanceCents, note.interestRateBps);
  // Interest is paid before principal, the rule every other split here uses.
  const interestPaid = Math.min(loanPaid, monthInterest);

  const loanDue = installmentsDueCents(
    {
      monthlyPayment: loanPayment / 100,
      currentBalance: note.currentBalanceCents / 100,
      interestRate: note.interestRateBps / 100,
    },
    payments,
    { amountCents: loanPaid, interestCents: interestPaid },
  );
  // Principal and interest past the month's share stand in for its escrow.
  const escrowDue = Math.max(
    0,
    escrowPayment * payments - Math.min(escrowPaid, escrowPayment) - Math.max(0, loanPaid - loanPayment),
  );

  const interestDue = Math.min(loanDue, monthInterest - interestPaid);
  let held = paid.heldCents;
  const less = (cents: number): number => {
    const used = Math.min(held, cents);
    held -= used;
    return cents - used;
  };
  const interestCents = less(interestDue);
  const principalCents = less(loanDue - interestDue);
  const escrowCents = less(escrowDue);
  return { totalCents: principalCents + interestCents + escrowCents, principalCents, interestCents, escrowCents };
}
