/**
 * The founder forecast reads RECORDED history and says when it has none.
 *
 * projectMRR() built its six-month "history" by projecting today's paying
 * orgs backwards by createdAt. That series can only rise — it never sees a
 * churned customer — so the growth rate, the 90% bands and the milestone
 * dates ("$10K by June, high confidence") were all read off a manufactured
 * curve, and with one rate or none it invented a "30% variance". Now the
 * history is mrr_snapshots (latest per calendar month, absent months absent)
 * and fewer than MIN_HISTORY_MONTHS_FOR_TREND recorded months means no trend.
 *
 * calculateRunway() turned an unreadable AI-spend ledger into $0 of spend
 * (understated burn, overstated runway), and the ledger_finance resolver
 * turned a failed spend read into "0.00". Both now say "not measured".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getTableName } from "drizzle-orm";

const h = vi.hoisted(() => ({
  snapshots: [] as Array<{ capturedAt: Date; mrrCents: number }>,
  payingTiers: [] as string[],
  apiUsageThrows: false,
  ledger: async (): Promise<Record<string, unknown>> => ({}),
}));

vi.mock("../../server/db", () => {
  const chain = () => {
    let table = "";
    const q: Record<string, unknown> = {};
    for (const m of ["where", "orderBy", "limit", "groupBy", "leftJoin", "innerJoin"]) q[m] = () => q;
    q.from = (t: unknown) => {
      try { table = getTableName(t as never); } catch { table = "?"; }
      return q;
    };
    q.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
      Promise.resolve()
        .then(() => {
          if (table === "mrr_snapshots") return [...h.snapshots].sort((a, b) => b.capturedAt.getTime() - a.capturedAt.getTime());
          if (table === "organizations") return h.payingTiers.map((t) => ({ subscriptionTier: t, c: h.payingTiers.length, count: h.payingTiers.length }));
          if (table === "api_usage_logs" && h.apiUsageThrows) throw new Error("api_usage_logs unreadable");
          return [];
        })
        .then(ok, bad);
    return q;
  };
  return { db: { select: () => chain(), execute: async () => ({ rows: [] }) } };
});
vi.mock("../../server/services/agentDataResolvers", () => ({
  resolveAgentData: () => h.ledger(),
}));
vi.mock("../../server/services/settings", () => ({ getSetting: async () => 0 }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { projectMRR, calculateRunway } from "../../server/services/financialForecaster";

// The contract value, pinned here rather than imported: a trend needs three
// recorded months (two month-over-month changes). Changing the forecaster's
// threshold must change this test too.
const MIN_HISTORY_MONTHS_FOR_TREND = 3;

const NOW = new Date("2026-12-18T12:00:00Z");
const at = (iso: string) => new Date(iso);

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  h.snapshots = [];
  h.payingTiers = ["pro", "pro"];
  h.apiUsageThrows = false;
  h.ledger = async () => ({ aiSpend7dDollars: "10.00" });
});
afterEach(() => vi.useRealTimers());

describe("projectMRR — history is recorded snapshots, never reconstructed", () => {
  it("with no recorded history there is no trend, no projection and no milestone date", async () => {
    const p = await projectMRR();
    expect(p.historyBasis).toBe("mrr_snapshots");
    expect(p.history).toEqual([]);
    expect(p.growthRatePct).toBeNull();
    expect(p.projections).toEqual([]);
    expect(p.trendUnavailableReason).toMatch(/Not measured/);
    expect(p.milestones.length).toBeGreaterThan(0);
    for (const m of p.milestones) {
      expect(m.estimatedDate).toBeNull();
      expect(m.confidence).toBe("not measured");
    }
  });

  it(`fewer than ${MIN_HISTORY_MONTHS_FOR_TREND} recorded months is still no trend (no invented variance)`, async () => {
    h.snapshots = [
      { capturedAt: at("2026-11-20T00:00:00Z"), mrrCents: 10_000 },
      { capturedAt: at("2026-12-17T00:00:00Z"), mrrCents: 20_000 },
    ];
    const p = await projectMRR();
    expect(p.history).toHaveLength(2);
    expect(p.growthRatePct).toBeNull();
    expect(p.projections).toEqual([]);
  });

  it("reads growth off the recorded months — the latest snapshot in each month", async () => {
    h.snapshots = [
      { capturedAt: at("2026-10-05T00:00:00Z"), mrrCents: 5_000 }, // superseded in October
      { capturedAt: at("2026-10-20T00:00:00Z"), mrrCents: 10_000 },
      { capturedAt: at("2026-11-20T00:00:00Z"), mrrCents: 20_000 },
      { capturedAt: at("2026-12-17T00:00:00Z"), mrrCents: 30_000 },
    ];
    const p = await projectMRR();
    expect(p.history).toEqual([
      { month: "2026-10", mrr: 100 },
      { month: "2026-11", mrr: 200 },
      { month: "2026-12", mrr: 300 },
    ]);
    // (200-100)/100 = 1.0, (300-200)/200 = 0.5 → mean 0.75
    expect(p.growthRatePct).toBe(75);
    expect(p.currentMRR).toBe(300); // the fresh snapshot
    expect(p.projections).toHaveLength(6);
    expect(p.trendUnavailableReason).toBeNull();
  });

  it("a shrinking recorded history reads as decline — the old backward projection could never show one", async () => {
    h.snapshots = [
      { capturedAt: at("2026-10-20T00:00:00Z"), mrrCents: 30_000 },
      { capturedAt: at("2026-11-20T00:00:00Z"), mrrCents: 20_000 },
      { capturedAt: at("2026-12-17T00:00:00Z"), mrrCents: 10_000 },
    ];
    const p = await projectMRR();
    expect(p.growthRatePct).not.toBeNull();
    expect(p.growthRatePct!).toBeLessThan(0);
    for (const m of p.milestones) expect(m.estimatedDate).toBeNull();
  });
});

describe("calculateRunway — an unreadable AI-spend ledger is not $0", () => {
  it.each([
    ["the resolver's error shape", async () => ({ resolverError: true })],
    ["a null spend (the resolver's failed read)", async () => ({ aiSpend7dDollars: null })],
    ["a rejected read", async () => { throw new Error("down"); }],
  ])("%s → burn, net burn, profitability and runway are not measured", async (_label, ledger) => {
    h.ledger = ledger as () => Promise<Record<string, unknown>>;
    const r = await calculateRunway();
    expect(r.monthlyBurn).toBeNull();
    expect(r.netBurn).toBeNull();
    expect(r.isProfitable).toBeNull();
    expect(r.runwayMonths).toBeNull();
    expect(r.recommendation).toMatch(/not measured/i);
  });

  it("a measured spend (the resolver's fixed-2 string) is counted", async () => {
    h.ledger = async () => ({ aiSpend7dDollars: "12.50" });
    const withSpend = await calculateRunway();
    h.ledger = async () => ({ aiSpend7dDollars: "0.00" });
    const zeroSpend = await calculateRunway();
    expect(withSpend.monthlyBurn).not.toBeNull();
    expect(zeroSpend.monthlyBurn).not.toBeNull();
    expect(withSpend.monthlyBurn! - zeroSpend.monthlyBurn!).toBeCloseTo(12.5 * 4.3, 6);
  });
});

describe("ledger_finance resolver — a failed spend read is null, not 0.00", () => {
  it("api_usage_logs unreadable → aiSpend7dDollars / aiSpend30dDollars null", async () => {
    const actual = await vi.importActual<typeof import("../../server/services/agentDataResolvers")>(
      "../../server/services/agentDataResolvers",
    );
    h.apiUsageThrows = true;
    const d = await actual.resolveAgentData("ledger_finance");
    expect(d.aiSpend7dDollars).toBeNull();
    expect(d.aiSpend7dCents).toBeNull();
    expect(d.aiSpend30dDollars).toBeNull();
    h.apiUsageThrows = false;
    const ok = await actual.resolveAgentData("ledger_finance");
    expect(ok.aiSpend7dDollars).toBe("0.00");
  });
});
