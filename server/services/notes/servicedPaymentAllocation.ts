/**
 * What the money in one serviced-note payment pays for.
 *
 * Pure integer-cents rules, used by the two writers of the serviced book (the
 * payment rule and the autopay settlement, both in
 * borrower/portalPaymentPosting.ts). They read the ledger under the note's row
 * lock and hand the facts in here.
 *
 * TWO INTEREST RULES, AND WHERE EACH APPLIES
 *  - An installment pays the MONTH's interest, once per installment however
 *    many payments make it up.
 *  - A payoff pays the payoff engine's DAILY interest: the number the payoff
 *    quote gives. Money covering that payoff settles the note.
 *
 * The two totals differ, so both sides of the gap are decided here:
 *  - Daily LOWER than monthly (paid early in the month): the daily figure is
 *    the payoff. Money above it is left over, not extra interest. The one
 *    exception is the note's last scheduled installment, which is an
 *    installment: it pays the month's interest like every other one.
 *  - Daily HIGHER than monthly (more than a month since the last payment):
 *    the monthly rule already closes a note once the balance and the month's
 *    interest are paid, and still does. Money between the two totals goes to
 *    the interest that accrued; it is not left over. Only money above the
 *    higher total is.
 */
import { feeFromExcessCents } from "./servicedLateFees";
import { decimalDollarsToCents, splitPaymentCents } from "../notePaymentMath";
import { monthlyInterestCents, type InstallmentPaid } from "@shared/notes/installmentDue";
import { paymentCounts } from "@shared/notes/countedPayment";
import { isExtraPrincipalPayment } from "@shared/notes/handRecordedPayment";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface ServicedAllocationInput {
  amountCents: number;
  balanceCents: number;
  annualRateBps: number;
  /** The scheduled installment, or null on a legacy row with none. */
  scheduledCents: number | null;
  /** Earlier money toward the installment this payment is for. */
  open?: OpenInstallmentCredit;
  /** Late fees owed. The autopay settlement collects none and passes 0. */
  lateFeesOwedCents: number;
  /** The part of those a payoff on the received date must cover. Defaults to all. */
  lateFeesInPayoffCents?: number;
  /** The payoff engine's interest through the received date; null when this money cannot be a payoff. */
  payoffInterestCents: number | null;
}

export interface ServicedAllocation {
  principalCents: number;
  interestCents: number;
  lateFeeCents: number;
  /** Applied to nothing. principal + interest + late fee + residue === amount. */
  residueCents: number;
  /** The most this note could take on this date by either interest rule. */
  mostPayableCents: number;
}

export function allocateServicedPayment(input: ServicedAllocationInput): ServicedAllocation {
  const { amountCents, balanceCents, annualRateBps, scheduledCents, lateFeesOwedCents } = input;
  const open = input.open ?? NOTHING_CREDITED;
  const feesInPayoff = Math.min(lateFeesOwedCents, input.lateFeesInPayoffCents ?? lateFeesOwedCents);
  const monthInterest = Math.max(0, monthlyInterestCents(balanceCents, annualRateBps) - open.interestCents);
  const payoffInterest = input.payoffInterestCents ?? monthInterest;
  const mostPayableCents = balanceCents + Math.max(monthInterest, payoffInterest) + lateFeesOwedCents;

  const overBalance = amountCents - balanceCents - feesInPayoff;
  if (overBalance >= Math.min(monthInterest, payoffInterest)) {
    // The money closes the note: the whole balance, then interest, then fees.
    const isLastInstallment =
      scheduledCents !== null && amountCents - feesInPayoff <= scheduledCents && overBalance <= monthInterest;
    const interestCents = isLastInstallment ? overBalance : Math.min(overBalance, payoffInterest);
    const afterLoan = amountCents - balanceCents - interestCents;
    const lateFeeCents = Math.min(lateFeesOwedCents, afterLoan);
    return {
      principalCents: balanceCents,
      interestCents,
      lateFeeCents,
      residueCents: afterLoan - lateFeeCents,
      mostPayableCents,
    };
  }

  // Money above what is left of the installment pays the late fee first
  // (feeFromExcessCents); the rest is an ordinary monthly split.
  const feeFromExcess = feeFromExcessCents({
    amountCents,
    scheduledCents: scheduledCents === null ? null : Math.max(0, scheduledCents - open.amountCents),
    outstandingFeeCents: lateFeesOwedCents,
  });
  const split = splitPaymentCents({
    paymentAmountCents: amountCents - feeFromExcess,
    currentBalanceCents: balanceCents,
    annualRateBps,
    interestAlreadyCollectedCents: open.interestCents,
  });
  // Nothing is left over while a fee is still owed.
  const feeFromResidue = Math.min(lateFeesOwedCents - feeFromExcess, split.residueCents);
  return {
    principalCents: split.principalCents,
    interestCents: split.interestCents,
    lateFeeCents: feeFromExcess + feeFromResidue,
    residueCents: split.residueCents - feeFromResidue,
    mostPayableCents,
  };
}

