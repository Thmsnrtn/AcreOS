/**
 * Finance's "Project P&L": what the sold properties made, this month and in
 * all, and what the best unsold ones would make at their asking price.
 *
 * Every figure is the price less what was recorded for that property
 * (saleProfit.ts). Sales are never mixed across how much is known about them: a
 * finished rehab with every cost recorded is a profit, one with a cost missing
 * is shown before that cost, and a sale with no rehab project is the price less
 * the purchase. Each figure carries its basis so the page can say which it is.
 *
 * What is not known has no figure. A property with no purchase price is counted
 * and left out (a real $0, inherited land, is stored as "0" and counts). Nothing
 * sold means no margin, not 0%. An asking price is never a sale, and a property
 * with none has nothing to show.
 *
 * Pure; browser-safe.
 */
import { recordedCents, type OutcomeDealRecord } from "./customerOutcome";
import { groupSales, saleProfit, type RehabCosts, type SaleBasis, type SaleGroup, type SaleProfit } from "./saleProfit";

interface PnlProperty {
  id: number;
  county: string | null;
  state: string | null;
  status: string | null;
  purchasePrice: string | null;
  listPrice: string | null;
  soldPrice: string | null;
  soldDate: Date | string | null;
  updatedAt: Date | string | null;
}

export interface ProjectPnl {
  /** This month's sales in dollars, by what is known of them: `monthSales[0]`. Null when none has a purchase price. */
  netMtd: number | null;
  monthSales: SaleGroup[];
  /** Null until something has sold at a known purchase price. Over `marginSales` only. */
  grossMarginPct: number | null;
  marginSales: SaleGroup | null;
  /** Sales left out of the margin because less, or more, is known of them. */
  salesOutsideMargin: number;
  salesWithoutPurchasePrice: number;
  top: Array<{ id: number; label: string; net: number; status: string; projected: boolean; basis: SaleBasis; missing: string[] }>;
}

export function projectPnl(input: {
  properties: readonly PnlProperty[];
  rehabs: ReadonlyMap<number, RehabCosts>;
  closedDeals: readonly OutcomeDealRecord[];
  soldThisMonth: (at: Date | string) => boolean;
}): ProjectPnl {
  const closing = { acquisition: new Map<number, number>(), disposition: new Map<number, number>() };
  for (const d of input.closedDeals) {
    if (d.assignedAway || (d.type !== "acquisition" && d.type !== "disposition")) continue;
    const cents = recordedCents(d.closingCosts);
    if (cents !== null && !closing[d.type].has(d.propertyId)) closing[d.type].set(d.propertyId, cents);
  }

  const sales: Array<SaleProfit & { salePriceCents: number; thisMonth: boolean }> = [];
  const unsold: ProjectPnl["top"] = [];
  let salesWithoutPurchasePrice = 0;
  let unknownThisMonth = false;

  for (const p of input.properties) {
    const rehab = input.rehabs.get(p.id);
    const soldFor = recordedCents(p.soldPrice) ?? rehab?.salePriceCents ?? null;
    // The project's own page can record the sale before the property is marked sold.
    const isSold = p.status === "sold" || (rehab?.salePriceCents ?? null) !== null;
    const soldAt = p.soldDate ?? rehab?.saleDate ?? p.updatedAt;
    const thisMonth = isSold && soldAt !== null && input.soldThisMonth(soldAt);

    const purchasePriceCents = recordedCents(p.purchasePrice) ?? rehab?.purchasePriceCents ?? null;
    if (purchasePriceCents === null) {
      if (soldFor === null) continue;
      salesWithoutPurchasePrice++;
      if (thisMonth) unknownThisMonth = true;
      continue;
    }
    const costs = {
      purchasePriceCents,
      buyClosingCents: closing.acquisition.get(p.id) ?? null,
      sellClosingCents: closing.disposition.get(p.id) ?? null,
      rehab,
    };
    if (soldFor !== null) sales.push({ ...saleProfit({ salePriceCents: soldFor, ...costs }), salePriceCents: soldFor, thisMonth });
    if (isSold) continue;
    const price = soldFor ?? recordedCents(p.listPrice);
    if (price === null || price === 0) continue;
    const { cents, basis, missing } = saleProfit({ salePriceCents: price, ...costs });
    unsold.push({
      id: p.id,
      label: [p.county, p.state].filter(Boolean).join(", ") || `Project #${p.id}`,
      net: cents / 100,
      status: p.status || "unknown",
      projected: soldFor === null,
      basis,
      missing,
    });
  }

  const monthSales = groupSales(sales.filter((s) => s.thisMonth));
  const marginSales = groupSales(sales)[0] ?? null;
  return {
    netMtd: monthSales.length > 0 ? monthSales[0].cents / 100 : unknownThisMonth ? null : 0,
    monthSales,
    grossMarginPct: marginSales && marginSales.priceCents > 0 ? Math.round((marginSales.cents / marginSales.priceCents) * 1000) / 10 : null,
    marginSales,
    salesOutsideMargin: sales.length - (marginSales?.sales ?? 0),
    salesWithoutPurchasePrice,
    top: unsold.sort((a, b) => b.net - a.net).slice(0, 3),
  };
}
