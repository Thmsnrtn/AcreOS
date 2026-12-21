/**
 * The lead-quality tiers and the follow-up overdue rule: one definition for
 * the score badge on each row and the book-wide distribution above the list.
 *
 * The distribution used to be computed in the browser from the rows on the
 * current page (25 by default) and labelled "{n} total", so a 3,000-lead book
 * read "25 total" and its tier mix and overdue count described one page. The
 * server now counts the whole book in SQL (`server/storage/leadQualityFigures.ts`)
 * from these same floors, over the score `leadRepo.computedScoreSql` mirrors.
 */

export type LeadQualityTier = "A" | "B" | "C" | "D";

/** Lowest score in each tier; anything under C's floor is D. */
export const LEAD_QUALITY_TIER_FLOORS = { A: 80, B: 60, C: 40 } as const;

export function leadQualityTierOf(score: number): LeadQualityTier {
  if (score >= LEAD_QUALITY_TIER_FLOORS.A) return "A";
  if (score >= LEAD_QUALITY_TIER_FLOORS.B) return "B";
  if (score >= LEAD_QUALITY_TIER_FLOORS.C) return "C";
  return "D";
}

/**
 * A lead is overdue for follow-up when more than this many whole days have
 * passed since its last contact, or since it was created if it was never
 * contacted.
 */
export const FOLLOW_UP_OVERDUE_AFTER_DAYS = 7;

export interface LeadQualityDistribution {
  /** Every live lead the caller may see (assigned-only callers: their own). */
  total: number;
  tiers: Record<LeadQualityTier, number>;
  overdue: number;
}
