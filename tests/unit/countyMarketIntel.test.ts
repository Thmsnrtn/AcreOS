/**
 * The nightly county market job (server/jobs/countyAssessorIngest.ts):
 * measured or NULL, never estimated; counties chosen from what organizations
 * put on record; one county's failure never stops the rest; and the job is
 * actually started by the scheduler production boots.
 *
 * Why each block exists:
 *  - The job priced land from a hardcoded per-county median table whenever no
 *    comps came back. "No sales => NULL" is pinned by BEHAVIOUR over the whole
 *    run (every written price field for a sales-less county is null), not by
 *    the table's name being absent — reintroducing any fallback, under any
 *    name, writes a number and goes red.
 *  - It stored the AVERAGE price per acre in `median_price_per_acre`.
 *  - It was a BullMQ worker nothing ever started. Reachability is read from
 *    the same parse the monolith-split gate uses (every registration reachable
 *    from runScheduledJobs()), so unwiring the start call goes red here.
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

vi.mock("../../server/db", () => ({ db: {}, pool: {}, withTransaction: async () => undefined, dbReplica: null }));
const budget = vi.hoisted(() => ({ reserve: { ok: false, reason: "budget_off" } as any, calls: [] as string[], result: null as any }));
vi.mock("../../server/services/providers/platformDataBudget", () => ({
  reservePlatformDataSpend: async (cents: number) => {
    budget.calls.push(`reserve:${cents}`);
    return budget.reserve;
  },
  releasePlatformDataSpend: async () => {
    budget.calls.push("release");
  },
}));
vi.mock("../../server/services/providers/provider-registry", () => ({
  providerRegistry: {
    lookup: async (_c: string, input: any, _t: string, _b: number, orgId: unknown, opts: any) => {
      budget.calls.push(`lookup:${input.type}:${orgId}:${opts?.allowProviders?.join(",")}`);
      return budget.result;
    },
  },
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import {
  computeCountyMarketStats,
  rankTargetCounties,
  runCountyMarketIntel,
  type CountySale,
  type CountyMarketStats,
} from "../../server/jobs/countyAssessorIngest";
import { schedulerPopulation } from "../helpers/monolithPopulation";
import { JOB_ROSTER } from "../../server/jobs/jobRegistry";
import { stripComments } from "../helpers/stripComments";

const NOW = new Date("2026-12-07T23:30:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
/** The sample floor the job documents (MIN_SALES_FOR_PRICE). */
const MIN_SALES_FOR_PRICE = 5;
const sale = (d: number, price: number, acres: number): CountySale => ({ saleDate: daysAgo(d), salePrice: price, acreage: acres });

describe("computeCountyMarketStats", () => {
  it("takes the MEDIAN price per acre, not the mean", () => {
    // $/acre: 1000, 1100, 1200, 1300, 50000 → median 1200, mean 10920.
    const s = computeCountyMarketStats(
      [sale(10, 10_000, 10), sale(20, 11_000, 10), sale(30, 12_000, 10), sale(40, 13_000, 10), sale(50, 500_000, 10)],
      NOW,
    );
    expect(s.status).toBe("measured");
    expect(s.medianPricePerAcre).toBe(1200);
    expect(s.sampleSize).toBe(5);
    expect(s.recentSalesCount).toBe(5);
    expect(s.salesLast90Days).toBe(5);
  });

  it("below the sample floor the price is NULL, while the observed count stays", () => {
    const s = computeCountyMarketStats([sale(10, 10_000, 10), sale(400, 9_000, 10)], NOW);
    expect(s.status).toBe("insufficient_data");
    expect(s.medianPricePerAcre).toBeNull();
    expect(s.priceChangePercent).toBeNull();
    expect(s.recentSalesCount).toBe(1);
    expect(s.sampleSize).toBe(0);
  });

  it("no sales at all is 'no_source' with every figure NULL", () => {
    expect(computeCountyMarketStats([], NOW)).toEqual({
      status: "no_source",
      medianPricePerAcre: null,
      recentSalesCount: null,
      salesLast90Days: null,
      priceChangePercent: null,
      sampleSize: 0,
      nominalTransfersExcluded: 0,
    });
  });

  it("W3.2: nominal transfers are excluded, counted, and never priced", () => {
    // $10 deed, $25/acre ranch "sale": both nominal. $2,000/acre: a sale.
    const nominal = computeCountyMarketStats([sale(1, 10, 5), sale(2, 5_000, 200), sale(3, 20_000, 10)], NOW);
    expect(nominal.nominalTransfersExcluded).toBe(2);
    expect(nominal.recentSalesCount).toBe(1);
    const arms = [1, 2, 3, 4].map((i) => sale(i * 10, 20_000, 10));
    const s = computeCountyMarketStats([...arms, sale(5, 10, 10), sale(6, 1, 1)], NOW);
    expect(s.nominalTransfersExcluded).toBe(2);
    expect(s.medianPricePerAcre).toBeNull(); // 4 arm's-length < floor, the $1 deeds do not top it up
  });

  it("the trend needs the floor in BOTH windows", () => {
    const thisYear = [1, 2, 3, 4, 5].map((i) => sale(i * 30, 22_000, 10));
    const lastYear = [1, 2, 3, 4, 5].map((i) => sale(365 + i * 30, 20_000, 10));
    const s = computeCountyMarketStats([...thisYear, ...lastYear], NOW);
    expect(s.priceChangePercent).toBeCloseTo(10, 6);
    const thin = computeCountyMarketStats([...thisYear, ...lastYear.slice(0, MIN_SALES_FOR_PRICE - 1)], NOW);
    expect(thin.priceChangePercent).toBeNull();
    expect(thin.medianPricePerAcre).toBe(2200);
  });

  it("for ANY sale set below the floor, no price and no trend come out", () => {
    // A fallback of any shape (a table, a state average, a constant) would
    // have to produce a number for one of these.
    for (let n = 0; n < MIN_SALES_FOR_PRICE; n++) {
      for (const [price, acres] of [[8_500, 40], [3_800, 5], [12_000, 80]] as const) {
        const s = computeCountyMarketStats(
          Array.from({ length: n }, (_, i) => sale(10 + i, price, acres)),
          NOW,
        );
        expect(s.medianPricePerAcre).toBeNull();
        expect(s.priceChangePercent).toBeNull();
      }
    }
  });
});

