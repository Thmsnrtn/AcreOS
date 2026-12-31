/**
 * What one sale made (shared/outcomes/saleProfit.ts) and the two Finance
 * figures built on it: "Project P&L" and "Your results". Every number is worked
 * out by hand.
 *
 * The flip: bought $130,000, closing $2,600, rehab $60,000, holding $3,750,
 * selling $16,000, sold $230,000. It made $17,650; Finance said $100,000.
 */
import { describe, expect, it } from "vitest";
import { saleProfit, type RehabCosts } from "../../shared/outcomes/saleProfit";
import { projectPnl } from "../../shared/outcomes/projectPnl";
import { aggregateCustomerOutcomes, computeCustomerOutcome, type OutcomeDealRecord } from "../../shared/outcomes/customerOutcome";

const REHAB: RehabCosts = {
  salePriceCents: 23_000_000, saleDate: "2026-12-10", sellingCostsCents: 1_600_000,
  purchasePriceCents: 13_000_000, purchaseClosingCents: 260_000,
  rehabSpentCents: 6_000_000, rehabLineCount: 2,
  holdingEntriesTotalCents: 375_000, holdingEntryCount: 1,
};
const NO_CLOSING = { buyClosingCents: null, sellClosingCents: null };
const FLIP = { salePriceCents: 23_000_000, purchasePriceCents: 13_000_000, ...NO_CLOSING };

describe("saleProfit", () => {
  it("a rehab with every cost recorded: the profit", () => {
    expect(saleProfit({ ...FLIP, rehab: REHAB })).toEqual({ basis: "all_costs", cents: 1_765_000, missing: [] });
  });

  it.each([
    ["purchase closing costs", { purchaseClosingCents: null }, 2_025_000],
    ["selling costs", { sellingCostsCents: null }, 3_365_000],
    ["holding costs", { holdingEntryCount: 0, holdingEntriesTotalCents: 0 }, 2_140_000],
    ["rehab spend", { rehabLineCount: 0, rehabSpentCents: 0 }, 7_765_000],
  ])("%s not recorded: never a profit, everything else still taken off", (name, over, cents) => {
    expect(saleProfit({ ...FLIP, rehab: { ...REHAB, ...over } })).toEqual({ basis: "some_costs", cents, missing: [name] });
  });

  it("lines that were never filled in are not a rehab that cost nothing", () => {
    expect(saleProfit({ ...FLIP, rehab: { ...REHAB, rehabSpentCents: 0 } })).toMatchObject({ basis: "some_costs", missing: ["rehab spend"] });
  });

  it("$0 closing and $0 selling costs are answers", () => {
    expect(saleProfit({ ...FLIP, rehab: { ...REHAB, purchaseClosingCents: 0, sellingCostsCents: 0 } })).toEqual({ basis: "all_costs", cents: 3_625_000, missing: [] });
  });

  it("closing costs recorded on the project and on the purchase and sale come off once", () => {
    expect(saleProfit({ ...FLIP, buyClosingCents: 260_000, sellClosingCents: 400_000, rehab: REHAB }).cents).toBe(1_765_000);
  });

  it("the purchase's closing costs fill in a project that left them blank", () => {
    expect(saleProfit({ ...FLIP, buyClosingCents: 260_000, rehab: { ...REHAB, purchaseClosingCents: null } })).toEqual({ basis: "all_costs", cents: 1_765_000, missing: [] });
  });

  it("the sale's closing costs come off, but are not all that selling cost", () => {
    expect(saleProfit({ ...FLIP, sellClosingCents: 400_000, rehab: { ...REHAB, sellingCostsCents: null } })).toEqual({ basis: "some_costs", cents: 2_965_000, missing: ["selling costs"] });
  });

  it("no rehab project: the price less the purchase and the closing costs recorded", () => {
    expect(saleProfit({ ...FLIP, buyClosingCents: 100_000, sellClosingCents: 200_000, rehab: undefined })).toEqual({ basis: "price_only", cents: 9_700_000, missing: [] });
  });
});

const prop = (id: number, over: object = {}) => ({
  id, county: "Fulton", state: "GA", status: "sold", purchasePrice: "130000", listPrice: null, soldPrice: "230000", soldDate: "2026-12-10", updatedAt: null, ...over,
});
const pnl = (properties: ReturnType<typeof prop>[], rehabs: Array<[number, RehabCosts]> = [], closedDeals: OutcomeDealRecord[] = []) =>
  projectPnl({ properties, rehabs: new Map(rehabs), closedDeals, soldThisMonth: (at) => String(at).startsWith("2026-12") });
const deal = (id: number, type: string, propertyId: number, over: Partial<OutcomeDealRecord> = {}): OutcomeDealRecord =>
  ({ id, type, propertyId, acceptedAmount: null, closingCosts: null, closingDate: null, assignedAway: false, ...over });

