import { addMonths } from "../../utils/dateUtils";

/**
 * The due date of payment `paymentNumber` (1-based) on a note's schedule.
 *
 * When the note records a first payment date, that date IS the anchor:
 * payment 1 falls on it, and payment n falls n-1 months later. Only a note
 * with no first payment date falls back to the origination cadence, where
 * payment n falls n months after the start date.
 *
 * Why this exists (LWALK-OBS-1, Land journey walk 2026-11-26): the carry
 * stored the operator's `firstPaymentDate` (2026-12-19) on the note, and
 * `nextPaymentDate` and every posting followed it. The generated schedule,
 * though, ran on a start-date cadence (2026-12-26, 2027-01-26, …), seven
 * days off what the borrower agreed to. One rule, used by every schedule
 * writer, keeps the two surfaces on the same dates.
 */
export function scheduledDueDate(
  anchor: { startDate: Date; firstPaymentDate: Date | null | undefined },
  paymentNumber: number,
): Date {
  if (anchor.firstPaymentDate && !Number.isNaN(anchor.firstPaymentDate.getTime())) {
    return addMonths(new Date(anchor.firstPaymentDate), paymentNumber - 1);
  }
  return addMonths(new Date(anchor.startDate), paymentNumber);
}
