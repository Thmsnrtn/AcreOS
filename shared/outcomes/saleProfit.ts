/**
 * What one sale made, and how much of that is known.
 *
 * Both Finance cards ("Project P&L" and "Your results") work out a sale here,
 * and a sale with a rehab project goes through the calculation the project's own
 * page uses (`realizedNet`), so the three cannot disagree about what is taken off.
 *
 * Money recorded in two places is taken off once. A rehab project's own closing
 * and selling costs are used where it has them; the closing costs typed on the
 * purchase and the sale fill in only what the project leaves blank. Payments to
 * contractors are not read here: what they were paid is already in the project's
 * "actual" figures.
 *
 * Pure; browser-safe.
 */
import { realizedNet } from "../rehab/realized";

/** What a rehab project recorded. null = not recorded, never 0. */
export interface RehabCosts {
  /** The sale recorded on the project; null until it is. */
  salePriceCents: number | null;
  /** The sale's closing date, "YYYY-MM-DD". */
  saleDate: string | null;
  sellingCostsCents: number | null;
  purchasePriceCents: number | null;
  purchaseClosingCents: number | null;
  rehabSpentCents: number;
  rehabLineCount: number;
  holdingEntriesTotalCents: number;
  holdingEntryCount: number;
}

/**
 * all_costs  — a rehab project with every cost recorded: a profit.
 * some_costs — a rehab project with something not recorded: before those costs.
 * price_only — no rehab project: the price less what was paid for it, and any
 *              closing costs recorded on the purchase and the sale.
 */
export type SaleBasis = "all_costs" | "some_costs" | "price_only";

export interface SaleProfit {
  basis: SaleBasis;
  /** The sale price less everything recorded. */
  cents: number;
  /** What is not recorded, in words. Empty unless `some_costs`. */
  missing: string[];
}

export function saleProfit(sale: {
  salePriceCents: number;
  purchasePriceCents: number;
  /** Closing costs recorded on the purchase and on the sale; null = none recorded. */
  buyClosingCents: number | null;
  sellClosingCents: number | null;
  rehab: RehabCosts | null | undefined;
}): SaleProfit {
  const { salePriceCents, purchasePriceCents, buyClosingCents, sellClosingCents, rehab } = sale;
  if (!rehab) {
    return {
      basis: "price_only",
      cents: salePriceCents - purchasePriceCents - (buyClosingCents ?? 0) - (sellClosingCents ?? 0),
      missing: [],
    };
  }
  const net = realizedNet({
    salePriceCents,
    sellingCostsCents: rehab.sellingCostsCents,
    purchasePriceCents,
    purchaseClosingCents: rehab.purchaseClosingCents ?? buyClosingCents,
    rehabSpentCents: rehab.rehabSpentCents,
    rehabLineCount: rehab.rehabLineCount,
    holdingEntriesTotalCents: rehab.holdingEntriesTotalCents,
    holdingEntryCount: rehab.holdingEntryCount,
  });
  if (net.netCents !== null) return { basis: "all_costs", cents: net.netCents, missing: [] };
  // The sale's closing costs are only part of what selling cost (there is the
  // agent too), so they come off while "selling costs" stays named as missing.
  const partOfSelling = rehab.sellingCostsCents === null ? (sellClosingCents ?? 0) : 0;
  return { basis: "some_costs", cents: net.lessRecordedCents - partOfSelling, missing: net.missing };
}

/** Sales added up without mixing what is known about them. */
export interface SaleGroup {
  basis: SaleBasis;
  sales: number;
  priceCents: number;
  cents: number;
  /** Everything not recorded on at least one of these sales. */
  missing: string[];
}

const BASIS_ORDER: readonly SaleBasis[] = ["all_costs", "some_costs", "price_only"];

/** One group per basis that has a sale in it, the best known first. */
export function groupSales(sales: ReadonlyArray<SaleProfit & { salePriceCents: number }>): SaleGroup[] {
  return BASIS_ORDER.flatMap((basis) => {
    const inGroup = sales.filter((s) => s.basis === basis);
    if (inGroup.length === 0) return [];
    return [{
      basis,
      sales: inGroup.length,
      priceCents: inGroup.reduce((sum, s) => sum + s.salePriceCents, 0),
      cents: inGroup.reduce((sum, s) => sum + s.cents, 0),
      missing: Array.from(new Set(inGroup.flatMap((s) => s.missing))),
    }];
  });
}
