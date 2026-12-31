/**
 * Which rows count as a comparable SALE for a blind offer (DEFECT-0107/0122).
 *
 * The offer is "a quarter of the lowest comparable sale from the last 12–18
 * months". Every clause of that sentence is a rule, and each used to be
 * unenforced somewhere:
 *
 * - a SALE: USDA county averages and the synthetic estimate trend were
 *   pushed into the comp set as "comps" (DEFECT-0107);
 * - with a PRICE: a row with no positive price per acre is not a sale;
 * - DATED and RECENT: an undated or ten-year-old sale could set a mailed
 *   price, because nothing checked (DEFECT-0122).
 *
 * One rule, imported by the calculator (server/services/blindOfferCalculator.ts)
 * and by the wizard's live "lowest comp" preview, so the number the operator
 * sees while entering comps is the number the calculator will use.
 * Pure and browser-safe: no Node or server imports.
 */

/** What each offer tier pays, as a percent of the lowest comparable sale. */
export const OFFER_TIER_PCT = { aggressive: 20, standard: 25, competitive: 33 } as const;
export type OfferTierKey = keyof typeof OFFER_TIER_PCT;

/** 18 months, the outer edge of the formula's window. */
const COMP_WINDOW_DAYS = 548;

const BENCHMARK_SOURCES = new Set(["usda_nass", "estimate"]);

export type CompExclusion = "benchmark" | "no_price" | "undated" | "stale" | "future_dated";

export interface CompCandidate {
  pricePerAcre: number;
  source: string;
  saleDate?: string | null;
}

/** Null when the row counts as a comparable sale at `now`; otherwise why not. */
export function compExclusion(c: CompCandidate, now: Date): CompExclusion | null {
  if (BENCHMARK_SOURCES.has(c.source)) return "benchmark";
  if (typeof c.pricePerAcre !== "number" || !Number.isFinite(c.pricePerAcre) || c.pricePerAcre <= 0) {
    return "no_price";
  }
  const sold = c.saleDate ? Date.parse(c.saleDate) : Number.NaN;
  if (!Number.isFinite(sold)) return "undated";
  // One day of slack for a sale recorded "today" in a later time zone.
  if (sold > now.getTime() + 24 * 60 * 60 * 1000) return "future_dated";
  if (now.getTime() - sold > COMP_WINDOW_DAYS * 24 * 60 * 60 * 1000) return "stale";
  return null;
}

const EXCLUSION_LABEL: Record<CompExclusion, string> = {
  benchmark: "USDA / estimated benchmarks are not sales",
  no_price: "no positive price per acre",
  undated: "no sale date",
  stale: "sold more than 18 months ago",
  future_dated: "sale date is in the future",
};

export function describeCompExclusion(reason: CompExclusion): string {
  return EXCLUSION_LABEL[reason];
}

/** How many pulled sales the wizard lists: more than this is hard to go through on a phone. */
const MAX_PULLED_COMPS = 25;

/**
 * Which pulled sales to keep when there are more than fit.
 *
 * It used to be the 25 cheapest, so the middle price of 60 sales came out as
 * the 13th cheapest and every exit figure was too low (2026-12-30). Now: the
 * ones closest in size to the subject, or the most recent when its size isn't
 * known. The lowest sale that counts is always kept, because the offer is
 * priced from it. Rows that don't count as sales (no date) only fill space
 * left over. Returned cheapest first, the order the wizard lists them in.
 */
export function pickPulledComps<T extends CompCandidate & { acres: number }>(
  pulled: readonly T[],
  subjectAcres: number | null,
  now: Date,
): T[] {
  const byPrice = [...pulled].sort((a, b) => a.pricePerAcre - b.pricePerAcre);
  const counts = new Map(byPrice.map((c) => [c, compExclusion(c, now) === null]));
  const soldAt = (c: T) => (c.saleDate && Number.isFinite(Date.parse(c.saleDate)) ? Date.parse(c.saleDate) : 0);
  const ranked = [...byPrice].sort(
    (a, b) =>
      Number(counts.get(b)) - Number(counts.get(a)) ||
      (subjectAcres === null ? 0 : Math.abs(a.acres - subjectAcres) - Math.abs(b.acres - subjectAcres)) ||
      soldAt(b) - soldAt(a),
  );
  const lowest = byPrice.find((c) => counts.get(c));
  const kept = new Set<T>(lowest ? [lowest] : []);
  for (const c of ranked) {
    if (kept.size >= MAX_PULLED_COMPS) break;
    kept.add(c);
  }
  return byPrice.filter((c) => kept.has(c));
}
