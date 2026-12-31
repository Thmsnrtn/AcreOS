/**
 * The customer outcome metric (W5b): deals an org has CLOSED and the profit
 * those closings REALISED — from closed-deal records only, with a label that
 * says exactly what is counted, and a refusal instead of a number when the
 * cost basis is missing.
 *
 * WHAT COUNTS
 *   Deals closed — deals whose status is a closed status
 *     (CLOSED_DEAL_STATUSES), not soft-deleted, split by side. A contract
 *     assigned to a buyer is closed but never bought: it is counted on its own.
 *   Realised profit — per property with a CLOSED DISPOSITION (a sale):
 *     sale price  = the disposition deal's accepted amount, else the
 *                   property's recorded sold price;
 *     cost basis  = the closed acquisition deal's accepted amount on the same
 *                   property, else the property's recorded purchase price;
 *     less the closing costs recorded on those two deals (missing = none
 *     recorded, and the label says how many deals had them);
 *     less what the property's rehab project recorded, by the calculation the
 *     project's own page uses (saleProfit.ts). While one of its costs is not
 *     recorded, the sale is kept out of the profit and shown beside it, with
 *     what is missing named.
 *   EXCLUDED and named: an owner-financed sale (a note exists on the
 *   property) — its profit arrives over the life of the note, so none of it is
 *   "realised" at closing; and a sale with no recorded sale price.
 *
 * REFUSAL. If ANY counted sale has no cost basis, no profit figure is shown
 * at all — a total over the sales that happen to have one would read as the
 * whole — and the refusal names how many sales need a purchase price.
 *
 * Nothing here estimates, defaults, or fills a gap. Pure; browser-safe.
 */

import { groupSales, saleProfit, type RehabCosts, type SaleProfit } from "./saleProfit";

export interface OutcomeDealRecord {
  id: number;
  type: string; // "acquisition" | "disposition"
  propertyId: number;
  acceptedAmount: string | number | null;
  closingCosts: string | number | null;
  closingDate: Date | string | null;
  /** The contract was assigned to a buyer, so the customer never took title. */
  assignedAway: boolean;
}

export interface OutcomePropertyRecord {
  id: number;
  purchasePrice: string | number | null;
  soldPrice: string | number | null;
}

export interface CustomerOutcomeInput {
  closedDeals: OutcomeDealRecord[];
  properties: OutcomePropertyRecord[];
  /** Properties carrying a seller-financed note (owner-financed sales). */
  ownerFinancedPropertyIds: ReadonlySet<number> | number[];
  /** What each property's rehab project recorded; a property with none is absent. */
  rehabs?: ReadonlyMap<number, RehabCosts>;
}

export interface CustomerOutcome {
  dealsClosed: { total: number; acquisitions: number; dispositions: number; assigned: number; other: number };
  realisedProfit:
    | { status: "shown"; cents: number; salesCounted: number }
    | { status: "refused"; reason: string; salesMissingCostBasis: number; propertyIds: number[] }
    | { status: "no_sales"; reason: string };
  /**
   * Sales of a rehab project with a cost not recorded: what they made before
   * those costs. Never part of `realisedProfit`. Null when there are none.
   */
  beforeCosts: { sales: number; cents: number; missing: string[] } | null;
  /** Counted sales with no rehab project: no repair, holding or selling cost is known for them. */
  salesPriceOnly: number;
  excluded: { ownerFinancedSales: number; salesMissingSalePrice: number };
  closingCostsRecordedOn: number;
  /** The label every surface shows with the numbers. */
  included: string;
}

/** Money as exact cents, or null when it is not recorded (never 0 for missing). */
export function recordedCents(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.round(n * 100);
}

const CUSTOMER_OUTCOME_LABEL =
  "Counted from your closed deals only. Realised profit = each closed sale's price minus that property's purchase price " +
  "and the closing costs recorded on its buy and sell deals. A sale with a rehab project also has the project's recorded rehab spend, " +
  "holding costs and selling costs taken off. For any other sale those costs are not known here, so they are not taken off. Owner-financed sales are left out (their profit arrives with the note payments). " +
  "A contract you assigned to a buyer is not a purchase or a sale, so its fee is left out too.";

