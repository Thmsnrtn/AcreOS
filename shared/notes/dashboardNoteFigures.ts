// ============================================================================
// SHARED/NOTES/DASHBOARDNOTEFIGURES.TS — the Today note widgets' figures,
// computed over the WHOLE book (DEFECT-0171).
// ----------------------------------------------------------------------------
// The note-investor, note-originator and note-servicer widgets on Today used to
// fetch `GET /api/notes` and sum it in the browser. That list is the capped,
// newest-first table read (at most 5,000 rows), so past the cap every figure
// was silently short, and it dropped the OLDEST notes first.
//
// The arithmetic below is the widgets' own, moved here unchanged so a book of
// any size gets the same answer it always did under the cap:
// `GET /api/notes/book-summary` runs it over `readAllNotes` (every live note),
// and the widgets render what it returns. Pure and browser-safe.
// ============================================================================

export interface DashboardNoteInput {
  status: string | null | undefined;
  currentBalance?: string | number | null;
  monthlyPayment?: string | number | null;
  originalPrincipal?: string | number | null;
  interestRate?: string | number | null;
  termMonths?: string | number | null;
  serviceFee?: string | number | null;
  taxEscrowEnabled?: boolean | null;
  delinquencyStatus?: string | null;
  nextPaymentDate?: string | Date | null;
}

export interface DashboardNoteFigures {
  /** Notes with status "active". Every figure below is over these notes. */
  activeCount: number;
  /** Σ currentBalance. */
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
  /** Not "current" on the delinquency ladder, or a next payment date a full day past. */
  delinquentCount: number;
  /** Σ serviceFee. */
  monthlyServiceFees: number;
  /** Notes with tax escrow on. */
  escrowCount: number;
}

const DAY_MS = 86_400_000;

export function dashboardNoteFigures(notes: DashboardNoteInput[], asOf: Date): DashboardNoteFigures {
  const active = notes.filter((n) => n.status === "active");
  const now = asOf.getTime();

  let outstanding = 0;
  let monthlyIncome = 0;
  let financed = 0;
  let monthlyServiceFees = 0;
  let escrowCount = 0;
  let delinquentCount = 0;
  let rateWeight = 0;
  let rateWeighted = 0;
  let termSum = 0;
  let termCount = 0;
  let rateSum = 0;
  let rateCount = 0;

  for (const n of active) {
    const balance = Number(n.currentBalance || 0);
    const rate = Number(n.interestRate || 0);
    const term = Number(n.termMonths || 0);
    outstanding += balance;
    monthlyIncome += Number(n.monthlyPayment || 0);
    financed += Number(n.originalPrincipal || n.currentBalance || 0);
    monthlyServiceFees += Number(n.serviceFee || 0);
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
    if (n.delinquencyStatus && n.delinquencyStatus !== "current") {
      delinquentCount += 1;
    } else if (n.nextPaymentDate) {
      const days = Math.floor((now - new Date(n.nextPaymentDate).getTime()) / DAY_MS);
      if (days > 0) delinquentCount += 1;
    }
  }

  return {
    activeCount: active.length,
    outstanding,
    monthlyIncome,
    weightedRate: rateWeight > 0 ? rateWeighted / rateWeight : null,
    financed,
    averageTermMonths: termCount > 0 ? Math.round(termSum / termCount) : null,
    averageRate: rateCount > 0 ? rateSum / rateCount : null,
    delinquentCount,
    monthlyServiceFees,
    escrowCount,
  };
}
