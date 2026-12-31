/**
 * What a contractor's bid comes to when the total they state and the amounts
 * per category disagree. The stated total is what the customer would pay, so
 * it is what gets saved and compared; the part no category explains is said.
 */

export type BidTotalChoice = "stated" | "categories";

export type BidTotal =
  /** No stated total: the categories are all there is. */
  | { kind: "categories"; totalCents: number }
  | { kind: "match"; totalCents: number }
  /** Stated above the categories: the rest is "Other / unallocated". */
  | { kind: "unallocated"; totalCents: number; unallocatedCents: number }
  /** Stated below them: a discount or a misread amount. The customer chooses; null until they do. */
  | { kind: "below"; totalCents: number | null; overCents: number };

export function bidTotal(statedCents: number | null, categoriesCents: number, choice: BidTotalChoice | null): BidTotal {
  if (statedCents === null) return { kind: "categories", totalCents: categoriesCents };
  const gap = statedCents - categoriesCents;
  if (gap === 0) return { kind: "match", totalCents: statedCents };
  if (gap > 0) return { kind: "unallocated", totalCents: statedCents, unallocatedCents: gap };
  return {
    kind: "below",
    totalCents: choice === "stated" ? statedCents : choice === "categories" ? categoriesCents : null,
    overCents: -gap,
  };
}

interface SavedBid {
  id: string;
  totalCents: number;
  categoryBreakdown: Record<string, number> | null;
}

const pricedIn = (b: SavedBid) => Object.entries(b.categoryBreakdown ?? {}).filter(([, cents]) => cents > 0);

/** A saved bid's total less its category amounts: above 0 is unallocated, below 0 means the categories add up to more. */
export function savedBidGapCents(b: SavedBid): number {
  return b.totalCents - pricedIn(b).reduce((sum, [, cents]) => sum + cents, 0);
}

/** For each bid, the categories another bid prices and this one doesn't. Bids with nothing missing are left out. */
export function missingCategories(bids: readonly SavedBid[]): Array<{ bidId: string; missing: string[]; pricesNone: boolean }> {
  const priced = bids.map((b) => new Set(pricedIn(b).map(([category]) => category)));
  const all = Array.from(new Set(priced.flatMap((s) => Array.from(s)))).sort();
  return bids
    .map((b, i) => ({ bidId: b.id, missing: all.filter((c) => !priced[i].has(c)), pricesNone: priced[i].size === 0 }))
    .filter((b) => b.missing.length > 0);
}
