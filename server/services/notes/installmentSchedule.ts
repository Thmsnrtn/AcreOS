/**
 * installmentSchedule - the stored amortization schedule of a seller-finance
 * note (`notes.amortization_schedule`). The one builder both writers use:
 * note creation (`noteRepo.createNote`) and the regenerate route
 * (`POST /api/notes/:id/schedule/generate`).
 *
 * Installment 1 falls due on the note's `firstPaymentDate`, and each later
 * installment one calendar month after the one before. That is the cadence
 * every other servicing surface already runs on: the note's
 * `nextPaymentDate` starts at `firstPaymentDate` and each posted installment
 * advances it one month (`portalPaymentPosting`), and the dunning read counts
 * the installments past due from the schedule's due dates measured against
 * that date (`servicedDelinquency`).
 *
 * The two writers used to date installment i as `startDate + i months`, which
 * ignored the first payment date the lender typed. A note starting 2026-11-26
 * with its first payment on 2026-12-19 stored installments due 12-26, 01-26,
 * ... while the note itself said 12-19, 01-19, ... (LWALK-OBS-1). The dunning
 * read then undercounted the installments a borrower had missed, and the
 * borrower portal and the generated documents showed due dates the servicing
 * never enforced.
 */
import type { Note } from "@shared/schema";
import { addMonths } from "../../utils/dateUtils";

export type StoredInstallmentSchedule = NonNullable<Note["amortizationSchedule"]>;

export interface InstallmentScheduleInput {
  principal: number;
  /** Annual rate as a percentage (10 = 10%). */
  annualRate: number;
  termMonths: number;
  monthlyPayment: number;
  /** The note's first payment date: installment 1 falls due on it. */
  firstPaymentDate: Date;
}

export function buildInstallmentSchedule(input: InstallmentScheduleInput): StoredInstallmentSchedule {
  const { principal, annualRate, termMonths, monthlyPayment, firstPaymentDate } = input;
  const schedule: StoredInstallmentSchedule = [];
  let balance = principal;
  const monthlyRate = annualRate / 100 / 12;

  for (let i = 1; i <= termMonths && balance > 0; i++) {
    const interestPayment = balance * monthlyRate;
    const principalPayment = Math.min(monthlyPayment - interestPayment, balance);
    balance = Math.max(0, balance - principalPayment);

    // Each installment is counted from the first one, not from the previous
    // row, so a month-end first payment (Jan 31) is not walked down by the
    // short months it passes through (Feb 28 -> Mar 28).
    const dueDate = addMonths(new Date(firstPaymentDate), i - 1);

    schedule.push({
      paymentNumber: i,
      dueDate: dueDate.toISOString(),
      payment: monthlyPayment,
      principal: Number(principalPayment.toFixed(2)),
      interest: Number(interestPayment.toFixed(2)),
      balance: Number(balance.toFixed(2)),
      status: "pending",
    });
  }

  return schedule;
}
