import { classifyNote, summarizeNoteBook, describeExcluded, type NoteBookSummary } from "./noteBook";

/**
 * personaFinanceMetrics — pure derivations of the note personas' real
 * economics from note rows. Browser-safe: the client imports it for its own
 * tests, and `GET /api/notes/finance-figures` runs it over the WHOLE book
 * (readAllNotes) — the Finance page's capped `/api/notes` list (5,000 newest)
 * is a table, not a population to sum (DEFECT-0171).
 *
 * HONESTY CONTRACT (money surface): every figure here is computed from a
 * real stored column. Where a persona's textbook metric needs an input
 * AcreOS does not store (a note's acquisition cost basis → true IRR; a
 * cost-of-funds rate → origination spread), the function returns a
 * `null` for that field and the hero renders an explicit "not tracked
 * yet" state. We never substitute a plausible-looking number.
 */

/**
 * The columns these figures read. Structural, so a full `notes` row (server)
 * and its JSON form (client: dates as strings, decimals as strings) both fit.
 */
export interface FinanceNoteInput {
  status: string | null | undefined;
  nextPaymentDate?: string | Date | null;
  currentBalance?: string | number | null;
  monthlyPayment?: string | number | null;
  originalPrincipal?: string | number | null;
  interestRate?: string | number | null;
  termMonths?: string | number | null;
  createdAt?: string | Date | null;
  serviceFee?: string | number | null;
  taxEscrowEnabled?: boolean | null;
  taxEscrowBalance?: string | number | null;
}
type Note = FinanceNoteInput;

