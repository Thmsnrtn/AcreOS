/**
 * The founder morning briefing's all-clear is a MEASURED all-clear.
 *
 * The briefing (`GET /api/founder/intelligence/morning-briefing`) used to read
 * `healthyJobs` / `failedJobs` off the sentinel resolver, which returns
 * `jobsHealthy` / `jobsFailed`, so failed jobs were always 0 and the all-clear
 * could not see a failure. Its fallback lines asserted "Metrics trending
 * normally." / "Financials on track." with nothing measured behind them.
 *
 * agentResolverKeysAreDeclared.test.ts proves the briefing reads declared keys.
 * This drives the real route and proves what it DOES with them: `allClear` is
 * true only on measured zeros (no pending decisions, 0 failed job runs out of
 * at least one run, 0 accounts at churn risk), and an unmeasured signal is
 * "not measured" — never a clean night. The AI writers are made to throw so
 * the template fallback, the part written in this repo, is what renders.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const h = vi.hoisted(() => ({
  data: {} as Record<string, Record<string, unknown>>,
  pending: 0,
  rowsFor: (_t: unknown): unknown[] => [],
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
vi.mock("../../server/services/agentDataResolvers", () => ({
  resolveAgentData: async (codename: string) => h.data[codename] ?? {},
  hasResolver: () => true,
}));
vi.mock("../../server/services/aiBriefingWriter", () => ({
  generateBriefingUpdates: async () => {
    throw new Error("no model in tests");
  },
  generateHeadlineInsight: async () => {
    throw new Error("no model in tests");
  },
}));
vi.mock("../../server/services/companyAgents", () => ({
  companyAgentService: {
    getAllIncludingPaused: async () =>
      ["forge_revenue", "sentinel_devops", "sophie_csm", "oracle_analytics", "ledger_finance"].map((codename) => ({
        codename,
        title: codename,
        personalityPrompt: "",
        trustScore: 50,
        status: "active",
      })),
  },
}));
// Partial: the route module's import graph (decisionDefaults →
// autonomousDecisionExecutor) reads AUTONOMOUS_SPEND_CEILING_CENTS from this
// module at load, so the real exports must survive; only the gate is faked.
vi.mock("../../server/services/financialAuthorityGate", async (orig) => ({
  ...(await orig<object>()),
  financialAuthorityGate: {
    getBudgetSummary: async () => {
      throw new Error("not under test");
    },
  },
}));
vi.mock("../../server/services/aiRouter", async (orig) => ({
  ...(await orig<object>()),
  routeAITask: async () => {
    throw new Error("no model in tests");
  },
}));
vi.mock("../../server/services/founder", async (orig) => ({
  ...(await orig<object>()),
  isFounderIdentity: () => true,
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
import { decisionsInboxItems } from "@shared/schema";

const app = express();
app.use((req, _res, next) => {
  (req as unknown as { user: unknown }).user = { id: "founder", email: "f@example.com" };
  (req as unknown as { isFounder: boolean }).isFounder = true;
  next();
});
app.use("/api/founder/intelligence", intelligenceRouter);

/** A night where every signal was measured and every one is clean. */
function measuredCleanNight() {
  h.data = {
    forge_revenue: { listPriceMrrCents: 123_400, orgsAtChurnRisk: 0 },
    sentinel_devops: { jobsHealthy: 10, jobsFailed: 0, totalJobRuns: 10, jobSuccessRate: 100 },
    sophie_csm: { openTickets: 0 },
    oracle_analytics: { newOrgsThisWeek: 3, netNewThisWeek: 2 },
    ledger_finance: { aiSpend7dDollars: "12.34" },
  };
}

beforeEach(() => {
  h.pending = 0;
  h.rowsFor = (t) => (t === decisionsInboxItems ? [{ c: h.pending }] : []);
  measuredCleanNight();
});

async function briefing() {
  const res = await request(app).get("/api/founder/intelligence/morning-briefing");
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as { allClear: boolean; headline: string; healthScore: number; agentUpdates: Array<{ agent: string; message: string }> };
}

