/**
 * The portfolio optimizer's own arithmetic (T124, rewritten 2026-12-30).
 *
 * This file used to test copies of the formulas, fed growth as a fraction
 * (0.08) while production used a percent (5). It stayed green while the page
 * grew every portfolio 500% a year. The real class runs here; only the
 * database is faked. optimizerHonestFigures.realdb.test.tsx takes a real owned
 * property through to the screen.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ saved: [] as Record<string, any>[], runs: [] as unknown[] }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/utils/orgToday", () => ({ orgTodayIso: async () => "2026-12-30" }));
vi.mock("../../server/db", () => ({
  db: {
    insert: () => ({ values: (v: Record<string, any>) => { h.saved.push(v); return { returning: async () => [{ id: 9 }] }; } }),
    query: { portfolioSimulations: { findMany: async () => h.runs } },
  },
}));

import { portfolioOptimizer } from "../../server/services/portfolioOptimizer";

type PropertyHolding = Awaited<ReturnType<typeof portfolioOptimizer.getPortfolioHoldings>>[number];

let nextId = 1;
const holding = (over: Partial<PropertyHolding> = {}): PropertyHolding => ({
  propertyId: String(nextId++), address: "", county: "Navajo", state: "AZ", zoning: "AG-1",
  acres: 10, currentValue: 50_000, valueSource: "market_value", ...over,
});
const unknown = { currentValue: null, valueSource: null } as const;

beforeEach(() => { h.saved = []; h.runs = []; vi.restoreAllMocks(); });

describe("the simulation", () => {
  it("with no swing, grows by exactly the stated percent each year", async () => {
    // Box-Muller with u2 = 0.25 gives a swing of zero.
    vi.spyOn(Math, "random").mockReturnValue(0.25);
    const r = await portfolioOptimizer.runMonteCarloSimulation(7, [holding()], 5, 100);
    expect(r.timeline.map((t) => Math.round(t.values.p50))).toEqual([50_000, 52_500, 55_125, 57_881, 60_775, 63_814]);
    expect(r.scenarios.base.roi).toBeCloseTo(27.63, 1);
  });

  it("over real random runs the middle stays near 5% a year and the swing near 7.5", async () => {
    const r = await portfolioOptimizer.runMonteCarloSimulation(7, [holding()], 1, 10_000);
    expect(r.scenarios.base.roi).toBeGreaterThan(4);
    expect(r.scenarios.base.roi).toBeLessThan(6);
    // One in ten either side of a normal spread is 1.28 swings: about 9.6 points.
    expect(r.scenarios.optimistic.roi - r.scenarios.base.roi).toBeGreaterThan(8.6);
    expect(r.scenarios.optimistic.roi - r.scenarios.base.roi).toBeLessThan(10.6);
    expect(r.scenarios.base.roi - r.scenarios.pessimistic.roi).toBeGreaterThan(8.6);
    expect(r.scenarios.base.roi - r.scenarios.pessimistic.roi).toBeLessThan(10.6);
  });

  it("starts from the properties with a value and leaves the others out", async () => {
    const r = await portfolioOptimizer.runMonteCarloSimulation(7, [holding(), holding(unknown), holding({ currentValue: 30_000 })], 3, 100);
    expect(r.timeline[0].values.p50).toBe(80_000);
  });

  it("saves the assumptions it used, and none of the figures it no longer states", async () => {
    await portfolioOptimizer.runMonteCarloSimulation(7, [holding()], 5, 100);
    expect(h.saved).toHaveLength(1);
    expect(h.saved[0].assumptions).toEqual({ appreciationRate: { min: 5, max: 5, likely: 5 }, marketVolatility: 7.5 });
    expect(Object.keys(h.saved[0].results).sort()).toEqual(["portfolioValue", "scenarios", "timeline", "totalReturn"]);
  });

  it("shows no saved run that did not record its growth rate", async () => {
    const old = [{ id: 1, assumptions: { marketVolatility: 0.075 } }, { id: 2, assumptions: null }];
    const now = { id: 3, assumptions: { appreciationRate: { min: 5, max: 5, likely: 5 }, marketVolatility: 7.5 } };
    h.runs = [now, ...old];
    expect(await portfolioOptimizer.getSimulations(7)).toEqual({ simulations: [now], hasOldRuns: true });
    h.runs = old;
    expect(await portfolioOptimizer.getSimulations(7)).toEqual({ simulations: [], hasOldRuns: true });
    h.runs = [now];
    expect(await portfolioOptimizer.getSimulations(7)).toEqual({ simulations: [now], hasOldRuns: false });
  });
});

describe("the totals", () => {
  it("adds up what is recorded and counts what is not", () => {
    expect(portfolioOptimizer.calculatePortfolioMetrics([
      holding({ currentValue: 120_000, acres: 50 }),
      holding({ currentValue: 30_000, valueSource: "purchase_price", acres: null }),
      holding({ ...unknown, acres: 100 }),
    ])).toEqual({
      totalValue: 150_000, totalProperties: 3, propertiesWithoutValue: 1, propertiesAtPurchasePrice: 1,
      totalAcres: 150, propertiesWithoutAcres: 1,
    });
  });

  it("a total nobody can know is null, not $0", () => {
    expect(portfolioOptimizer.calculatePortfolioMetrics([holding(unknown)]).totalValue).toBeNull();
  });
});

describe("how the value is spread", () => {
  const spread = (holdings: PropertyHolding[]) => portfolioOptimizer.analyzeDiversification(holdings)!;

  it("shares add up by state, on value and not on count", () => {
    const d = spread([holding({ currentValue: 100_000, state: "TX" }), holding({ currentValue: 100_000, state: "TX" }), holding({ currentValue: 600_000, state: "FL" })]);
    expect(d.byState.map((s) => [s.state, s.percentage])).toEqual([["FL", 75], ["TX", 25]]);
    expect(d.topRisks).toContain("75% of the value is in FL");
  });

  it("one property scores 0, and spreading out scores higher", () => {
    expect(spread([holding()]).concentrationScore).toBeCloseTo(0, 5);
    const four = ["AZ", "NM", "TX", "FL"].map((state, i) => holding({ state, zoning: ["Ag", "Res", "Commercial", "Timber"][i], acres: [1, 10, 30, 70][i] }));
    expect(spread(four).concentrationScore).toBeCloseTo(75, 5);
  });

  it("nothing with a value has no spread to report", () => {
    expect(portfolioOptimizer.analyzeDiversification([holding(unknown)])).toBeNull();
    expect(portfolioOptimizer.analyzeDiversification([])).toBeNull();
  });

  it("a type or size nobody recorded is said, not scored and not called a concentration", () => {
    const d = spread([holding({ zoning: null, acres: null }), holding({ zoning: " ", acres: null, state: "NM" })]);
    expect(d.byPropertyType).toEqual([{ type: "Not recorded", value: 100_000, percentage: 100 }]);
    expect(d.byAcreSize).toEqual([{ range: "Not recorded", value: 100_000, percentage: 100 }]);
    expect(d.notScored).toEqual(["type", "size"]);
    // State and county are split in half; an unscored dimension would drag this down.
    expect(d.concentrationScore).toBeCloseTo(50, 5);
    expect(d.topRisks.join(" ")).not.toContain("Not recorded");
  });

  it.each([
    ["Forest Conservation", "Timberland"], ["Agricultural", "Agricultural"], ["AG-1", "Agricultural"],
    ["Residential", "Residential"], ["RES", "Residential"], ["Commercial", "Commercial"], ["Industrial", "Industrial"],
    ["Village Reserve", "Village Reserve"], ["R1-6", "R1-6"],
  ])("zoning %s reads as %s", (zoning, type) => {
    expect(spread([holding({ zoning })]).byPropertyType[0].type).toBe(type);
  });
});
