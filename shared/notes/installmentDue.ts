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

/** What earlier payments already put toward the installment that is due. */
export interface InstallmentPaid {
  amountCents: number;
  interestCents: number;
}

const NOTHING_PAID: InstallmentPaid = { amountCents: 0, interestCents: 0 };

/**
 * What `count` installments in a row ask for, with none of them paid: the rule
 * above applied `count` times, each against the balance the one before leaves.
 * Three missed payments of $500 are $1,500, and a loan with less than that
 * left to pay is asked for what is left.
 *
 * `paid` is what part payments already put toward the first of them. It comes
 * off that installment BEFORE the cap: the balance already shows the principal
 * a part payment covered, so taking it off the capped figure counts it twice.
 */
export function installmentsDueCents(
  note: InstallmentTerms,
  count: number,
  paid: InstallmentPaid = NOTHING_PAID,
): number {
  const bps = percentToBps(note.interestRate);
  const paymentCents = centsFromDecimal(note.monthlyPayment);
  let balanceCents = Math.max(0, centsFromDecimal(note.currentBalance));
  let totalCents = 0;
  for (let i = 0; i < count && balanceCents > 0; i++) {
    const first = i === 0;
    const interestCents = Math.max(0, monthlyInterestCents(balanceCents, bps) - (first ? paid.interestCents : 0));
    const askedCents = Math.max(0, paymentCents - (first ? paid.amountCents : 0));
    const dueCents = Math.min(askedCents, balanceCents + interestCents);
    totalCents += dueCents;
    balanceCents -= dueCents - interestCents;
  }
  return totalCents;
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
 *
 * `paid` is what part payments already put toward the installment; only the
 * rest of it is asked for. The escrow and the service fee are asked for whole:
 * this debit is the only thing that collects them, so no part payment did.
 */
export function scheduledDebitParts(note: ScheduledDebitTerms, paid: InstallmentPaid = NOTHING_PAID): ScheduledDebitParts {
  if (centsFromDecimal(note.currentBalance) <= 0) {
    return { installmentCents: 0, escrowCents: 0, serviceFeeCents: 0 };
  }
  return {
    installmentCents: installmentsDueCents(note, 1, paid),
    escrowCents: note.taxEscrowEnabled ? centsFromDecimal(note.monthlyTaxEscrow) : 0,
    serviceFeeCents: centsFromDecimal(note.serviceFee),
  };
}

/**
 * Split a debit whose amount was fixed when it was SUBMITTED into the same
 * parts. The note may have changed since, so the installment is covered first,
 * then escrow, then the service fee (a fee never makes an installment short).
 * Whatever remains stays with the installment: the parts always sum to the
 * amount. `paid` is the same as above: without it the escrow and the fee of a
 * debit for the rest of an installment would be recorded as principal.
 */
export function splitDebitIntoParts(
  amountCents: number,
  note: ScheduledDebitTerms,
  paid: InstallmentPaid = NOTHING_PAID,
): ScheduledDebitParts {
  const terms = scheduledDebitParts(note, paid);
  let left = Math.max(0, amountCents - terms.installmentCents);
  const escrowCents = Math.min(Math.max(0, terms.escrowCents), left);
  left -= escrowCents;
  const serviceFeeCents = Math.min(Math.max(0, terms.serviceFeeCents), left);
  return { installmentCents: amountCents - escrowCents - serviceFeeCents, escrowCents, serviceFeeCents };
}
