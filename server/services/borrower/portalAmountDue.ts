/**
 * What a borrower is asked to pay in the portal: the next installment, and,
 * when several are due, the amount that brings the loan up to date.
 *
 * Worked out here because both parts need the ledger and the lender's calendar
 * day. The posting (portalPaymentPosting.ts) reads the same part-payment credit
 * and the same installment count, so a borrower who pays the catch-up amount is
 * moved past every installment it names.
 */
import type { BorrowerPortalAmountDue } from "@shared/notes/borrowerPortalView";
import { installmentsDueCents, type InstallmentTerms } from "@shared/notes/installmentDue";
import { centsFromDecimal } from "@shared/finance/cents";
import { installmentsDueBy } from "../notes/installmentAdvance";
import { openInstallmentCredit, type LedgerRow } from "../notes/servicedPaymentAllocation";

export function portalAmountDue(
  note: InstallmentTerms & { nextPaymentDate: Date | null },
  ledger: LedgerRow[],
  lateFeesOwedCents: number,
  today: Date,
): BorrowerPortalAmountDue {
  const paid = openInstallmentCredit(ledger, note.nextPaymentDate, centsFromDecimal(note.monthlyPayment));
  const oneCents = installmentsDueCents(note, 1, paid);
  const installments = installmentsDueBy(note.nextPaymentDate, today);
  const allCents = installments > 1 ? installmentsDueCents(note, installments, paid) : oneCents;
  return {
    paymentCents: oneCents + lateFeesOwedCents,
    alreadyPaidCents: paid.amountCents,
    // A loan with less than two installments left to pay owes one, however late.
    catchUp: allCents > oneCents ? { installments, amountCents: allCents + lateFeesOwedCents } : null,
  };
}
