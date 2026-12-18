/**
 * GET /api/founder/pulse serves MEASURED capital and queue figures.
 *
 * Two fields were constants served as measurements: `burnRateCents` was a
 * hard-coded 2400 (~$24/mo) whatever the ledger said, and `decisionsWaiting`
 * was a hard-coded 0 whatever the founder's inbox held. Both now come from the
 * canonical sources — computeRunway()'s base monthly costs (the figure
 * GET /api/founder/money/summary serves) and countPendingDecisions() (the
 * count the needs-you union reads) — and an unreadable source is null
 * ("not measured"), never a number.
 *
 * Each figure is checked at two different source values, so a constant cannot
 * pass, and with its source throwing, so a fallback number cannot pass.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const h = vi.hoisted(() => ({
  monthlyCostsUsd: 0 as number,
  runwayThrows: false,
  pending: 0 as number,
  pendingThrows: false,
}));

function fakeDb() {
  const chain = () => {
    const q: Record<string, unknown> = {};
    for (const m of ["from", "where", "orderBy", "limit", "groupBy"]) q[m] = () => q;
    q.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve([]).then(ok, bad);
    return q;
  };
  return { select: () => chain() };
}

vi.mock("../../server/db", () => ({ db: fakeDb() }));
vi.mock("../../server/db-replica", () => ({
  dbForReads: async () => fakeDb(),
  dbForReadsSync: () => fakeDb(),
}));
vi.mock("../../server/services/finance/runwayModel", async (orig) => ({
  ...(await orig<object>()),
  liveMrrDetail: async () => ({ cents: 0, payingOrgs: 0, basis: "list_price", perOrgCents: new Map() }),
  computeRunway: async () => {
    if (h.runwayThrows) throw new Error("ledger unreadable");
    return { scenarios: { base: { monthlyCostsUsd: h.monthlyCostsUsd } } };
  },
}));
vi.mock("../../server/services/autopilot/needsYou", async (orig) => ({
  ...(await orig<object>()),
  countPendingDecisions: async () => {
    if (h.pendingThrows) throw new Error("inbox unreadable");
    return h.pending;
  },
}));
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

import { registerFounderPulseRoutes, PULSE_BURN_LABEL } from "../../server/routes-founder-pulse";

const app = express();
registerFounderPulseRoutes(app);

beforeEach(() => {
  h.monthlyCostsUsd = 0;
  h.runwayThrows = false;
  h.pending = 0;
  h.pendingThrows = false;
});

describe("GET /api/founder/pulse — burn", () => {
  it.each([
    [61.37, 6137],
    [412.5, 41250],
  ])("burn is computeRunway()'s base monthly costs (%s USD → %s cents), labelled", async (usd, cents) => {
    h.monthlyCostsUsd = usd;
    const res = await request(app).get("/api/founder/pulse");
    expect(res.status).toBe(200);
    expect(res.body.burnRateCents).toBe(cents);
    expect(res.body.burnRate).toBe(cents / 100);
    expect(res.body.burnRateLabel).toBe(PULSE_BURN_LABEL);
  });

  it("an unreadable runway model is null burn — not measured, never a guess", async () => {
    h.runwayThrows = true;
    const res = await request(app).get("/api/founder/pulse");
    expect(res.status).toBe(200);
    expect(res.body.burnRateCents).toBeNull();
    expect(res.body.burnRate).toBeNull();
  });
});

describe("GET /api/founder/pulse — decisions waiting", () => {
  it.each([0, 4])("decisionsWaiting is countPendingDecisions() (%s)", async (n) => {
    h.pending = n;
    const res = await request(app).get("/api/founder/pulse");
    expect(res.status).toBe(200);
    expect(res.body.decisionsWaiting).toBe(n);
  });

  it("an unreadable inbox is null, not 'none waiting'", async () => {
    h.pendingThrows = true;
    const res = await request(app).get("/api/founder/pulse");
    expect(res.status).toBe(200);
    expect(res.body.decisionsWaiting).toBeNull();
  });
});
