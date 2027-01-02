/**
 * The blind-offer figures a customer decides on (2026-12-30): the middle sale
 * price, which county sales are kept, the break-even price, and the two exits
 * on the same costs. Real calculator, real engine, real route; only ATTOM and
 * USDA are faked. Expected figures were worked out by hand from the cost rules
 * (2% to buy, 0.5% of the sale price a month for 2 months, 8% to resell).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const h = vi.hoisted(() => ({ sales: [] as unknown[] }));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/services/countyLandSales", () => ({
  fetchCountyLandSalesForOrg: async () => ({ status: "ok", sales: h.sales, byok: true, costCents: 0 }),
}));
vi.mock("../../server/services/usdaNassService", () => ({ getCachedCountySnapshot: async () => null, getCachedLandTrend: async () => null }));
vi.mock("../../server/utils/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import dataIntelRouter from "../../server/routes-data-intelligence";
import { analyzeComps, calculateBlindOffer, type BlindOfferInput, type BlindOfferOutcome } from "../../server/services/blindOfferCalculator";
import { landDealEngineInputs, PLATFORM_LAND_DEFAULTS } from "../../server/services/landDealDefaults";
import { computeScenario } from "../../shared/economics/scenario";
import { computeLandDeal } from "../../shared/calculators/landDeal";
import { requestMapBlindOffer } from "../../client/src/pages/maps-blind-offer";

const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10);
const comp = (pricePerAcre: number) => ({ pricePerAcre, acres: 10, totalPrice: pricePerAcre * 10, source: "county_records", saleDate: daysAgo(30) });

async function report(prices: number[], over: Partial<BlindOfferInput> = {}) {
  const r = await calculateBlindOffer({ state: "AZ", county: "Mohave", targetAcres: 10, comps: prices.map(comp), ...over });
  if (r.status !== "ok") throw new Error(r.status);
  return r;
}

describe("the middle sale price", () => {
  it("of an even count is the average of the middle two", () => {
    expect(analyzeComps([2000, 5000].map(comp)).medianSalePerAcre).toBe(3500);
    expect(analyzeComps([9000, 1000, 4000, 2000].map(comp)).medianSalePerAcre).toBe(3000);
    expect(analyzeComps([9000, 1000, 4000].map(comp)).medianSalePerAcre).toBe(4000);
  });

  it("two sales of $2,000 and $5,000 an acre price the exit at $35,000, not $50,000", async () => {
    const { cashFlipScenario: cf, recommendedOfferTotal } = await report([2000, 5000]);
    expect(recommendedOfferTotal).toBe(5000);
    expect(cf).toMatchObject({ salePrice: 35_000, netProfit: 26_750, roi: 491 });
  });
});

describe("the break-even price", () => {
  it("lets the percentage costs fall with the price", async () => {
    // $2,500 + 2% to buy = $2,550, over the 91% left after holding and resale.
    const { cashFlipScenario: cf } = await report([1000, 2000, 3000]);
    expect(cf.salePrice).toBe(20_000);
    expect(cf.breakevenSale).toBe(2802);
    const sold = computeLandDeal(landDealEngineInputs(2500, 2550 / 0.91, PLATFORM_LAND_DEFAULTS));
    expect(Math.abs(sold.profitCents)).toBeLessThanOrEqual(3);
  });

  it("is the one kept with a recorded decision", () => {
    const frozen = computeScenario({
      subjectType: "property", subjectId: 1, label: "t", engineId: "land_deal", assumptions: [],
      inputs: { ...landDealEngineInputs(2500, 20_000, PLATFORM_LAND_DEFAULTS) },
    });
    expect(frozen.metrics.find((m) => m.id === "breakeven_sale")!.value).toBe(280_220);
  });

  it("is not a number when the costs take the whole price", async () => {
    const { cashFlipScenario: cf } = await report([1000, 2000, 3000], { landDealDefaults: { dispositionCostPct: 99 } });
    expect(cf.breakevenSale).toBeNull();
    const over = await report([1000, 2000, 3000], { landDealDefaults: { dispositionCostPct: 99.9 } });
    expect(over.cashFlipScenario.breakevenSale).toBeNull();
  });

  it("leaves typed costs fixed, as the public calculator has them", () => {
    const out = computeLandDeal({ purchaseCents: 250_000, closingAtBuyCents: 5_000, holdingPerMonthCents: 10_000, holdMonths: 2, marketingCents: 0, salePriceCents: 2_000_000, closingAtSaleCents: 160_000 });
    expect(out.breakevenSaleCents).toBe(435_000);
  });
});

describe("the two exits", () => {
  it("are both returns on every cost", async () => {
    // In: $5,000 + $100 to buy + $200.20 to hold. 9% over 84 months on $17,022.
    const r = await report([2000, 2001, 2002, 2003, 2004]);
    expect(r.cashFlipScenario).toMatchObject({ salePrice: 20_020, netProfit: 13_118, roi: 248 });
    expect(r.ownerFinanceScenario).toMatchObject({ salePrice: 22_022, monthlyPayment: 274, netProfit: 20_943, roi: 395 });
  });

  it("are compared without naming a winner, on the hold that was used", async () => {
    const text = (await report([2000, 2001, 2002, 2003, 2004])).exitComparison;
    expect(text).toContain("Cash flip: $13,118 profit after costs (248% of what you put in), if the land sells for $20,020 after 60 days.");
    expect(text).toContain("Owner financing: $20,943 profit after costs (395% of what you put in), if it sells for $22,022 and the buyer makes every payment over 7 years.");
    expect(text).not.toMatch(/recommend/i);
    const slow = await report([2000], { landDealDefaults: { holdMonths: 5 } });
    expect(slow.exitComparison).toContain("after 150 days");
  });

  it("say a loss is a loss", async () => {
    const r = await report([100, 100], { landDealDefaults: { dispositionCostPct: 90 } });
    expect(r.cashFlipScenario.netProfit).toBeLessThan(0);
    expect(r.exitComparison).toMatch(/^Cash flip: \$\d+ loss after costs/);
  });

  it("come for each tier, and the top level is the recommended one", async () => {
    const r = await report([2000]);
    const offers = Object.fromEntries(Object.entries(r.exitsByTier).map(([k, e]) => [k, e.letterVariables.offerAmount]));
    expect(offers).toEqual({ aggressive: 4000, standard: 5000, competitive: 6600 });
    // $20,000 less 8%, less the offer + 2%, less $200 to hold.
    expect(Object.values(r.exitsByTier).map((e) => e.cashFlipScenario.netProfit)).toEqual([14_120, 13_100, 11_468]);
    expect(r.exitsByTier[r.recommendedTier].cashFlipScenario).toEqual(r.cashFlipScenario);
    expect(r.letterVariables.offerAmount).toBe(r.recommendedOfferTotal);
  });
});

describe("GET /county-comps keeps 25", () => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { Object.assign(req, { organization: { id: 1 }, user: { id: "u" } }); next(); });
  app.use("/api/data-intel", dataIntelRouter);
  const sale = (pricePerAcre: number, acreage: number, days: number | null) => ({ apn: "", address: "", pricePerAcre, acreage, salePrice: pricePerAcre * acreage, saleDate: days === null ? "" : daysAgo(days) });
  const pull = async (acres: number) => (await request(app).get(`/api/data-intel/county-comps?state=AZ&county=Mohave&acres=${acres}`)).body;
  const ppa = (body: { comps: Array<{ pricePerAcre: number }> }) => body.comps.map((c) => c.pricePerAcre);

  beforeEach(() => {
    // 60 sales: the cheapest is the least like the subject and the oldest, and
    // price rises with likeness, so "the 25 cheapest" would be the 25 worst.
    h.sales = Array.from({ length: 60 }, (_, i) => sale(1000 + i * 100, 14 - (i * 4) / 60, 400 - i * 5));
  });

  it("closest in size to the subject, with the lowest price, out of the number found", async () => {
    const body = await pull(10);
    expect(body).toMatchObject({ compCount: 25, salesFound: 60 });
    expect(ppa(body)).toEqual([1000, ...Array.from({ length: 24 }, (_, i) => 4600 + i * 100)]);
  });

  it("size decides, not how recent the sale is", async () => {
    // The closest in size are the oldest here.
    h.sales = Array.from({ length: 60 }, (_, i) => sale(1000 + i * 100, 14 - (i * 4) / 60, 100 + i * 5));
    expect(ppa(await pull(10))).toEqual([1000, ...Array.from({ length: 24 }, (_, i) => 4600 + i * 100)]);
  });

  it("the most recent when the size isn't known", async () => {
    h.sales = (h.sales as ReturnType<typeof sale>[]).map((s, i) => ({ ...s, acreage: 10 + i }));
    expect(ppa(await pull(0))).toEqual([1000, ...Array.from({ length: 24 }, (_, i) => 4600 + i * 100)]);
  });

  it("a sale with no date never takes a dated one's place, or the lowest's", async () => {
    h.sales = [...h.sales, ...Array.from({ length: 30 }, (_, i) => sale(10 + i, 10, null))];
    const body = await pull(10);
    expect(body.salesFound).toBe(90);
    expect(ppa(body)[0]).toBe(1000);
    expect(body.comps.every((c: { saleDate?: string }) => c.saleDate)).toBe(true);
  });

  it("all of them when they fit", async () => {
    h.sales = h.sales.slice(0, 7);
    expect(await pull(10)).toMatchObject({ compCount: 7, salesFound: 7 });
  });

  it("the map's offer is still a quarter of the lowest sale", async () => {
    const viaRoute = (async (url: string, init?: RequestInit) => {
      const res = init?.method === "POST"
        ? await request(app).post(url).send(JSON.parse(String(init.body)))
        : await request(app).get(url);
      return new Response(JSON.stringify(res.body), { status: res.status });
    }) as unknown as typeof fetch;
    const offer = await requestMapBlindOffer<BlindOfferOutcome>({ state: "AZ", county: "Mohave", targetAcres: 10, propertyId: 0 }, viaRoute);
    expect(offer).toMatchObject({ status: "ok", recommendedOfferTotal: 2500, compAnalysis: { lowestSalePerAcre: 1000 } });
  });
});