const num = (v: unknown): number => {
  const n = typeof v === "string" ? Number(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
};

/** YYYY-MM key in local time for a date-ish value, or null. */
function monthKey(value: unknown): string | null {
  if (!value) return null;
  const d = new Date(value as string | number | Date);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** The trailing 12 month-keys ending with the current month. */
function last12MonthKeys(now = new Date()): string[] {
  const keys: string[] = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    keys.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
  }
  return keys;
}

// ── note_originator ─────────────────────────────────────────────────────
// The lender building paper. Economics are about what they DEPLOYED into
// seller-financed notes, not what's left outstanding.
export interface OriginatorMetrics {
  notesOriginated: number; // count of all notes ever written
  capitalDeployed: number; // Σ originalPrincipal (real)
  wtdAvgRate: number | null; // principal-weighted interestRate (real)
  wtdAvgTermMonths: number | null; // principal-weighted termMonths (real)
  /** Σ originalPrincipal by createdAt month, trailing 12 months. */
  volumeByMonth: { month: string; amount: number }[];
  hasOriginationDates: boolean; // false → volume timeline is an honest empty
  /**
   * Spread vs cost of funds is intentionally null: AcreOS stores no
   * cost-of-funds rate, so origination spread cannot be computed
   * honestly. The hero renders a "not tracked yet" tile instead.
   */
  spreadVsCostOfFunds: null;
}

function computeOriginatorMetrics(notes: Note[], now = new Date()): OriginatorMetrics {
  const capitalDeployed = notes.reduce((s, n) => s + num(n.originalPrincipal), 0);
  const weightSum = notes.reduce((s, n) => s + num(n.originalPrincipal), 0);
  const wtdAvgRate =
    weightSum > 0
      ? notes.reduce((s, n) => s + num(n.interestRate) * num(n.originalPrincipal), 0) / weightSum
      : null;
  const wtdAvgTermMonths =
    weightSum > 0
      ? notes.reduce((s, n) => s + num(n.termMonths) * num(n.originalPrincipal), 0) / weightSum
      : null;

  const keys = last12MonthKeys(now);
  const byMonth = new Map<string, number>(keys.map((k) => [k, 0]));
  let anyDated = false;
  notes.forEach((n) => {
    const k = monthKey(n.createdAt);
    if (k && byMonth.has(k)) {
      byMonth.set(k, (byMonth.get(k) || 0) + num(n.originalPrincipal));
      anyDated = true;
    }
  });

  return {
    notesOriginated: notes.length,
    capitalDeployed,
    wtdAvgRate,
    wtdAvgTermMonths,
    volumeByMonth: keys.map((month) => ({ month, amount: byMonth.get(month) || 0 })),
    hasOriginationDates: anyDated,
    spreadVsCostOfFunds: null,
  };
}

// ── note_servicer ───────────────────────────────────────────────────────
// A SERVICE business — they do NOT own the notes. Their P&L is fee income
// + escrow under management + the size/health of the book they service.
export interface ServicerMetrics {
  servicedBookCount: number; // open notes serviced (real) — classifyNote standing !== "excluded"
  servicedUpb: number; // Σ currentBalance of open serviced notes (real)
  monthlyFeeIncome: number; // Σ serviceFee on open notes (real recurring)
  hasFeeSchedule: boolean; // false → fee income is honest-empty
  escrowUnderManagement: number; // Σ taxEscrowBalance where escrow enabled (real)
  escrowAccounts: number; // count of notes with escrow enabled (real)
  collectedTrailing12: number; // Σ payments routed through the book, last 12 mo (real)
  delinquencyRate: number | null; // from summary (real) — null if no active book
}

/** The servicer figures the note rows decide (the rest come from payments). */
export type ServicerBookMetrics = Omit<ServicerMetrics, "collectedTrailing12" | "delinquencyRate">;

/**
 * Founder ruling 2026-12-20, item 5: the serviced book is the OPEN notes
 * `classifyNote` names (stored "active" or "delinquent") — the population the
 * Today servicer widget and the delinquency rate count. A borrower who is
 * behind is still on the book being serviced, and still owes the fee.
 */
function servicerBookMetrics(notes: Note[], asOf: Date): ServicerBookMetrics {
  const active = notes.filter((n) => classifyNote(n, asOf).standing !== "excluded");
  const monthlyFeeIncome = active.reduce((s, n) => s + num(n.serviceFee), 0);
  const escrowNotes = notes.filter((n) => n.taxEscrowEnabled);
  return {
    servicedBookCount: active.length,
    servicedUpb: active.reduce((s, n) => s + num(n.currentBalance), 0),
    monthlyFeeIncome,
    hasFeeSchedule: active.some((n) => num(n.serviceFee) > 0),
    escrowUnderManagement: escrowNotes.reduce((s, n) => s + num(n.taxEscrowBalance), 0),
    escrowAccounts: escrowNotes.length,
  };
}

/** Joins the book half to the payment-derived half the summary endpoint reads. */
export function servicerMetricsFrom(
  book: ServicerBookMetrics,
  collectedTrailing12: number,
  delinquencyRate: number | null,
): ServicerMetrics {
  return {
    ...book,
    collectedTrailing12,
    delinquencyRate: book.servicedBookCount > 0 ? delinquencyRate : null,
  };
}

// ── note_investor ────────────────────────────────────────────────────────
// Owns secondary-market paper. Economics are about the portfolio they HOLD.
export interface InvestorMetrics {
  principalOutstanding: number; // Σ currentBalance of OPEN notes (performing + late + unknown)
  performingCount: number; // open, determinable due date, zero days past due
  delinquentCount: number; // open and late (stored delinquent OR days past due > 0)
  unknownCount: number; // open, no determinable due date — not claimed current
  activeCount: number; // open notes — the denominator of "Performing"
  lateBalance: number; // Σ currentBalance of late notes (inside principalOutstanding)
  excludedText: string | null; // what the tiles leave out, e.g. "1 paid off"
  bookYield: number | null; // principal-weighted interestRate over open notes
  forecastMonthlyInflow: number; // Σ monthlyPayment of PERFORMING notes
  /**
   * True IRR needs each note's acquisition cost basis (what the investor
   * paid for the paper on the secondary market), which AcreOS does not
   * store. Null → hero shows "not tracked yet" rather than passing the
   * coupon off as a yield-to-cost.
   */
  irr: null;
}

/**
 * Every figure comes from `summarizeNoteBook` (shared/notes/noteBook.ts) — the
 * same rule the Finance tiles and table use — so the hero cannot disagree with
 * the table beneath it. There is deliberately no server-supplied delinquent
 * count: a second source is how "Performing 2/2" sat above a table of three.
 */
function computeInvestorMetrics(notes: Note[], asOf: Date = new Date()): InvestorMetrics {
  const book = summarizeNoteBook(notes, asOf);
  const open = notes.filter((n) => classifyNote(n, asOf).standing !== "excluded");
  const bookYield =
    book.openBalance > 0
      ? open.reduce((s, n) => s + num(n.interestRate) * num(n.currentBalance), 0) / book.openBalance
      : null;
  return {
    principalOutstanding: book.openBalance,
    performingCount: book.performingCount,
    delinquentCount: book.lateCount,
    unknownCount: book.unknownCount,
    activeCount: book.openCount,
    lateBalance: book.lateBalance,
    excludedText: describeExcluded(book),
    bookYield,
    forecastMonthlyInflow: book.performingMonthly,
    irr: null,
  };
}

// ── the whole book, once ────────────────────────────────────────────────
/**
 * Every note-derived figure the Finance page shows: the four tiles and the
 * three persona heroes. `GET /api/notes/finance-figures` computes this over
 * readAllNotes(org) — the same live population as the `/api/notes` list,
 * without its 5,000-row cap — so a tile can never be a sum over the newest
 * page of the book.
 */
export interface FinanceBookFigures {
  book: NoteBookSummary;
  /** Σ originalPrincipal over OPEN notes ("Total originated" tile). */
  totalPrincipal: number;
  investor: InvestorMetrics;
  originator: OriginatorMetrics;
  servicer: ServicerBookMetrics;
}

/**
 * What `GET /api/notes/finance-figures` returns: the figures over the REAL
 * book only (founder ruling 2026-12-20, item 6 — "Try with sample data" notes
 * are not the customer's money), plus how many sample notes were left out, so
 * the tiles can say so. The sample notes stay in the notes list.
 */
export interface FinanceBookFiguresResponse extends FinanceBookFigures {
  sampleNotesExcluded: number;
}

export function financeBookFigures(notes: Note[], asOf: Date): FinanceBookFigures {
  const book = summarizeNoteBook(notes, asOf);
  const totalPrincipal = notes
    .filter((n) => classifyNote(n, asOf).standing !== "excluded")
    .reduce((s, n) => s + num(n.originalPrincipal), 0);
  return {
    book,
    totalPrincipal,
    investor: computeInvestorMetrics(notes, asOf),
    originator: computeOriginatorMetrics(notes, asOf),
    servicer: servicerBookMetrics(notes, asOf),
  };
}
