/**
 * T121 — Tax Optimizer Unit Tests
 *
 * Tests pure tax calculation logic: capital gains classification,
 * NIIT threshold, holding period detection, and recommendation triggers.
 */

import { describe, it, expect, vi } from "vitest";

import { getTableName, type Table } from "drizzle-orm";

// ── Mock dependencies before importing ───────────────────────────────────────
// 2026-12-30: the holding-period, recommendation and gain tests below used to
// check copies of the service's rules written in this file. They now call the
// service, over these rows. The WHERE clauses are held by
// taxPageStatesOnlyKnownGains.realdb.test.ts.
const h = vi.hoisted(() => ({ rows: {} as Record<string, unknown[]> }));
vi.mock("../../server/db", () => ({
  db: {
    select: (fields?: object) => ({
      from: (table: Table) => ({
        // The one read that asks for ids alone is the sample-parcel list.
        where: async () => (fields && Object.keys(fields).join() === "id" ? [] : h.rows[getTableName(table)] ?? []),
      }),
    }),
  },
}));
vi.mock("../../server/services/aiRouter", () => ({ generateWithAutoRouting: vi.fn() }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { getEntityTaxFlags, taxOptimizerService } from "../../server/services/taxOptimizer";

/** A sale still open, due to close in the one year the tables cover. */
function saleOf(over: { price?: string; cost?: string | null; boughtOn?: string | null; closesOn?: string; status?: string; deal?: object } = {}) {
  const day = (d: string) => new Date(`${d}T00:00:00Z`);
  const boughtOn = over.boughtOn === undefined ? "2020-01-15" : over.boughtOn;
  h.rows = {
    organizations: [{ settings: {}, timezone: "UTC" }],
    deals: [{
      id: 1, propertyId: 5, type: "disposition", status: over.status ?? "in_escrow", dealBook: null, offerAmount: null,
      acceptedAmount: over.price ?? "150000", closingDate: day(over.closesOn ?? "2024-06-15"), closingCosts: null, analysisResults: null, ...over.deal,
    }],
    properties: [{ id: 5, status: "owned", parentParcelId: null, address: "1 Mesa Rd", purchasePrice: over.cost === undefined ? "80000" : over.cost, purchaseDate: boughtOn ? day(boughtOn) : null }],
  };
  return taxOptimizerService.estimateDealTax(7, 1);
}

// ── Tests ─────────────────────────────────────────────────────────────────────

// 2026-12-30: these used to check a copy of the 2024 brackets kept in this
// file. The page has never used brackets, so they now ask the service itself.
describe.each([2024, 2025, 2026, 2027])("the flat federal rates, tax year %i", (year) => {
  const closesOn = `${year}-06-15`;
  const longAgo = `${year - 3}-01-10`;
  const thisYear = `${year}-01-10`;

  it("a long-term gain is estimated at 15% and a short-term one at 24%", async () => {
    expect(await saleOf({ price: "180000", cost: "80000", boughtOn: longAgo, closesOn })).toMatchObject({ gain: 100_000, isLongTerm: true, estimatedFederalTax: 15_000, estimatedNIIT: 0, total: 15_000 });
    expect(await saleOf({ price: "130000", cost: "80000", boughtOn: thisYear, closesOn })).toMatchObject({ gain: 50_000, isLongTerm: false, estimatedFederalTax: 12_000, estimatedNIIT: 0, total: 12_000 });
  });

  it("NIIT is 3.8% of the gain above $200,000, and nothing at it", async () => {
    expect((await saleOf({ price: "280000", cost: "80000", boughtOn: longAgo, closesOn })).estimatedNIIT).toBe(0);
    const big = await saleOf({ price: "380000", cost: "80000", boughtOn: longAgo, closesOn });
    expect(big.estimatedNIIT).toBeCloseTo(3_800, 2);
    expect(big.total).toBeCloseTo(48_800, 2);
  });

  it("no gain and a loss owe nothing", async () => {
    expect((await saleOf({ price: "80000", cost: "80000", boughtOn: longAgo, closesOn })).total).toBe(0);
    expect((await saleOf({ price: "70000", cost: "80000", boughtOn: longAgo, closesOn })).total).toBe(0);
  });
});

describe("Holding Period Classification", () => {
  // 2026-12-30: "more than 365 days" called a sale on the anniversary long-term
  // whenever a February 29 fell in between. The rule is more than one year.
  it.each([
    ["a common year", "2024-03-10", "2025-03-11"],
    ["a year with February 29 in it", "2023-03-01", "2024-03-02"],
    ["bought on February 29", "2024-02-29", "2025-03-01"],
    ["bought on February 28 before a leap day", "2023-02-28", "2024-03-01"],
    ["bought on February 28 of a leap year", "2024-02-28", "2025-03-01"],
    ["bought on December 31", "2024-12-31", "2026-01-01"],
  ])("long-term starts the day after the anniversary: %s", async (_name, boughtOn, from) => {
    const dayBefore = new Date(Date.parse(from) - 86_400_000).toISOString().slice(0, 10);
    expect((await saleOf({ boughtOn, closesOn: dayBefore })).isLongTerm).toBe(false);
    expect((await saleOf({ boughtOn, closesOn: from })).isLongTerm).toBe(true);
  });

  it("the anniversary is short-term and the next day is long-term, to the closing date", async () => {
    expect((await saleOf({ boughtOn: "2023-03-01", closesOn: "2024-03-01" })).isLongTerm).toBe(false);
    expect((await saleOf({ boughtOn: "2023-03-01", closesOn: "2024-03-02" })).isLongTerm).toBe(true);
  });

  it("with no purchase date the term and the tax are not known, never short-term", async () => {
    const e = await saleOf({ boughtOn: null });
    expect(e).toMatchObject({ gain: 70_000, isLongTerm: null, estimatedFederalTax: null, total: null });
    expect(e.notKnown.join(" ")).toMatch(/purchase date on the property/);
  });
});

describe("Tax Recommendations", () => {
  // 2026-12-30: the wording changed because the old text promised a result.
  it("a 1031 exchange is raised only while the sale is open, with its conditions", async () => {
    const open = (await saleOf()).recommendations.join(" ");
    expect(open).toMatch(/1031/);
    expect(open).toMatch(/before the sale closes/);
    expect(open).toMatch(/held for resale doesn't qualify/);
    expect((await saleOf({ status: "closed" })).recommendations).toEqual([]);
  });

  it("payments over time are raised for a gain over $100k", async () => {
    expect((await saleOf({ price: "200000" })).recommendations.join(" ")).toMatch(/as the payments come in/);
    expect((await saleOf()).recommendations.join(" ")).not.toMatch(/as the payments come in/);
  });

  it("names the day the gain turns long-term when the sale is close to it, and only then", async () => {
    const near = await saleOf({ boughtOn: "2023-07-01", closesOn: "2024-06-15" });
    expect(near.recommendations).toEqual(["The gain is long-term only if the sale closes on or after 2024-07-02"]);
    expect((await saleOf({ boughtOn: "2024-01-01" })).recommendations).toEqual([]);
  });

  it("promises no tax result", async () => {
    const all = (await saleOf({ price: "900000" })).recommendations.join(" ");
    expect(all).not.toMatch(/\b(reduce|eliminate|save|defer taxes)\b/i);
  });

  it("returns no recommendations for small short-term gain", async () => {
    expect((await saleOf({ price: "85000", boughtOn: "2024-03-01" })).recommendations).toEqual([]);
  });
});

describe("Adjusted Basis Calculation", () => {
  it("subtracts the price paid, the closing costs and the improvement costs", async () => {
    const e = await saleOf({ deal: { closingCosts: "3000", analysisResults: { improvementCosts: 5000, purchasePrice: 1 } } });
    expect(e.gain).toBe(62_000);
    expect(e.estimatedFederalTax).toBeCloseTo(62_000 * 0.15, 6);
  });

  it("produces a loss when basis exceeds sale price, and no tax", async () => {
    expect(await saleOf({ price: "50000", cost: "75000" })).toMatchObject({ gain: -25_000, total: 0 });
  });

  it.each([null, "0", ""])("a purchase price of %j is not a cost of $0", async (cost) => {
    const e = await saleOf({ cost });
    expect(e).toMatchObject({ gain: null, estimatedFederalTax: null, estimatedNIIT: null, total: null });
    expect(e.notKnown.join(" ")).toMatch(/purchase price on the property/);
  });

  it("a purchase has no gain to estimate", async () => {
    await expect(saleOf({ deal: { type: "acquisition" } })).rejects.toMatchObject({ reason: "not_a_sale" });
  });

  it("a closed deal's offer is not its sale price; an open deal's stands in for one", async () => {
    const offerOnly = { acceptedAmount: null, offerAmount: "100000" };
    expect((await saleOf({ status: "closed", deal: offerOnly })).gain).toBeNull();
    expect((await saleOf({ deal: offerOnly })).gain).toBe(20_000);
  });
});

describe("who holds the property", () => {
  it("reads IRA and LLC as words, not as letters inside a name", () => {
    expect(getEntityTaxFlags("Miranda Farms")).toEqual([]);
    expect(getEntityTaxFlags("Smith IRA LLC")).toHaveLength(2);
    expect(getEntityTaxFlags("Jones SDIRA")).toHaveLength(1);
  });
});