/**
 * Extra principal: every cent reduces the balance. It pays no interest and no
 * fee, and it is no part of an installment, so the next installment's interest
 * is simply worked out on the lower balance.
 *
 * Null when the money is not less than the principal owed. Paying the whole
 * balance closes the loan, and closing it settles the interest accrued since
 * the last payment and any late fee; that is a payoff, not extra principal.
 */
export function allocateExtraPrincipal(amountCents: number, balanceCents: number): ServicedAllocation | null {
  if (amountCents >= balanceCents) return null;
  return { principalCents: amountCents, interestCents: 0, lateFeeCents: 0, residueCents: 0, mostPayableCents: balanceCents };
}

/** A `payments` row, as far as these rules read it. */
export interface LedgerRow {
  id: number;
  status: string;
  paymentMethod: string | null;
  dueDate: Date;
  amount: string;
  interestAmount: string;
  transactionId?: string | null;
}

export type OpenInstallmentCredit = InstallmentPaid;

const NOTHING_CREDITED: OpenInstallmentCredit = { amountCents: 0, interestCents: 0 };

/** The payments posted against the installment due on `dueDate`, in posting order. */
function paidTowardDueDate(rows: LedgerRow[], dueDate: Date): LedgerRow[] {
  const dayStart = Date.UTC(dueDate.getUTCFullYear(), dueDate.getUTCMonth(), dueDate.getUTCDate());
  return rows
    .filter(
      (r) =>
        paymentCounts(r) &&
        !isExtraPrincipalPayment(r.transactionId) &&
        r.dueDate.getTime() >= dayStart &&
        r.dueDate.getTime() < dayStart + DAY_MS,
    )
    .sort((a, b) => a.id - b.id);
}

/**
 * Everything posted against the installment due on `dueDate`, refunds taken
 * out. Unlike the credit below it does not start again when the installment is
 * complete, so it answers "has this one been paid?".
 */
export function paidTowardInstallmentCents(rows: LedgerRow[], dueDate: Date): number {
  return paidTowardDueDate(rows, dueDate).reduce((sum, row) => sum + decimalDollarsToCents(row.amount), 0);
}

/**
 * What earlier payments already put toward the installment due on `dueDate`,
 * while it is still unpaid: completed payments posted against that due date,
 * by the same UTC day the late-fee rule sums (servicedLateFees.ts).
 *
 * Payments are walked in posting order. One that completes the installment
 * starts the count again: that installment is paid, so its money and its
 * interest say nothing about the next one. (A note whose due date was not
 * moved when it should have been can hold several payments on one due date.)
 * Refund rows are negative and take their payment back out. An ACH return's
 * negative row is skipped, because the payment it reverses is `failed` and was
 * never counted. Extra principal is no part of an installment.
 */
export function openInstallmentCredit(
  rows: LedgerRow[],
  dueDate: Date | null,
  scheduledCents: number | null,
): OpenInstallmentCredit {
  if (!dueDate || scheduledCents === null || scheduledCents <= 0) return NOTHING_CREDITED;
  let amountCents = 0;
  let interestCents = 0;
  for (const row of paidTowardDueDate(rows, dueDate)) {
    amountCents = Math.max(0, amountCents + decimalDollarsToCents(row.amount));
    interestCents = Math.max(0, interestCents + decimalDollarsToCents(row.interestAmount));
    if (amountCents >= scheduledCents) {
      amountCents = 0;
      interestCents = 0;
    }
  }
  return { amountCents, interestCents };
}
