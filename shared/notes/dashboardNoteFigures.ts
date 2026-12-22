// ============================================================================
// SHARED/NOTES/DASHBOARDNOTEFIGURES.TS — the Today note widgets' figures,
// computed over the WHOLE book (DEFECT-0171), under the ONE note rule.
// ----------------------------------------------------------------------------
// The note-investor, note-originator and note-servicer widgets on Today used to
// fetch `GET /api/notes` and sum it in the browser. That list is the capped,
// newest-first table read (at most 5,000 rows), so past the cap every figure
// was silently short, and it dropped the OLDEST notes first.
// `GET /api/notes/book-summary` runs this over `readAllNotes` (every live,
// real note) and the widgets render what it returns. Pure and browser-safe.
//
// Founder ruling 2026-12-20, item 5: `classifyNote` WINS everywhere. Today and
// Finance have ONE definition of a delinquent note (shared/notes/noteBook.ts):
//
//   population  open notes — `classifyNote(...).standing !== "excluded"`, i.e.
//               stored status "active" OR "delinquent". A note whose stored
//               status is "delinquent" is still owed and is counted.
//   delinquent  standing "late" — stored status "delinquent" OR days past due
//               > 0 by `daysPastDue`, the aging engine's own day-count. This is
//               exactly `summarizeNoteBook(...).lateCount`.
//
// This module used to carry a second rule: an "active"-only population (so a
// stored-"delinquent" note vanished from every Today figure) and its own
// day-arithmetic plus a `delinquencyStatus` ladder branch. Today and Finance
// then gave two different late counts for the same book. Both are gone; the
// other figures keep their arithmetic, summed over the open population.
// ============================================================================

import { classifyNote } from "./noteBook";
import type { MostLateNote } from "./noteBookReports";

export interface DashboardNoteInput {
  status: string | null | undefined;
  currentBalance?: string | number | null;
  monthlyPayment?: string | number | null;
  originalPrincipal?: string | number | null;
  interestRate?: string | number | null;
  termMonths?: string | number | null;
  serviceFee?: string | number | null;
  taxEscrowEnabled?: boolean | null;
  nextPaymentDate?: string | Date | null;
}

export interface DashboardNoteFigures {
  /**
   * Open notes — performing + late + unknown, the same population Finance
   * counts (`summarizeNoteBook(...).openCount`, `InvestorMetrics.activeCount`).
   * Every figure below is over these notes.
   */
  activeCount: number;
  /** Σ currentBalance over open notes (equals `summarizeNoteBook(...).openBalance`). */
  outstanding: number;
  /** Σ monthlyPayment (scheduled P&I this cycle). */
  monthlyIncome: number;
  /** Balance-weighted rate over notes carrying a positive rate and balance; null when none do. */
  weightedRate: number | null;
  /** Σ (originalPrincipal, or currentBalance when no principal is stored). */
  financed: number;
  /** Mean termMonths over notes carrying a term, rounded; null when none do. */
  averageTermMonths: number | null;
  /** Mean interestRate over notes carrying a rate; null when none do. */
  averageRate: number | null;
  /** Open notes `classifyNote` calls "late" (equals `summarizeNoteBook(...).lateCount`). */
  delinquentCount: number;
  /**
   * Open notes with no due date and not marked delinquent — `classifyNote`'s
   * "unknown" (equals `summarizeNoteBook(...).unknownCount`). With none late,
   * the servicer widget says "N no due date" for these, as Finance does,
   * rather than "all current".
   */
  unknownCount: number;
  /** Σ serviceFee. */
  monthlyServiceFees: number;
  /** Notes with tax escrow on. */
  escrowCount: number;
}

/**
 * What `GET /api/notes/book-summary` returns: the figures over the REAL book
 * (founder ruling 2026-12-20, item 6), plus how many "Try with sample data"
 * notes were left out, so the widget can say so instead of hiding it.
 */
export interface DashboardNoteFiguresResponse extends DashboardNoteFigures {
  sampleNotesExcluded: number;
  /**
   * The most delinquent real note (`mostLateNote` in ./noteBookReports), or
   * null when none is late. The Map door's servicing strip names it.
   */
  mostLate: MostLateNote | null;
}

const num = (v: unknown): number => {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
};

export function dashboardNoteFigures(notes: DashboardNoteInput[], asOf: Date): DashboardNoteFigures {
  let openCount = 0;
  let outstanding = 0;
  let monthlyIncome = 0;
  let financed = 0;
  let monthlyServiceFees = 0;
  let escrowCount = 0;
  let delinquentCount = 0;
  let unknownCount = 0;
  let rateWeight = 0;
  let rateWeighted = 0;
  let termSum = 0;
  let termCount = 0;
  let rateSum = 0;
  let rateCount = 0;

  for (const n of notes) {
    const { standing } = classifyNote(n, asOf);
    if (standing === "excluded") continue;
    openCount += 1;
    if (standing === "late") delinquentCount += 1;
    else if (standing === "unknown") unknownCount += 1;

    const balance = num(n.currentBalance);
    const rate = num(n.interestRate);
    const term = num(n.termMonths);
    outstanding += balance;
    monthlyIncome += num(n.monthlyPayment);
    financed += num(n.originalPrincipal || n.currentBalance);
    monthlyServiceFees += num(n.serviceFee);
    if (n.taxEscrowEnabled) escrowCount += 1;
    if (balance > 0 && rate > 0) {
      rateWeight += balance;
      rateWeighted += balance * rate;
    }
    if (term > 0) {
      termSum += term;
      termCount += 1;
    }
    if (rate > 0) {
      rateSum += rate;
      rateCount += 1;
    }
  }

  return {
    activeCount: openCount,
    outstanding,
    monthlyIncome,
    weightedRate: rateWeight > 0 ? rateWeighted / rateWeight : null,
    financed,
    averageTermMonths: termCount > 0 ? Math.round(termSum / termCount) : null,
    averageRate: rateCount > 0 ? rateSum / rateCount : null,
    delinquentCount,
    unknownCount,
    monthlyServiceFees,
    escrowCount,
  };
}
