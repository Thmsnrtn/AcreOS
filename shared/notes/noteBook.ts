// ============================================================================
// SHARED/NOTES/NOTEBOOK.TS — what is "performing", for the originated book?
// ----------------------------------------------------------------------------
// Pure and browser-safe. The Finance tiles, the Finance table, the note-investor
// hero and the portfolio summary route all classify a note HERE, off
// `daysPastDue` (the same day-count the aging engine uses), so a tile and a
// table row cannot disagree about whether a borrower is behind.
//
// Before this module the page had three answers: the tile counted only
// `status === "active"` (silently dropping a `delinquent` note from both
// numerator and denominator), the hero subtracted a server-computed count, and
// the row label did its own `new Date()` arithmetic.
//
//   open       status "active" | "delinquent" — money is still owed on it.
//   late       open AND (stored status "delinquent" OR days past due > 0).
//   performing open AND a determinable due date AND zero days past due.
//   unknown    open, no determinable due date, not marked delinquent — we do
//              not claim it is current (refuse, don't fabricate).
//   excluded   anything else (paid_off, defaulted, pending, sold …). Counted
//              and named so a tile can say what it leaves out.
// ============================================================================

import { daysPastDue } from "./delinquency";
import { parseCalendarDate } from "../dates/calendar";

export type NoteStanding = "performing" | "late" | "unknown" | "excluded";

export interface NoteBookInput {
  id?: number;
  status: string | null | undefined;
  nextPaymentDate?: string | Date | null;
  currentBalance?: string | number | null;
  monthlyPayment?: string | number | null;
}

export interface ClassifiedNote {
  standing: NoteStanding;
  /** null when the due date is not determinable. */
  daysPastDue: number | null;
}

/**
 * The stored statuses that make a note OPEN. Exported so a SQL reader can
 * narrow its population to these rows and still classify each one here
 * (`inArray(notes.status, OPEN_NOTE_STATUSES)` then `classifyNote`), rather
 * than restating the list.
 */
export const OPEN_NOTE_STATUSES = ["active", "delinquent"] as const;
const OPEN_STATUSES = new Set<string>(OPEN_NOTE_STATUSES);

const num = (v: unknown): number => {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
};

export function classifyNote(
  note: Pick<NoteBookInput, "status" | "nextPaymentDate">,
  asOf: Date,
): ClassifiedNote {
  const days = daysPastDue(note.nextPaymentDate, asOf);
  if (!OPEN_STATUSES.has(String(note.status))) return { standing: "excluded", daysPastDue: days };
  if (note.status === "delinquent" || (days !== null && days > 0)) {
    return { standing: "late", daysPastDue: days };
  }
  if (days === null) return { standing: "unknown", daysPastDue: null };
  return { standing: "performing", daysPastDue: 0 };
}

export interface NoteBookSummary {
  /** performing + late + unknown. */
  openCount: number;
  performingCount: number;
  lateCount: number;
  unknownCount: number;
  excludedCount: number;
  /** Σ currentBalance over OPEN notes (late notes are still owed). */
  openBalance: number;
  lateBalance: number;
  /** Σ monthlyPayment over PERFORMING notes only. */
  performingMonthly: number;
  /** Excluded notes by stored status, e.g. { paid_off: 1 }. */
  excludedByStatus: Record<string, number>;
}

export function summarizeNoteBook(notes: NoteBookInput[], asOf: Date): NoteBookSummary {
  const s: NoteBookSummary = {
    openCount: 0, performingCount: 0, lateCount: 0, unknownCount: 0, excludedCount: 0,
    openBalance: 0, lateBalance: 0, performingMonthly: 0, excludedByStatus: {},
  };
  for (const n of notes) {
    const { standing } = classifyNote(n, asOf);
    if (standing === "excluded") {
      s.excludedCount += 1;
      const k = String(n.status ?? "unknown");
      s.excludedByStatus[k] = (s.excludedByStatus[k] ?? 0) + 1;
      continue;
    }
    s.openCount += 1;
    s.openBalance += num(n.currentBalance);
    if (standing === "performing") {
      s.performingCount += 1;
      s.performingMonthly += num(n.monthlyPayment);
    } else if (standing === "late") {
      s.lateCount += 1;
      s.lateBalance += num(n.currentBalance);
    } else s.unknownCount += 1;
  }
  return s;
}

/** "1 paid off, 2 defaulted" — or null when nothing is excluded. */
export function describeExcluded(s: NoteBookSummary): string | null {
  const parts = Object.entries(s.excludedByStatus).map(([k, v]) => `${v} ${k.replace(/_/g, " ")}`);
  return parts.length ? parts.join(", ") : null;
}

export type RowTone = "neg" | "warn" | "pos" | "muted";

/**
 * The table row's health chip. Derived from `classifyNote`, so the row label and
 * the tile counts are the same decision rendered twice: a row reads "N days
 * late" / "Delinquent" exactly when the tiles count it as late.
 */
export function noteRowHealth(
  note: Pick<NoteBookInput, "status" | "nextPaymentDate">,
  asOf: Date,
): { standing: NoteStanding; label: string; tone: RowTone } {
  const { standing, daysPastDue: late } = classifyNote(note, asOf);
  if (standing === "late") {
    return {
      standing,
      label: late != null && late > 0 ? `${late} ${late === 1 ? "day" : "days"} late` : "Delinquent",
      tone: "neg",
    };
  }
  if (standing === "unknown") return { standing, label: "No due date on file", tone: "muted" };
  if (standing === "excluded") return { standing, label: "Not active", tone: "muted" };
  const due = parseCalendarDate(note.nextPaymentDate ?? null);
  const until = due ? Math.ceil((due.getTime() - asOf.getTime()) / (24 * 60 * 60 * 1000)) : 0;
  if (until <= 0) return { standing, label: "Due today", tone: "warn" };
  if (until <= 5) return { standing, label: `Due in ${until} days`, tone: "warn" };
  return { standing, label: "Current", tone: "pos" };
}

/** The one-line scope under the "Active Notes" tile. */
export function describeNoteBookScope(s: NoteBookSummary): string {
  const parts = [`${s.performingCount} performing`];
  if (s.lateCount > 0) parts.push(`${s.lateCount} late`);
  if (s.unknownCount > 0) parts.push(`${s.unknownCount} no due date`);
  const ex = describeExcluded(s);
  if (ex) parts.push(`excludes ${ex}`);
  return parts.join(" · ");
}
