/**
 * AI-DEF-1 — closing a deal records its commission on EVERY close path.
 *
 * Walked live (journey-walk-agent-investor-2026-11.md, Leg 6d): deal 59 —
 * client book, assigned to member 108, commission config + split saved,
 * accepted $320,000 — was closed via PATCH /api/deals/59/stage (the Kanban
 * drag path, "the most common way a stage actually changes") and
 * GET /api/commissions/summaries showed ZERO records: the
 * recordDealCommission seam existed only inside the PUT /api/deals/:id
 * handler. The identical deal 60 closed via PUT recorded exactly:
 * gross 960000¢ (3% tier × $320,000), franchise 57600¢ (6% of gross),
 * agent net 582180¢ (70% agent split of the adjusted gross, less the
 * $495 transaction fee). Own-book deal 61 PUT-closed recorded nothing.
 *
 * The cure routes all three close paths through ONE shared helper
 * (recordCommissionOnClose in server/services/dealCloseCommission.ts). This suite
 * pins, with the commission service mocked at its boundary:
 *
 *   (a) stage-path close → exactly one record, priced off the walked
 *       figures ($320,000 accepted → 32,000,000¢ sale price, member 108);
 *   (b) own-book stage close → no record;
 *   (c) no-config stage close → no record, and the close itself succeeds;
 *   (d) double-close across paths → exactly one record (the transition
 *       gate: a deal already "closed" never re-fires the seam);
 *   (e) the PUT path is unchanged → exactly one record, same arguments;
 *   (f) advance-stage from in_escrow → closed records; a non-close
 *       advance records nothing.
 *
 * The amounts the service itself computes from those arguments (gross /
 * franchise / agent net above) are pinned against the real service by
 * commissionService.test.ts / commissionSplit.test.ts; the service's own
 * replace-existing-record-for-the-deal behaviour (the second half of the
 * idempotency argument) is pinned there too.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const ORG = 193; // the walked org
const MEMBER = 108; // the walked assignee
const DEAL_ID = 59; // the walked stage-closed deal

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { id: "user-a", claims: { sub: "user-a" } };
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _res: any, next: any) => {
    req.organization = { id: ORG, name: "Walked Org" };
    req.organizationId = ORG;
    next();
  },
}));

// The commission seam, mocked at the module boundary. `configured` flips
// the honesty gate per test.
let configured = true;
const hasCommissionConfig = vi.fn(async (_orgId: number) => configured);
const recordDealCommission = vi.fn(async (..._a: unknown[]) => ({ id: "comm_test" }));
vi.mock("../../server/services/commissionService", () => ({
  hasCommissionConfig: (...a: unknown[]) => (hasCommissionConfig as any)(...a),
  recordDealCommission: (...a: unknown[]) => (recordDealCommission as any)(...a),
}));

// The PUT close path's other fire-and-forget side effects — not under test.
vi.mock("../../server/services/teamWebhookDispatcher", () => ({ dispatchTeamEvent: vi.fn(async () => undefined) }));
vi.mock("../../server/services/mlSnapshots", () => ({ recordSnapshotAsync: vi.fn(), pairOutcomeAsync: vi.fn() }));
vi.mock("../../server/services/outcomeCalibrationLoop", () => ({ onDealClosed: vi.fn(async () => undefined) }));
vi.mock("../../server/services/referralReward", () => ({ recordReferralShareMoment: vi.fn(async () => undefined) }));

vi.mock("../../server/utils/orgScope", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return { ...actual, isAssignableLeadMember: async () => true };
});

// A tiny in-memory deal, shaped exactly like the walked deal 59.
let dealRow: Record<string, unknown> | undefined;
const getDeal = vi.fn(async (_orgId: number, dealId: number) =>
  dealRow && dealRow.id === dealId ? { ...dealRow } : undefined,
);
const updateDeal = vi.fn(async (dealId: number, updates: Record<string, unknown>) => {
  dealRow = { ...(dealRow as Record<string, unknown>), ...updates, id: dealId };
  return { ...dealRow };
});
vi.mock("../../server/storage", () => ({
  storage: {
    getDeal: (...a: unknown[]) => (getDeal as any)(...a),
    updateDeal: (...a: unknown[]) => (updateDeal as any)(...a),
    createAuditLogEntry: vi.fn(async (entry: Record<string, unknown>) => ({ id: 1, ...entry })),
    getProperty: vi.fn(async () => null),
    checkStageGate: vi.fn(async () => ({ canAdvance: true, incompleteItems: [] })),
  },
}));
// The PUT close tail writes outcome telemetry via db.insert(...).values(...)
// (a promise it only .catch()es) — the mock returns a resolved chain.
vi.mock("../../server/db", () => ({
  db: { insert: () => ({ values: async () => undefined }) },
  withTransaction: async (fn: any) => fn({}),
}));
vi.mock("../../server/services/leadScoring", () => ({ leadScoringService: { recordConversion: vi.fn(async () => undefined) } }));
vi.mock("../../server/services/propertyEnrichment", () => ({ propertyEnrichmentService: {} }));
vi.mock("../../server/services/usageLimits", () => ({ checkUsageLimit: vi.fn() }));
vi.mock("../../server/services/usury", () => ({ checkUsury: vi.fn() }));
vi.mock("../../server/services/dealHandoffService", () => ({
  getAllHandoffs: vi.fn(),
  getHandoffsForDeal: vi.fn(),
  initiateHandoff: vi.fn(),
  updateHandoffChecklist: vi.fn(),
  completeHandoff: vi.fn(),
}));

import { registerDealRoutes } from "../../server/routes-deals";

async function flushFireAndForget(): Promise<void> {
  // The seam is fire-and-forget by design (it must never fail the close);
  // give its async body several macrotasks to settle before asserting.
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 5));
}

describe("AI-DEF-1 — every close path records the commission", () => {
  let app: express.Application;
  beforeAll(() => {
    app = express();
    app.use(express.json());
    registerDealRoutes(app as any);
  });
  beforeEach(() => {
    configured = true;
    // The walked deal 59: client book, assigned 108, accepted $320,000,
    // sitting in escrow ready to close.
    dealRow = {
      id: DEAL_ID,
      organizationId: ORG,
      status: "in_escrow",
      type: "acquisition",
      propertyId: null,
      assignedTo: MEMBER,
      dealBook: "client",
      acceptedAmount: "320000",
    };
    hasCommissionConfig.mockClear();
    recordDealCommission.mockClear();
    getDeal.mockClear();
    updateDeal.mockClear();
  });

  it("(a) PATCH stage close (the Kanban path) records exactly one commission, priced off the walked $320,000", async () => {
    const res = await request(app).patch(`/api/deals/${DEAL_ID}/stage`).send({ stage: "closed", force: true });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("closed");
    await flushFireAndForget();
    expect(hasCommissionConfig).toHaveBeenCalledWith(ORG);
    expect(recordDealCommission).toHaveBeenCalledTimes(1);
    // (orgId, teamMemberId, dealId, salePriceCents) — the argument order the
    // wedge suite guards. $320,000 accepted → 32,000,000¢; the real service
    // turns that into the walked gross 960000¢ / franchise 57600¢ /
    // agent net 582180¢ under the saved 3% tier + 70/6/$495 split.
    expect(recordDealCommission).toHaveBeenCalledWith(ORG, MEMBER, DEAL_ID, 32_000_000);
  });

  it("(b) own-book stage close records nothing — an own-book close is the agent's own P&L", async () => {
    dealRow = { ...dealRow, dealBook: "own_investment" };
    const res = await request(app).patch(`/api/deals/${DEAL_ID}/stage`).send({ stage: "closed", force: true });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("closed");
    await flushFireAndForget();
    expect(recordDealCommission).not.toHaveBeenCalled();
  });

  it("(c) no saved commission config: the stage close succeeds and records nothing (never fabricate)", async () => {
    configured = false;
    const res = await request(app).patch(`/api/deals/${DEAL_ID}/stage`).send({ stage: "closed", force: true });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("closed");
    await flushFireAndForget();
    expect(hasCommissionConfig).toHaveBeenCalledWith(ORG);
    expect(recordDealCommission).not.toHaveBeenCalled();
  });

  it("(d) double-close across paths records exactly once — the second close is not a transition INTO closed", async () => {
    const first = await request(app).patch(`/api/deals/${DEAL_ID}/stage`).send({ stage: "closed", force: true });
    expect(first.status).toBe(200);
    await flushFireAndForget();
    expect(recordDealCommission).toHaveBeenCalledTimes(1);

    // The deal is already closed; a PUT that re-sends status "closed" is
    // not a transition, so the seam must not fire again.
    const second = await request(app).put(`/api/deals/${DEAL_ID}`).send({ status: "closed" });
    expect(second.status).toBe(200);
    await flushFireAndForget();
    expect(recordDealCommission).toHaveBeenCalledTimes(1);
  });

  it("(e) PUT close path unchanged: exactly one record, same arguments", async () => {
    const res = await request(app).put(`/api/deals/${DEAL_ID}`).send({ status: "closed" });
    expect(res.status).toBe(200);
    expect(res.body.status).toBe("closed");
    await flushFireAndForget();
    expect(recordDealCommission).toHaveBeenCalledTimes(1);
    expect(recordDealCommission).toHaveBeenCalledWith(ORG, MEMBER, DEAL_ID, 32_000_000);
  });

  it("(f) advance-stage from in_escrow lands on closed and records; a non-close advance records nothing", async () => {
    const res = await request(app).post(`/api/deals/${DEAL_ID}/advance-stage`).send({});
    expect(res.status).toBe(200);
    expect(res.body.nextStatus).toBe("closed");
    await flushFireAndForget();
    expect(recordDealCommission).toHaveBeenCalledTimes(1);
    expect(recordDealCommission).toHaveBeenCalledWith(ORG, MEMBER, DEAL_ID, 32_000_000);

    // A mid-pipeline advance (offer_sent → countered, the first
    // non-cancelled successor) is not a close and records nothing.
    recordDealCommission.mockClear();
    dealRow = { ...dealRow, id: DEAL_ID, status: "offer_sent" };
    const mid = await request(app).post(`/api/deals/${DEAL_ID}/advance-stage`).send({});
    expect(mid.status).toBe(200);
    expect(mid.body.nextStatus).toBe("countered");
    await flushFireAndForget();
    expect(recordDealCommission).not.toHaveBeenCalled();
  });

  it("an unassigned stage close records nothing (no agent, no commission)", async () => {
    dealRow = { ...dealRow, assignedTo: null };
    const res = await request(app).patch(`/api/deals/${DEAL_ID}/stage`).send({ stage: "closed", force: true });
    expect(res.status).toBe(200);
    await flushFireAndForget();
    expect(recordDealCommission).not.toHaveBeenCalled();
  });
});