describe("Project P&L", () => {
  it("a finished flip shows what it made, and the margin on that", () => {
    const p = pnl([prop(1)], [[1, REHAB]]);
    expect(p).toMatchObject({ netMtd: 17650, grossMarginPct: 7.7, salesOutsideMargin: 0, top: [] });
    expect(p.monthSales).toEqual([{ basis: "all_costs", sales: 1, priceCents: 23_000_000, cents: 1_765_000, missing: [] }]);
  });

  it("three kinds of sale are never added together", () => {
    const p = pnl([prop(1), prop(2), prop(3)], [[1, REHAB], [2, { ...REHAB, holdingEntryCount: 0, holdingEntriesTotalCents: 0 }]]);
    expect(p.monthSales.map((g) => [g.basis, g.sales, g.cents, g.missing])).toEqual([
      ["all_costs", 1, 1_765_000, []],
      ["some_costs", 1, 2_140_000, ["holding costs"]],
      ["price_only", 1, 10_000_000, []],
    ]);
    expect(p).toMatchObject({ netMtd: 17650, grossMarginPct: 7.7, salesOutsideMargin: 2 });
  });

  it("closing costs on the purchase and the sale come off; an assigned contract's do not", () => {
    const deals = [deal(1, "acquisition", 1, { closingCosts: "1000" }), deal(2, "disposition", 1, { closingCosts: "2000" })];
    expect(pnl([prop(1)], [], deals).netMtd).toBe(97_000);
    expect(pnl([prop(1)], [], [deal(1, "acquisition", 1, { closingCosts: "1000", assignedAway: true })]).netMtd).toBe(100_000);
  });

  it("a sale recorded on the project counts before the property is marked sold", () => {
    const p = pnl([prop(1, { status: "listed", listPrice: "250000", purchasePrice: null, soldPrice: null, soldDate: null })], [[1, REHAB]]);
    expect(p).toMatchObject({ netMtd: 17650, salesWithoutPurchasePrice: 0, top: [] });
  });

  it("an unsold rehab takes off what is recorded so far", () => {
    const open = { ...REHAB, salePriceCents: null, saleDate: null, sellingCostsCents: null };
    const p = pnl([prop(1, { status: "listed", listPrice: "250000", soldPrice: null, soldDate: null })], [[1, open]]);
    expect(p).toMatchObject({ netMtd: 0, grossMarginPct: null });
    expect(p.top).toEqual([{ id: 1, label: "Fulton, GA", net: 53_650, status: "listed", projected: true, basis: "some_costs", missing: ["selling costs"] }]);
  });

  it("a property with no asking price has no figure, not a loss of all it cost", () => {
    expect(pnl([prop(1, { status: "owned", soldPrice: null, soldDate: null })]).top).toEqual([]);
    expect(pnl([prop(1, { status: "owned", listPrice: "0", soldPrice: null, soldDate: null })]).top).toEqual([]);
  });
});

describe("Your results", () => {
  const outcome = (rehabs: Array<[number, RehabCosts]>, props: number[] = [1], sales = props.map((id) => deal(id, "disposition", id, { acceptedAmount: "230000" }))) =>
    computeCustomerOutcome({
      closedDeals: sales,
      properties: props.map((id) => ({ id, purchasePrice: "130000", soldPrice: "230000" })),
      ownerFinancedPropertyIds: [],
      rehabs: new Map(rehabs),
    });
  const PARTLY = { ...REHAB, purchaseClosingCents: null };

  it("a finished flip: the same profit the project shows", () => {
    const o = outcome([[1, REHAB]]);
    expect(o.realisedProfit).toEqual({ status: "shown", cents: 1_765_000, salesCounted: 1 });
    expect(o).toMatchObject({ beforeCosts: null, salesPriceOnly: 0 });
  });

  it("the only sale has a cost missing: no profit, the figure before it, and the cost by name", () => {
    const o = outcome([[1, PARTLY]]);
    expect(o.realisedProfit).toMatchObject({ status: "refused", propertyIds: [1], reason: expect.stringContaining("purchase closing costs") });
    expect(o.beforeCosts).toEqual({ sales: 1, cents: 2_025_000, missing: ["purchase closing costs"] });
  });

  it("beside a finished one, it stays out of the profit", () => {
    const o = outcome([[1, REHAB], [2, PARTLY]], [1, 2]);
    expect(o.realisedProfit).toEqual({ status: "shown", cents: 1_765_000, salesCounted: 1 });
    expect(o.beforeCosts).toMatchObject({ sales: 1, cents: 2_025_000 });
  });

  it("a sale with no rehab is counted as price less purchase, and says how many are", () => {
    const o = outcome([[1, REHAB]], [1, 2]);
    expect(o.realisedProfit).toEqual({ status: "shown", cents: 11_765_000, salesCounted: 2 });
    expect(o.salesPriceOnly).toBe(1);
  });

  it("a property sold twice pays for its rehab once", () => {
    const o = outcome([[1, REHAB]], [1], [deal(1, "disposition", 1, { acceptedAmount: "230000" }), deal(2, "disposition", 1, { acceptedAmount: "230000" })]);
    expect(o.realisedProfit).toMatchObject({ cents: 1_765_000 + 10_000_000, salesCounted: 2 });
  });

  it("across customers, a sale with a cost missing is counted and never summed", () => {
    const agg = aggregateCustomerOutcomes([outcome([[1, REHAB]]), outcome([[1, PARTLY]]), outcome([[1, REHAB], [2, PARTLY]], [1, 2])]);
    expect(agg).toMatchObject({ realisedProfitCents: 3_530_000, salesCounted: 2, orgsProfitShown: 2, orgsProfitRefused: 1, salesBeforeCosts: 2 });
  });
});