const messageOf = (b: { agentUpdates: Array<{ agent: string; message: string }> }, agent: string) =>
  b.agentUpdates.find((u) => u.agent === agent)?.message;

describe("GET /morning-briefing — the all-clear is measured", () => {
  it("a measured clean night is all-clear and says so (non-vacuity)", async () => {
    const b = await briefing();
    expect(b.allClear).toBe(true);
    expect(b.headline).toMatch(/running smoothly/);
    expect(messageOf(b, "sentinel_devops")).toBe("No failed job runs in the last 24h (10 of 10 succeeded).");
  });

  it("unmeasured job counts are not an all-clear, and the headline says 'not measured'", async () => {
    h.data.sentinel_devops = { jobsHealthy: null, jobsFailed: null, totalJobRuns: null, jobSuccessRate: null };
    const b = await briefing();
    expect(b.allClear).toBe(false);
    expect(b.headline).not.toMatch(/running smoothly/);
    expect(b.headline).toMatch(/not measured/);
    expect(messageOf(b, "sentinel_devops")).toBe("Background job health not measured.");
  });

  it("a resolver that returned nothing at all (`{}`) is unmeasured, not clean", async () => {
    h.data.sentinel_devops = {};
    const b = await briefing();
    expect(b.allClear).toBe(false);
    expect(b.headline).toMatch(/not measured/);
  });

  it("failed job runs are not an all-clear, and the headline names them", async () => {
    h.data.sentinel_devops = { jobsHealthy: 8, jobsFailed: 2, totalJobRuns: 10, jobSuccessRate: 80 };
    const b = await briefing();
    expect(b.allClear).toBe(false);
    expect(b.headline).toMatch(/2 failed job runs/);
    expect(b.headline).not.toMatch(/running smoothly/);
    expect(messageOf(b, "sentinel_devops")).toBe("2 failed job runs in the last 24h.");
    expect(b.healthScore).toBeLessThan(100);
  });

  it("a night with zero job runs is not an all-clear", async () => {
    h.data.sentinel_devops = { jobsHealthy: 0, jobsFailed: 0, totalJobRuns: 0, jobSuccessRate: null };
    const b = await briefing();
    expect(b.allClear).toBe(false);
    expect(b.headline).not.toMatch(/running smoothly/);
    expect(b.headline).toMatch(/no background job runs/);
  });

  it("an unmeasured churn-risk count is not an all-clear", async () => {
    h.data.forge_revenue = { listPriceMrrCents: 123_400, orgsAtChurnRisk: null };
    const b = await briefing();
    expect(b.allClear).toBe(false);
    expect(b.headline).toMatch(/not measured/);
  });

  it("pending decisions are not an all-clear", async () => {
    h.pending = 2;
    const b = await briefing();
    expect(b.allClear).toBe(false);
    expect(b.headline).toMatch(/2 decisions need your attention/);
  });

  it("unmeasured analytics and finance never render as 'trending normally' / 'on track'", async () => {
    h.data.oracle_analytics = { newOrgsThisWeek: null, netNewThisWeek: null };
    h.data.ledger_finance = { aiSpend7dDollars: null };
    h.data.sophie_csm = { openTickets: null };
    const res = await request(app).get("/api/founder/intelligence/morning-briefing");
    expect(res.status).toBe(200);
    expect(res.text).not.toContain("Metrics trending normally.");
    expect(res.text).not.toContain("Financials on track.");
    expect(res.text).not.toContain("Support inbox clear.");
    expect(messageOf(res.body, "oracle_analytics")).toBe("Signup metrics not measured.");
    expect(messageOf(res.body, "ledger_finance")).toBe("AI spend not measured.");
    expect(messageOf(res.body, "sophie_csm")).toBe("Open tickets not measured.");
  });

  it("measured analytics and finance render their real figures", async () => {
    const b = await briefing();
    expect(messageOf(b, "oracle_analytics")).toBe("3 new orgs this week; net new 2.");
    expect(messageOf(b, "ledger_finance")).toBe("AI spend this week: $12.34.");
  });
});
