/**
 * GET /api/founder/letter/week — the Letter's outcomes + founder-load section.
 *
 * The real register function is mounted; only auth, the canonical
 * computeFounderWeek and the sibling customer-outcomes service are faked.
 * Pinned: it is founder-only (cross-tenant aggregates never reach a
 * non-founder), it serves computeFounderWeek()'s report unchanged (counts
 * only — no organization id), and a fault is a 500 that leaks no driver text.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { projectFounderWeek, type FounderWeekReport } from "../../shared/outcomes/founderWeek";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
const SENTINEL = "SENTINEL-7fa2";

const h = vi.hoisted(() => ({ calls: 0, fault: null as unknown, report: null as unknown }));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (_q: unknown, _s: unknown, n: () => void) => n(),
  // Mirrors the real gate's contract: a non-founder gets a 404, never the data.
  requireFounder: (q: { headers: Record<string, string> }, s: { status: (c: number) => { json: (b: unknown) => void } }, n: () => void) =>
    q.headers["x-test-founder"] === "1" ? n() : s.status(404).json({ error: "not_found" }),
}));
vi.mock("../../server/services/growth/customerOutcome", () => ({ platformCustomerOutcomes: async () => ({}) }));
vi.mock("../../server/services/founder/founderWeek", () => ({
  computeFounderWeek: async () => {
    h.calls++;
    if (h.fault) throw h.fault;
    return h.report;
  },
}));

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.calls = 0;
  h.fault = null;
  h.report = projectFounderWeek({
    nowMs: NOW,
    asks: [{ askedAt: new Date(NOW - DAY), askingAgentRole: "cmo" }],
    decisions: [],
    sends: [],
    supportEscalations: [],
    appeals: [],
    supportResolved: [],
    supportEscalationCards: [],
    subscriptionEvents: [],
    mrrNow: { cents: 100_00, payingOrgs: 1, basis: "list_price" },
    mrrSnapshots: [],
    dealsClosed: [{ closedAt: new Date(NOW - DAY), organizationId: 987654 }],
    notePayments: [],
  });
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

async function app() {
  const a = express();
  const { registerFounderCustomerOutcomeRoutes } = await import("../../server/routes-founder-customer-outcomes");
  registerFounderCustomerOutcomeRoutes(a);
  return a;
}

describe("GET /api/founder/letter/week", () => {
  it("serves computeFounderWeek()'s report unchanged to the founder — counts only", async () => {
    const res = await request(await app()).get("/api/founder/letter/week").set("x-test-founder", "1");
    expect(res.status).toBe(200);
    expect(h.calls).toBe(1);
    expect(res.body).toEqual(h.report as FounderWeekReport);
    expect(res.body.load.touches).toEqual({ thisWeek: 1, lastWeek: 0 });
    expect(res.body.outcomes.dealsClosed.count.thisWeek).toBe(1);
    expect(JSON.stringify(res.body)).not.toContain("987654");
  });

  it("a non-founder never reaches the computation", async () => {
    const res = await request(await app()).get("/api/founder/letter/week");
    expect(res.status).toBe(404);
    expect(h.calls).toBe(0);
  });

  it("a fault is a 500 whose driver text stays in the log", async () => {
    process.env.NODE_ENV = "production";
    h.fault = new Error(`Failed query: select "asked_at" from "solene_founder_asks" ${SENTINEL}`);
    const res = await request(await app()).get("/api/founder/letter/week").set("x-test-founder", "1");
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ statusCode: 500 });
    expect(JSON.stringify(res.body)).not.toMatch(new RegExp(`${SENTINEL}|Failed query`));
  });
});
