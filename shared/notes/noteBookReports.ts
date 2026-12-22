// ============================================================================
// SHARED/NOTES/NOTEBOOKREPORTS.TS — the originated book's report figures,
// every one of them under the ONE note rule.
// ----------------------------------------------------------------------------
// Founder ruling 2026-12-20, item 5: `classifyNote` (./noteBook.ts) wins
// everywhere. Before this module, five more surfaces carried their own rule:
//
//   Today's cash panel        late = stored status "late" | "delinquent", no date
//   portfolio-summary         population = status "active" only (a stored-
//                             "delinquent" note vanished from the rate)
//   the aging report          same "active"-only population; no due date read
//                             as "current"
//   GET /api/notes/delinquent "active" AND due <= now: a note due TODAY was
//                             delinquent, a stored-"delinquent" note was not
//   the high-churn-risk alert the stored `delinquencyStatus` ladder column
//
// Each surface now asks this module, and this module asks `classifyNote`:
//
//   open      stored status "active" or "delinquent" (standing !== "excluded")
//   late      standing "late" — stored "delinquent" OR days past due > 0 by
//             `daysPastDue`, a calendar-day count (a note due today is not late)
//   unknown   open, no due date, not marked delinquent — never "current"
//
// Pure and browser-safe.
// ============================================================================

import { classifyNote, summarizeNoteBook, type NoteBookInput, type ClassifiedNote } from "./noteBook";
import { parseCalendarDate } from "../dates/calendar";

type Classifiable = Pick<NoteBookInput, "status" | "nextPaymentDate">;

const num = (v: unknown): number => {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
};

/** The open notes — the population every note figure is over. */
export function openNotes<T extends Classifiable>(notes: T[], asOf: Date): T[] {
  return notes.filter((n) => classifyNote(n, asOf).standing !== "excluded");
}

/**
 * The notes `classifyNote` calls late, oldest due date first (a note late only
 * by its stored status and carrying no due date sorts last) — the order the
 * old `ORDER BY next_payment_date` list had.
 */
export function lateNotes<T extends Classifiable>(notes: T[], asOf: Date): T[] {
  const dueMs = (n: T) => parseCalendarDate(n.nextPaymentDate ?? null)?.getTime() ?? Number.POSITIVE_INFINITY;
  return notes
    .filter((n) => classifyNote(n, asOf).standing === "late")
    .sort((a, b) => dueMs(a) - dueMs(b));
}

const positiveOrNull = (days: number | null): number | null => (days !== null && days > 0 ? days : null);

/** The most delinquent open note: who it is, and how late. */
export interface MostLateNote {
  noteId: number;
  borrowerId: number | null;
  /**
   * Calendar days past due by `daysPastDue`, always > 0; null for a note late
   * only by its stored "delinquent" status (no due date, or one not yet
   * passed), so a reader never shows "0d" for a note it calls the worst.
   */
  daysPastDue: number | null;
}

/**
 * The FIRST of `lateNotes`: the late note with the oldest due date, or, when no
 * late note carries a due date, a note late by its stored status alone. null
 * when nothing is late. The Map door's servicing strip names this note
 * (DEFECT-0171): it used to pick the worst one out of the capped, newest-first
 * list, so past 5,000 notes the oldest, and most delinquent, never appeared,
 * and its own day arithmetic ignored a stored-"delinquent" status.
 */
export function mostLateNote(
  notes: Array<Classifiable & { id: number; borrowerId?: number | null }>,
  asOf: Date,
): MostLateNote | null {
  const worst = lateNotes(notes, asOf)[0];
  if (!worst) return null;
  return {
    noteId: worst.id,
    borrowerId: worst.borrowerId ?? null,
    daysPastDue: positiveOrNull(classifyNote(worst, asOf).daysPastDue),
  };
}

export interface PortfolioDelinquency {
  /** Open notes (`summarizeNoteBook(...).openCount`). */
  openCount: number;
  /** Late notes (`summarizeNoteBook(...).lateCount`). */
  delinquentCount: number;
  /** late / open × 100, unrounded; 0 when nothing is open. */
  delinquencyRate: number;
}

