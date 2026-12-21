/**
 * Behaviour: every founder reader of AcreOS MRR returns liveMrrDetail()'s
 * figure, labelled, and "not measured" (null) when it cannot be read — never 0.
 *
 * The static half (each reader calls the imported liveMrrDetail(); no server
 * SQL names the non-existent organizations.monthly_price_cents; MRR at risk is
 * never a literal 0; forge consumers read only keys the resolver returns)
 * lives in founderMrrIsNeverNotePayments.test.ts. This file drives the real
 * handlers over a fake database:
 *
 *   - the forge_revenue agent resolver (feeds Forge, the morning briefing, the
 *     CEO command bridge, the chronicle and the compass prompts);
 *   - the CEO command bridge's "financial summary" text, end to end through
 *     the real resolver;
 *   - GET /api/founder/intelligence/business-intelligence;
 *   - GET /api/founder/intelligence/revenue-protection (MRR at risk);
 *   - GET /api/founder/bridge (the hero tile);
 *   - GET /api/founder/pulse.
 *
 * Each "unreadable" case makes liveMrrDetail() throw and asserts null, which
 * is exactly the case the old code turned into "$0".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import express from "express";
import request from "supertest";

const h = vi.hoisted(() => ({
  rowsFor: (_t: unknown): unknown[] => [],
  live: async (): Promise<{ cents: number; payingOrgs: number; basis: "list_price"; perOrgCents: Map<number, number> }> => ({
    cents: 0,
    payingOrgs: 0,
    basis: "list_price",
    perOrgCents: new Map(),
  }),
  ai: async (): Promise<{ content: string }> => {
    throw new Error("no model in tests");
  },
}));

function fakeDb() {
  const chain = () => {
    let table: unknown;
    const q: Record<string, unknown> = {};
    for (const m of ["where", "orderBy", "limit", "groupBy", "leftJoin", "innerJoin", "offset", "mapWith"]) q[m] = () => q;
    q.from = (t: unknown) => {
      table = t;
      return q;
    };
    q.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
      Promise.resolve()
        .then(() => h.rowsFor(table))
        .then(ok, bad);
    return q;
  };
  return {
    select: () => chain(),
    query: new Proxy({}, { get: () => ({ findMany: async () => [], findFirst: async () => undefined }) }),
  };
}

vi.mock("../../server/db", () => ({ db: fakeDb() }));
vi.mock("../../server/db-replica", () => ({
  dbForReads: async () => fakeDb(),
  dbForReadsSync: () => fakeDb(),
}));
vi.mock("../../server/services/finance/runwayModel", async (orig) => ({
  ...(await orig<object>()),
  liveMrrDetail: () => h.live(),
}));
vi.mock("../../server/services/founder", async (orig) => ({
  ...(await orig<object>()),
  isFounderIdentity: () => true,
}));
vi.mock("../../server/services/aiRouter", async (orig) => ({
  ...(await orig<object>()),
  routeAITask: () => h.ai(),
}));
vi.mock("../../server/services/connectOnboardingStalls", () => ({ listOnboardingStalls: async () => [] }));
vi.mock("../../server/services/intelligence/budget", () => ({ getTodayBudgetSnapshot: async () => [] }));
vi.mock("../../server/services/financial-ledger", async (orig) => ({
  ...(await orig<object>()),
  getBucketBalance: async () => 0,
}));
vi.mock("../../server/auth/clerkAuth", async (orig) => ({
  ...(await orig<object>()),
  isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next(),
  requireFounder: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import intelligenceRouter from "../../server/routes-founder-intelligence";
import bridgeRouter from "../../server/routes-founder-bridge";
import { registerFounderPulseRoutes } from "../../server/routes-founder-pulse";
import { resolveAgentData } from "../../server/services/agentDataResolvers";
import { processCEOCommand } from "../../server/services/ceoCommandBridge";
import {
  LIST_PRICE_MRR_LABEL,
  describeListPriceMrr,
  listPriceMrrHero,
} from "../../server/services/finance/mrrTrajectory";
import { churnRiskScores, mrrSnapshots } from "@shared/schema";

const NOW = new Date("2026-04-15T12:00:00Z");
const DAY = 24 * 60 * 60 * 1000;
const COUNT_ROW = { count: 2, total: 0, active: 3, paying: 2, c: 2, n: 0 };

const app = express();
app.use((req, _res, next) => {
  (req as unknown as { user: unknown; isFounder: boolean }).user = { id: "founder", email: "f@example.com" };
  (req as unknown as { isFounder: boolean }).isFounder = true;
  next();
});
app.use("/api/founder/intelligence", intelligenceRouter);
app.use("/api/founder/bridge", bridgeRouter);
registerFounderPulseRoutes(app);

const unreadable = async (): Promise<never> => {
  throw new Error("organizations unreadable");
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  h.live = async () => ({
    cents: 123_400,
    payingOrgs: 3,
    basis: "list_price",
    perOrgCents: new Map([
      [1, 4_900],
      [2, 9_900],
      [3, 19_900],
    ]),
  });
  h.rowsFor = (t) => {
    if (t === churnRiskScores) {
      // distribution rows and at-risk org ids share the fake; org 3 appears
      // twice (scores are per run) and org 7 is not an active org.
      return [
        { band: "red", count: 2, orgId: 1 },
        { band: "critical", count: 1, orgId: 3 },
        { band: "red", count: 1, orgId: 3 },
        { band: "red", count: 1, orgId: 7 },
      ];
    }
    if (t === mrrSnapshots) {
      return [
        { capturedAt: new Date(NOW.getTime() - 10 * DAY), mrrCents: 120_000 },
        { capturedAt: new Date(NOW.getTime() - 40 * DAY), mrrCents: 100_000 },
        { capturedAt: new Date(NOW.getTime() - 47 * DAY), mrrCents: 90_000 },
      ];
    }
    return [COUNT_ROW];
  };
  h.ai = async () => {
    throw new Error("no model in tests");
  };
});
afterEach(() => {
  vi.useRealTimers();
});

// ── pure helpers ────────────────────────────────────────────────────────────

describe("describeListPriceMrr / listPriceMrrHero", () => {
  it("writes the amount with its label, and 'not measured' — never $0 — when unread", () => {
    expect(describeListPriceMrr(123_400)).toBe(`$1,234 ${LIST_PRICE_MRR_LABEL}`);
    expect(describeListPriceMrr(0)).toBe(`$0 ${LIST_PRICE_MRR_LABEL}`); // a MEASURED zero is a zero
    expect(describeListPriceMrr(null)).toBe("MRR not measured");
    expect(describeListPriceMrr(undefined)).toBe("MRR not measured");
    expect(describeListPriceMrr(Number.NaN)).toBe("MRR not measured");
  });

  it("the hero's change is against a real snapshot ≥30 days old; none → null", () => {
    const snaps = [
      { capturedAt: new Date(NOW.getTime() - 10 * DAY), mrrCents: 120_000 },
      { capturedAt: new Date(NOW.getTime() - 40 * DAY), mrrCents: 100_000 },
    ];
    const hero = listPriceMrrHero(123_400, snaps, NOW);
    expect(hero.valueCents).toBe(123_400);
    expect(hero.deltaPct).toBe(23.4);
    expect(hero.deltaLabel).toBe("vs snapshot of 2026-03-06");
    expect(hero.sparkline).toEqual([100_000, 120_000]);

    const young = listPriceMrrHero(123_400, [snaps[0]], NOW);
    expect(young.deltaPct).toBeNull();
    expect(young.deltaLabel).toMatch(/no snapshot 30\+ days old/);

    const unread = listPriceMrrHero(null, null, NOW);
    expect(unread).toEqual({ valueCents: null, deltaPct: null, deltaLabel: "snapshot history unreadable", sparkline: [] });
  });
});

// ── the forge_revenue resolver and its consumers ───────────────────────────

describe("forge_revenue resolver — the MRR every agent prompt reads", () => {
  it("is liveMrrDetail() at list price, with its label and basis", async () => {
    const d = await resolveAgentData("forge_revenue");
    expect(d.resolverError).toBeUndefined();
    expect(d.listPriceMrrCents).toBe(123_400);
    expect(d.listPriceArrCents).toBe(123_400 * 12);
    expect(d.mrrLabel).toBe(LIST_PRICE_MRR_LABEL);
    expect(d.mrrBasis).toBe("list_price");
    expect(d.orgsAtChurnRisk).toBe(2);
    // No unlabelled duplicate of the figure rides along into a prompt.
    expect(Object.keys(d).filter((k) => /^(mrr|arr)(Cents|Dollars)$/.test(k))).toEqual([]);
  });

  it("an unreadable MRR is null (not measured), never $0", async () => {
    h.live = unreadable;
    const d = await resolveAgentData("forge_revenue");
    expect(d.resolverError).toBeUndefined();
    expect(d.listPriceMrrCents).toBeNull();
    expect(d.listPriceArrCents).toBeNull();
    expect(d.mrrLabel).toBe(LIST_PRICE_MRR_LABEL);
  });

  it("the CEO bridge's financial summary states the labelled figure and the real at-risk count", async () => {
    h.ai = async () => ({ content: JSON.stringify({ category: "financial_summary", params: {} }) });
    const r = await processCEOCommand("how is revenue?");
    expect(r.action).toBe("financial_summary");
    expect(r.result).toContain(`$1,234 ${LIST_PRICE_MRR_LABEL}`);
    expect(r.result).toContain("At-risk accounts: 2");
    expect(r.result).not.toMatch(/MRR: \$0/);
  });

  it("the CEO bridge says 'not measured' when MRR cannot be read — not 'MRR: $0'", async () => {
    h.ai = async () => ({ content: JSON.stringify({ category: "financial_summary", params: {} }) });
    h.live = unreadable;
    const r = await processCEOCommand("how is revenue?");
    expect(r.result).toContain("MRR not measured");
    expect(r.result).not.toMatch(/MRR[^.]*\$0/);
  });
});

// ── GET /business-intelligence ─────────────────────────────────────────────

describe("GET /api/founder/intelligence/business-intelligence", () => {
  it("MRR/ARR are liveMrrDetail() with the label; NRR is not measured", async () => {
    const res = await request(app).get("/api/founder/intelligence/business-intelligence");
    expect(res.status).toBe(200);
    expect(res.body.mrrCents).toBe(123_400);
    expect(res.body.arrCents).toBe(123_400 * 12);
    expect(res.body.mrrLabel).toBe(LIST_PRICE_MRR_LABEL);
    expect(res.body.mrrBasis).toBe("list_price");
    expect(res.body.nrr).toBeNull();
  });

  it("an unreadable MRR is null, and the route still answers (it 500'd on every call before)", async () => {
    h.live = unreadable;
    const res = await request(app).get("/api/founder/intelligence/business-intelligence");
    expect(res.status).toBe(200);
    expect(res.body.mrrCents).toBeNull();
    expect(res.body.arrCents).toBeNull();
  });
});

// ── GET /revenue-protection ────────────────────────────────────────────────

describe("GET /api/founder/intelligence/revenue-protection — MRR at risk", () => {
  it("is the canonical per-org list price summed over distinct red/critical orgs", async () => {
    const res = await request(app).get("/api/founder/intelligence/revenue-protection");
    expect(res.status).toBe(200);
    // orgs 1 + 3 (3 once, though scored twice); org 7 is not active → 0.
    expect(res.body.mrrAtRiskCents).toBe(4_900 + 19_900);
    expect(res.body.mrrAtRiskOrgs).toBe(3);
    expect(res.body.mrrLabel).toBe(LIST_PRICE_MRR_LABEL);
  });

  it("moves with the per-org price — it is derived, not a constant", async () => {
    h.live = async () => ({
      cents: 1,
      payingOrgs: 1,
      basis: "list_price",
      perOrgCents: new Map([[1, 100]]),
    });
    const res = await request(app).get("/api/founder/intelligence/revenue-protection");
    expect(res.body.mrrAtRiskCents).toBe(100);
  });

  it("an unreadable MRR is null (not measured), never 0", async () => {
    h.live = unreadable;
    const res = await request(app).get("/api/founder/intelligence/revenue-protection");
    expect(res.status).toBe(200);
    expect(res.body.mrrAtRiskCents).toBeNull();
  });
});

// ── GET /api/founder/bridge ────────────────────────────────────────────────

describe("GET /api/founder/bridge — the hero tile", () => {
  it("is liveMrrDetail(), labelled, with a change and history from real snapshots", async () => {
    const res = await request(app).get("/api/founder/bridge");
    expect(res.status).toBe(200);
    expect(res.body.hero).toEqual({
      label: LIST_PRICE_MRR_LABEL,
      basis: "list_price",
      valueCents: 123_400,
      deltaPct: 23.4,
      deltaLabel: "vs snapshot of 2026-03-06",
      sparkline: [90_000, 100_000, 120_000],
    });
  });

  it("an unreadable MRR is null and no snapshots means no change — never a $0 tile", async () => {
    h.live = unreadable;
    const base = h.rowsFor;
    h.rowsFor = (t) => (t === mrrSnapshots ? [] : base(t));
    const res = await request(app).get("/api/founder/bridge");
    expect(res.status).toBe(200);
    expect(res.body.hero.valueCents).toBeNull();
    expect(res.body.hero.deltaPct).toBeNull();
    expect(res.body.hero.sparkline).toEqual([]);
  });
});

// ── GET /api/founder/pulse ─────────────────────────────────────────────────

describe("GET /api/founder/pulse", () => {
  it("MRR is liveMrrDetail() with its label — not a hard-coded 0", async () => {
    const res = await request(app).get("/api/founder/pulse");
    expect(res.status).toBe(200);
    expect(res.body.mrrCents).toBe(123_400);
    expect(res.body.mrr).toBe(1_234);
    expect(res.body.mrrLabel).toBe(LIST_PRICE_MRR_LABEL);
    expect(res.body.phase.progressPct).toBe(100); // $1,234 ≥ the $200 OKR
  });

  it("an unreadable MRR is null and so is the OKR progress", async () => {
    h.live = unreadable;
    const res = await request(app).get("/api/founder/pulse");
    expect(res.status).toBe(200);
    expect(res.body.mrrCents).toBeNull();
    expect(res.body.mrr).toBeNull();
    expect(res.body.phase.progressPct).toBeNull();
  });
});

// ── liveMrrDetail().perOrgCents — the per-org figure MRR-at-risk reads ─────

describe("liveMrrDetail().perOrgCents (the real function over a fake organizations table)", () => {
  it("prices every active org with the same table as `cents`, and sums to it exactly", async () => {
    const { organizations } = await import("@shared/schema");
    const { monthlyRevenueCentsFor } = await import("@shared/billing/tier-pricing");
    const real = await vi.importActual<typeof import("../../server/services/finance/runwayModel")>(
      "../../server/services/finance/runwayModel",
    );
    const orgRows = [
      { id: 1, tier: "pro", status: "active", interval: "monthly" },
      { id: 2, tier: "starter", status: "past_due", interval: "monthly" },
      { id: 3, tier: "scale", status: "active", interval: "yearly" },
      { id: 4, tier: "free", status: "active", interval: "monthly" },
    ];
    h.rowsFor = (t) => (t === organizations ? orgRows : []);
    const d = await real.liveMrrDetail();
    expect([...d.perOrgCents.keys()].sort()).toEqual([1, 3, 4]); // org 2 is not active
    expect(d.perOrgCents.get(1)).toBe(monthlyRevenueCentsFor("pro", "monthly"));
    expect(d.perOrgCents.get(3)).toBe(monthlyRevenueCentsFor("scale", "yearly"));
    expect(d.perOrgCents.get(4)).toBe(0);
    expect(d.perOrgCents.get(1)).toBeGreaterThan(0);
    expect([...d.perOrgCents.values()].reduce((a, b) => a + b, 0)).toBe(d.cents);
    expect(d.payingOrgs).toBe(2);
  });
});