describe("county selection", () => {
  it("de-duplicates spellings, ranks by organizations, then stalest", () => {
    const ranked = rankTargetCounties(
      [
        { state: "tx", county: "Brewster County", orgId: 1 },
        { state: "TX", county: "BREWSTER", orgId: 2 },
        { state: "TX", county: "brewster", orgId: 2 },
        { state: "AZ", county: "Mohave", orgId: 3 },
        { state: "NM", county: "Catron", orgId: 4 },
        { state: "Texas", county: "Bad", orgId: 5 }, // not a state code
        { state: "TX", county: "  ", orgId: 6 },
        { state: "TX", county: "Orphan", orgId: null },
      ],
      new Map([["AZ|Mohave", new Date("2026-12-01")], ["NM|Catron", null]]),
    );
    expect(ranked).toEqual([
      { state: "TX", county: "Brewster", orgCount: 2 },
      { state: "NM", county: "Catron", orgCount: 1 },
      { state: "AZ", county: "Mohave", orgCount: 1 },
    ]);
    expect(rankTargetCounties([{ state: "FL", county: "st. lucie county", orgId: 1 }], new Map())[0].county).toBe("St. Lucie");
  });

  it("the job carries no hardcoded county list", () => {
    const src = stripComments(readFileSync(resolve(__dirname, "../../server/jobs/countyAssessorIngest.ts"), "utf8"));
    // Five or more 5-digit FIPS literals is a county table, whatever it is named.
    expect((src.match(/["']\d{5}["']/g) ?? []).length).toBeLessThan(5);
  });
});

describe("runCountyMarketIntel", () => {
  const counties = [
    { state: "TX", county: "Hudspeth", orgCount: 3 },
    { state: "AZ", county: "Mohave", orgCount: 2 },
    { state: "NM", county: "Catron", orgCount: 1 },
  ];

  it("a county with no recorded sales is written as NULLs, never estimated", async () => {
    const written: Array<{ county: string; stats: CountyMarketStats; source: string }> = [];
    const r = await runCountyMarketIntel({
      now: () => NOW,
      selectCounties: async () => counties,
      loadSales: async (_s, county) =>
        county === "Mohave" ? [1, 2, 3, 4, 5].map((i) => sale(i * 20, 9_000, 2)) : [],
      writeStats: async (_s, county, stats, source) => {
        written.push({ county, stats, source });
      },
    });
    expect(r).toMatchObject({ countiesSelected: 3, measured: 1, noSource: 2, failed: 0 });
    for (const w of written.filter((x) => x.county !== "Mohave")) {
      expect(w.stats.medianPricePerAcre, w.county).toBeNull();
      expect(w.stats.priceChangePercent, w.county).toBeNull();
      expect(w.stats.recentSalesCount, w.county).toBeNull();
    }
    expect(written.find((x) => x.county === "Mohave")!.stats.medianPricePerAcre).toBe(4500);
  });

  it("one county failing is recorded and the others still run", async () => {
    const written: string[] = [];
    const r = await runCountyMarketIntel({
      now: () => NOW,
      selectCounties: async () => counties,
      loadSales: async (_s, county) => {
        if (county === "Hudspeth") throw new Error("source down");
        return [];
      },
      writeStats: async (_s, county) => {
        written.push(county);
      },
    });
    expect(written).toEqual(["Mohave", "Catron"]);
    expect(r.failed).toBe(1);
    expect(r.failures).toEqual([{ state: "TX", county: "Hudspeth", error: "source down" }]);
  });

  it("every county failing fails the run, so job health shows it", async () => {
    await expect(
      runCountyMarketIntel({
        now: () => NOW,
        selectCounties: async () => counties,
        loadSales: async () => {
          throw new Error("db gone");
        },
        writeStats: async () => {},
      }),
    ).rejects.toThrow(/all 3 counties failed/);
  });
});

describe("the job is wired", () => {
  const sched = schedulerPopulation();

  it("its lock is reachable from runScheduledJobs() on a daily-window tick", () => {
    expect(sched.registrations).toContain("withJobLock name=county_assessor_ingest ttl=7200");
    expect(sched.registrations).toContain("trackInterval interval=3600000 locks=[county_assessor_ingest]");
    expect(sched.functions).toContain("processCountyMarketIntelJob");
  });

  it("the deadman roster knows it, daily", () => {
    const row = JOB_ROSTER.find((j) => j.name === "county_assessor_ingest");
    expect(row).toBeDefined();
    expect(row!.intervalMs).toBe(24 * 60 * 60 * 1000);
  });

  it("no BullMQ worker is left that nothing starts", () => {
    const src = stripComments(readFileSync(resolve(__dirname, "../../server/jobs/countyAssessorIngest.ts"), "utf8"));
    expect(src).not.toMatch(/from\s+["']bullmq["']/);
  });
});

describe("the Eighty Chains-funded vendor lane", () => {
  const counties = [
    { state: "TX", county: "Hudspeth", orgCount: 3 },
    { state: "AZ", county: "Mohave", orgCount: 2 },
    { state: "NM", county: "Catron", orgCount: 1 },
  ];
  const freeMohaveOnly = async (_s: string, county: string) =>
    county === "Mohave" ? [1, 2, 3, 4, 5].map((i) => sale(i * 20, 9_000, 2)) : [];

  it("is closed TODAY by the licence register, before any spend", async () => {
    // No vendorLane override: the real check runs. ATTOM is redistributable
    // "no", and county_markets is shown to every organization.
    const loadVendorSales = vi.fn();
    const r = await runCountyMarketIntel({
      now: () => NOW,
      selectCounties: async () => counties,
      loadSales: freeMohaveOnly,
      writeStats: async () => {},
      loadVendorSales,
    });
    expect(r.vendorLane).toBe("licence");
    expect(loadVendorSales).not.toHaveBeenCalled();
  });

  it("a budget refusal closes the lane for the rest of the run", async () => {
    const loadVendorSales = vi.fn(async () => ({ refused: "budget_off" as const }));
    const r = await runCountyMarketIntel({
      now: () => NOW,
      selectCounties: async () => counties,
      loadSales: freeMohaveOnly,
      writeStats: async () => {},
      vendorLane: async () => ({ open: true }),
      loadVendorSales,
    });
    expect(loadVendorSales).toHaveBeenCalledTimes(1);
    expect(r).toMatchObject({ vendorLane: "budget_off", vendorLookups: 0, noSource: 2, measured: 1 });
  });

  it("when open, it runs only for counties the free source could not measure, and says so", async () => {
    const asked: string[] = [];
    const written: Record<string, { source: string; median: number | null }> = {};
    const r = await runCountyMarketIntel({
      now: () => NOW,
      selectCounties: async () => counties,
      loadSales: freeMohaveOnly,
      writeStats: async (_s, county, stats, source) => {
        written[county] = { source, median: stats.medianPricePerAcre };
      },
      vendorLane: async () => ({ open: true }),
      loadVendorSales: async (_s, county) => {
        asked.push(county);
        return { sales: county === "Hudspeth" ? [1, 2, 3, 4, 5].map((i) => sale(i * 10, 30_000, 40)) : [] };
      },
    });
    expect(asked).toEqual(["Hudspeth", "Catron"]);
    expect(written).toEqual({
      Hudspeth: { source: "attom_licensed", median: 750 },
      Mohave: { source: "owned_public_record", median: 4500 },
      Catron: { source: "owned_public_record", median: null },
    });
    expect(r.vendorLookups).toBe(2);
  });
});

describe("the vendor lane's own lookup (default loadVendorSales)", () => {
  const one = async () => [{ state: "TX", county: "Hudspeth", orgCount: 1 }];
  const run = () =>
    runCountyMarketIntel({
      now: () => NOW,
      selectCounties: one,
      loadSales: async () => [],
      writeStats: async () => {},
      vendorLane: async () => ({ open: true }),
    });

  it("no budget reservation, no vendor call", async () => {
    budget.calls.length = 0;
    budget.reserve = { ok: false, reason: "budget_exhausted" };
    expect((await run()).vendorLane).toBe("budget_exhausted");
    expect(budget.calls).toEqual(["reserve:20"]);
  });

  it("reserved: the registry (ATTOM only, no org) is called; a lookup that billed nothing is released", async () => {
    budget.calls.length = 0;
    budget.reserve = { ok: true, cents: 20, monthKey: "2026-12", spentCents: 20, budgetCents: 100 };
    budget.result = null;
    await run();
    expect(budget.calls).toEqual(["reserve:20", "lookup:county:undefined:attom", "release"]);
  });

  it("a billed lookup keeps its reservation", async () => {
    budget.calls.length = 0;
    budget.result = { data: [], cached: false, costCents: 20 };
    await run();
    expect(budget.calls).toEqual(["reserve:20", "lookup:county:undefined:attom"]);
  });
});
