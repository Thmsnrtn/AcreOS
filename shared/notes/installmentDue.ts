/**
 * What one scheduled installment actually asks a borrower for.
 *
 * Pure and browser-safe. ONE rule, read by the autopay debit
 * (server/services/achAutopay.ts), the settlement that posts it, the borrower
 * portal's "Amount due" and the periodic statement — so a borrower is never
 * shown one number and debited another.
 *
 * The rule: principal and interest are the note's monthly payment, but never
 * more than the balance plus one month's interest. Without that cap the last
 * debit took a full payment however little was left, and the rest was applied
 * to nothing.
 */
import { centsFromDecimal } from "../finance/cents";

type Decimal = string | number | null | undefined;

/** One month's interest on a balance: balance × APR ÷ 12, rounded once, to the cent. */
export function monthlyInterestCents(balanceCents: number, annualRateBps: number): number {
  return Math.round((balanceCents * annualRateBps) / (10_000 * 12));
}

/** "9.875" (annual percent) → 987.5 basis points. Unreadable → 0, as centsFromDecimal does. */
function percentToBps(value: Decimal): number {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? Math.round(n * 10_000) / 100 : 0;
}

export interface InstallmentTerms {
  monthlyPayment: Decimal;
  currentBalance: Decimal;
  interestRate: Decimal;
}

/** Principal and interest due for one installment, capped at what is left to pay. */
export function installmentDueCents(note: InstallmentTerms): number {
  const balanceCents = Math.max(0, centsFromDecimal(note.currentBalance));
  const mostOwedCents = balanceCents + monthlyInterestCents(balanceCents, percentToBps(note.interestRate));
  return Math.min(centsFromDecimal(note.monthlyPayment), mostOwedCents);
}

export interface ScheduledDebitTerms extends InstallmentTerms {
  serviceFee?: Decimal;
  taxEscrowEnabled?: boolean | null;
  monthlyTaxEscrow?: Decimal;
}

export interface ScheduledDebitParts {
  installmentCents: number;
  escrowCents: number;
  serviceFeeCents: number;
}

/**
 * The parts of one autopay debit. Each rounds at the cents boundary on its own
 * and they sum exactly (the W3.3 money rule). A note with nothing left to pay
 * is debited nothing: no fee, no escrow.
 */
export function scheduledDebitParts(note: ScheduledDebitTerms): ScheduledDebitParts {
  if (centsFromDecimal(note.currentBalance) <= 0) {
    return { installmentCents: 0, escrowCents: 0, serviceFeeCents: 0 };
  }
  return {
    installmentCents: installmentDueCents(note),
    escrowCents: note.taxEscrowEnabled ? centsFromDecimal(note.monthlyTaxEscrow) : 0,
    serviceFeeCents: centsFromDecimal(note.serviceFee),
  };
}

/**
 * Split a debit whose amount was fixed when it was SUBMITTED into the same
 * parts. The note may have changed since, so the installment is covered first,
 * then escrow, then the service fee (a fee never makes an installment short).
 * Whatever remains stays with the installment: the parts always sum to the
 * amount.
 */
export function splitDebitIntoParts(amountCents: number, note: ScheduledDebitTerms): ScheduledDebitParts {
  const terms = scheduledDebitParts(note);
  let left = Math.max(0, amountCents - terms.installmentCents);
  const escrowCents = Math.min(Math.max(0, terms.escrowCents), left);
  left -= escrowCents;
  const serviceFeeCents = Math.min(Math.max(0, terms.serviceFeeCents), left);
  return { installmentCents: amountCents - escrowCents - serviceFeeCents, escrowCents, serviceFeeCents };
}