export function computeCustomerOutcome(input: CustomerOutcomeInput): CustomerOutcome {
  const ownerFinanced = input.ownerFinancedPropertyIds instanceof Set
    ? input.ownerFinancedPropertyIds
    : new Set(input.ownerFinancedPropertyIds as number[]);
  const props = new Map(input.properties.map((p) => [p.id, p]));
  const acquisitions = input.closedDeals.filter((d) => d.type === "acquisition" && !d.assignedAway);
  const assigned = input.closedDeals.filter((d) => d.type === "acquisition" && d.assignedAway).length;
  const dispositions = input.closedDeals.filter((d) => d.type === "disposition");
  const acqByProperty = new Map<number, OutcomeDealRecord>();
  for (const a of acquisitions) if (!acqByProperty.has(a.propertyId)) acqByProperty.set(a.propertyId, a);

  const counted: Array<SaleProfit & { salePriceCents: number; propertyId: number }> = [];
  // One project per property: a second sale of the same property does not pay for it again.
  const rehabTakenOff = new Set<number>();
  let ownerFinancedSales = 0;
  let salesMissingSalePrice = 0;
  let closingCostsRecordedOn = 0;
  const missingBasis: number[] = [];

  for (const sale of dispositions) {
    if (ownerFinanced.has(sale.propertyId)) {
      ownerFinancedSales++;
      continue;
    }
    const prop = props.get(sale.propertyId);
    const rehab = rehabTakenOff.has(sale.propertyId) ? undefined : input.rehabs?.get(sale.propertyId);
    const salePrice = recordedCents(sale.acceptedAmount) ?? recordedCents(prop?.soldPrice) ?? rehab?.salePriceCents ?? null;
    if (salePrice === null) {
      salesMissingSalePrice++;
      continue;
    }
    const buy = acqByProperty.get(sale.propertyId);
    const basis = recordedCents(buy?.acceptedAmount) ?? recordedCents(prop?.purchasePrice) ?? rehab?.purchasePriceCents ?? null;
    if (basis === null) {
      missingBasis.push(sale.propertyId);
      continue;
    }
    const buyClosingCents = recordedCents(buy?.closingCosts);
    const sellClosingCents = recordedCents(sale.closingCosts);
    if (buyClosingCents !== null) closingCostsRecordedOn++;
    if (sellClosingCents !== null) closingCostsRecordedOn++;
    if (rehab) rehabTakenOff.add(sale.propertyId);
    counted.push({
      ...saleProfit({ salePriceCents: salePrice, purchasePriceCents: basis, buyClosingCents, sellClosingCents, rehab }),
      salePriceCents: salePrice,
      propertyId: sale.propertyId,
    });
  }
  const groups = groupSales(counted);
  const partly = groups.find((g) => g.basis === "some_costs");
  const beforeCosts = partly ? { sales: partly.sales, cents: partly.cents, missing: partly.missing } : null;
  const known = groups.filter((g) => g.basis !== "some_costs");
  const salesCounted = known.reduce((s, g) => s + g.sales, 0);
  const profitCents = known.reduce((s, g) => s + g.cents, 0);

  const dealsClosed = {
    total: input.closedDeals.length,
    acquisitions: acquisitions.length,
    dispositions: dispositions.length,
    assigned,
    other: input.closedDeals.length - acquisitions.length - dispositions.length - assigned,
  };
  const excluded = { ownerFinancedSales, salesMissingSalePrice };

  let realisedProfit: CustomerOutcome["realisedProfit"];
  if (missingBasis.length > 0) {
    realisedProfit = {
      status: "refused",
      reason: `${missingBasis.length} closed sale${missingBasis.length === 1 ? " has" : "s have"} no purchase price on record, so realised profit isn't shown. Add what you paid for ${missingBasis.length === 1 ? "that parcel" : "those parcels"}.`,
      salesMissingCostBasis: missingBasis.length,
      propertyIds: missingBasis.slice(0, 50),
    };
  } else if (salesCounted === 0 && beforeCosts) {
    const waiting = counted.filter((s) => s.basis === "some_costs").map((s) => s.propertyId);
    realisedProfit = {
      status: "refused",
      reason: `Realised profit isn't shown until these are recorded on the rehab project${beforeCosts.sales === 1 ? "" : "s"}: ${beforeCosts.missing.join(", ")}.`,
      salesMissingCostBasis: 0,
      propertyIds: waiting.slice(0, 50),
    };
  } else if (salesCounted === 0) {
    realisedProfit = {
      status: "no_sales",
      reason: dispositions.length === 0 ? "No closed sales yet — profit is realised when you sell." : "No closed sale can be counted yet (see what was left out).",
    };
  } else {
    realisedProfit = { status: "shown", cents: profitCents, salesCounted };
  }

  return { dealsClosed, realisedProfit, beforeCosts, salesPriceOnly: groups.find((g) => g.basis === "price_only")?.sales ?? 0, excluded, closingCostsRecordedOn, included: CUSTOMER_OUTCOME_LABEL };
}

export interface PlatformOutcomeAggregate {
  orgsWithAClosedDeal: number;
  dealsClosed: number;
  salesCounted: number;
  /** Sum over orgs whose profit is shown; orgs refused for a missing basis are NOT in it. */
  realisedProfitCents: number;
  orgsProfitShown: number;
  orgsProfitRefused: number;
  /** Sales of a rehab project with a cost not recorded. NOT in realisedProfitCents. */
  salesBeforeCosts: number;
  label: string;
}

/** The founder Letter's view: totals across orgs, no org identifiers. */
export function aggregateCustomerOutcomes(perOrg: CustomerOutcome[]): PlatformOutcomeAggregate {
  const withClose = perOrg.filter((o) => o.dealsClosed.total > 0);
  let profit = 0;
  let shown = 0;
  let refused = 0;
  let sales = 0;
  for (const o of withClose) {
    if (o.realisedProfit.status === "shown") {
      profit += o.realisedProfit.cents;
      sales += o.realisedProfit.salesCounted;
      shown++;
    } else if (o.realisedProfit.status === "refused") refused++;
  }
  return {
    orgsWithAClosedDeal: withClose.length,
    dealsClosed: withClose.reduce((s, o) => s + o.dealsClosed.total, 0),
    salesCounted: sales,
    realisedProfitCents: profit,
    orgsProfitShown: shown,
    orgsProfitRefused: refused,
    salesBeforeCosts: withClose.reduce((s, o) => s + (o.beforeCosts?.sales ?? 0), 0),
    label:
      "Customers' closed-deal records only, summed across organizations (no organization is named). Realised profit sums only " +
      "organizations whose every counted sale has a purchase price on record; the others are counted as refused, not as zero. A sale with a " +
      "rehab project has the project's recorded costs taken off, and is left out until all of them are recorded.",
  };
}
