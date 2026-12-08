/**
 * servicedDelinquency - the dunning read's delinquency, DERIVED from the
 * payment record at read time. Pure: no db, no clock read (the caller passes
 * `asOf`), no writes.
 *
 * The originated-note book keeps `days_delinquent` / `delinquency_status`
 * columns, but they are only refreshed when a sweep or a payment happens to
 * run. A dunning screen that echoes them tells an operator a borrower is
 * "current" while the payment record says an installment is a month overdue
 * (or the reverse, after a late payment posted and the column was not yet
 * recomputed). The payment path advances `nextPaymentDate` with every posted
 * installment, so the oldest unpaid installment's due date is the fact to
 * measure from. The installments that have fallen due and are unpaid are
 * counted from the stored schedule's due dates, again against that date.
 *
 * Unknown is not late: a note with no installment due, or one that is not
 * being serviced, derives `determinable: false` and zero - never a finding.
 */
import {
  NOTE_DELINQUENCY_THRESHOLDS,
  type NoteDelinquencyStatus,
} from "./acquiredNoteSchedule";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Statuses in which no installment is owed any more. */
const NOT_SERVICED = new Set(["paid_off", "closed", "cancelled", "sold", "pending"]);

export interface ServicedDelinquencyInput {
  status: string | null | undefined;
  nextPaymentDate: Date | string | null | undefined;
  amortizationSchedule?: Array<{ dueDate: string }> | null;
}

export interface ServicedDelinquency {
  /** False when there is no payment record to measure from. */
  determinable: boolean;
  daysDelinquent: number;
  delinquencyStatus: NoteDelinquencyStatus;
  /** Installments whose due date has passed with the note not advanced past them. */
  installmentsPastDue: number;
}

function band(days: number): NoteDelinquencyStatus {
  const t = NOTE_DELINQUENCY_THRESHOLDS;
  if (days <= 0) return "current";
  if (days <= t.earlyDelinquent.max) return "early_delinquent";
  if (days <= t.delinquent.max) return "delinquent";
  if (days <= t.seriouslyDelinquent.max) return "seriously_delinquent";
  return "default_candidate";
}

export function deriveServicedDelinquency(note: ServicedDelinquencyInput, asOf: Date): ServicedDelinquency {
  const none: ServicedDelinquency = {
    determinable: false,
    daysDelinquent: 0,
    delinquencyStatus: "current",
    installmentsPastDue: 0,
  };
  if (!(asOf instanceof Date) || Number.isNaN(asOf.getTime())) return none;
  if (NOT_SERVICED.has(String(note.status ?? ""))) return none;
  if (!note.nextPaymentDate) return none;
  const due = new Date(note.nextPaymentDate);
  if (Number.isNaN(due.getTime())) return none;

  const daysDelinquent = Math.max(0, Math.floor((asOf.getTime() - due.getTime()) / DAY_MS));
  const schedule = note.amortizationSchedule ?? [];
  const fromSchedule = schedule.filter((row) => {
    const d = new Date(row.dueDate);
    return !Number.isNaN(d.getTime()) && d.getTime() >= due.getTime() && d.getTime() <= asOf.getTime();
  }).length;
  // The installment due on nextPaymentDate counts even if the stored
  // schedule is empty or does not list it.
  const installmentsPastDue = daysDelinquent > 0 ? Math.max(1, fromSchedule) : 0;

  return {
    determinable: true,
    daysDelinquent,
    delinquencyStatus: band(daysDelinquent),
    installmentsPastDue,
  };
}