/** `/api/finance/portfolio-summary`'s delinquency snapshot. */
export function portfolioDelinquency(notes: Array<Classifiable & Pick<NoteBookInput, "currentBalance">>, asOf: Date): PortfolioDelinquency {
  const book = summarizeNoteBook(notes, asOf);
  return {
    openCount: book.openCount,
    delinquentCount: book.lateCount,
    delinquencyRate: book.openCount > 0 ? (book.lateCount / book.openCount) * 100 : 0,
  };
}

export interface AgingReport<T> {
  /**
   * Every open note in exactly one bucket.
   *   current     performing (a due date on file, zero days past due)
   *   days30      late, 1–30 days past due — and a note late by its stored
   *               "delinquent" status whose date is not (yet) past: it is late,
   *               and by its date it is under 30 days.
   *   days60      late, 31–60 days
   *   days90      late, 61–90 days
   *   days90Plus  late, more than 90 days. (Until 2026-12-20 this bucket
   *               held everything past 60 days while every surface labelled
   *               it "90+"; days90 now carries 61–90 so the label is true.)
   *   unknown     open, no due date — not claimed current
   */
  buckets: { current: T[]; days30: T[]; days60: T[]; days90: T[]; days90Plus: T[]; unknown: T[] };
  /** days30 + days60 + days90 + days90Plus — exactly the notes `classifyNote` calls late. */
  late: T[];
  openCount: number;
  /** late / open × 100, unrounded; 0 when nothing is open. */
  delinquencyRate: number;
  /** Σ currentBalance of the late notes (`summarizeNoteBook(...).lateBalance`). */
  atRiskAmount: number;
}

/** `/api/finance/delinquency`'s aging report. */
export function agingReport<T extends Classifiable & Pick<NoteBookInput, "currentBalance">>(notes: T[], asOf: Date): AgingReport<T> {
  const buckets: AgingReport<T>["buckets"] = { current: [], days30: [], days60: [], days90: [], days90Plus: [], unknown: [] };
  let openCount = 0;
  let atRiskAmount = 0;
  for (const n of notes) {
    const c: ClassifiedNote = classifyNote(n, asOf);
    if (c.standing === "excluded") continue;
    openCount += 1;
    if (c.standing === "performing") buckets.current.push(n);
    else if (c.standing === "unknown") buckets.unknown.push(n);
    else {
      atRiskAmount += num(n.currentBalance);
      const d = c.daysPastDue ?? 0;
      if (d <= 30) buckets.days30.push(n);
      else if (d <= 60) buckets.days60.push(n);
      else if (d <= 90) buckets.days90.push(n);
      else buckets.days90Plus.push(n);
    }
  }
  const late = [...buckets.days30, ...buckets.days60, ...buckets.days90, ...buckets.days90Plus];
  return {
    buckets,
    late,
    openCount,
    delinquencyRate: openCount > 0 ? (late.length / openCount) * 100 : 0,
    atRiskAmount,
  };
}

/**
 * Days past due at which a late note is "at serious risk" for the
 * high-churn-risk alert. It is the delinquency ladder's own threshold
 * (`seriouslyDelinquent.min` in server/services/financeAgent.ts, pinned equal by
 * tests/unit/noteRuleEverywhere.test.ts), now measured live from the due date
 * instead of read from the stored `delinquency_status` column, which only the
 * dunning tick writes and only for the notes it walks.
 */
const SERIOUS_RISK_DAYS_PAST_DUE = 16;

export interface NoteRiskFigures {
  /** Open notes — the alert's denominator. */
  activeCount: number;
  /** Late notes at least SERIOUS_RISK_DAYS_PAST_DUE days past due. */
  atRiskCount: number;
  atRiskBalance: number;
}

/** The high-churn-risk alert's figures (server/storage/bookAggregates.ts `noteRiskFigures`). */
export function noteRiskFromBook(notes: Array<Classifiable & Pick<NoteBookInput, "currentBalance">>, asOf: Date): NoteRiskFigures {
  let activeCount = 0;
  let atRiskCount = 0;
  let atRiskBalance = 0;
  for (const n of notes) {
    const c = classifyNote(n, asOf);
    if (c.standing === "excluded") continue;
    activeCount += 1;
    if (c.standing === "late" && (c.daysPastDue ?? 0) >= SERIOUS_RISK_DAYS_PAST_DUE) {
      atRiskCount += 1;
      atRiskBalance += num(n.currentBalance);
    }
  }
  return { activeCount, atRiskCount, atRiskBalance };
}
