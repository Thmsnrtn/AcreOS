/**
 * AI-DEF-1 — closing a deal records its commission on EVERY close path, against
 * a REAL database.
 *
 * Walked live (journey-walk-agent-investor-2026-11.md, Leg 6d): deal 59, client
 * book, assigned, commission config and split saved, accepted $320,000, was
 * closed by dragging its card and recorded nothing; the identical deal 60
 * closed from its form recorded gross 960000¢, franchise 57600¢ and agent net
 * 582180¢. The routes were fixed one at a time, then the bulk move; a close by
 * Pax, a workflow or the title company still credited nobody.
 *
 * Until 2026-12-28 this suite mocked the deal repository and pinned the call in
 * each route. The call now runs in the repository, where every close is
 * written, so the same cases run over the real one, with the other closers
 * beside them. The cases that pinned the routes, (a) to (f), are all kept.
 *
 * SYNTHETIC data only; every run uses its own tagged organization.
 */
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("dealStageCloseCommission.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/teamWebhookDispatcher", () => ({ dispatchTeamEvent: vi.fn(async () => undefined) }));
// Signing in is the only thing stubbed on the way to the real org middleware.
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAuthenticated: (req: Record<string, any>, _res: unknown, next: () => void) => {
    req.user = { id: OWNER };
    next();
  },
}));
// The real service, with each recording counted: a second one would replace the
// first in the store, so the store alone cannot show it.
const H = vi.hoisted(() => ({ recorded: [] as unknown[][] }));
vi.mock("../../server/services/commissionService", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/services/commissionService")>();
  return { ...real, recordDealCommission: (...a: Parameters<typeof real.recordDealCommission>) => (H.recorded.push(a), real.recordDealCommission(...a)) };
});

const tag = `clcom${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const OWNER = `${tag}-owner`;
/** Today, as the date picker stores it. */
const clockToday = () => new Date(`${new Date().toISOString().slice(0, 10)}T00:00:00.000Z`);

describe.runIf(realDbAvailable)("AI-DEF-1 — every close path records the commission", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 90_000 });
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let commissions: typeof import("../../server/services/commissionService");
  let org: typeof import("@shared/schema").organizations.$inferSelect;
  let bare: typeof org;
  let agent = 0;
  let bareAgent = 0;
  const extra: number[] = [];

  beforeAll(async () => {
    // The commission store is sealed at rest.
    vi.stubEnv("FIELD_ENCRYPTION_KEY", "ab".repeat(32));
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    commissions = await import("../../server/services/commissionService");
    [org, bare] = await db.insert(s.organizations).values([
      { name: tag, slug: tag, ownerId: OWNER }, { name: `${tag}-b`, slug: `${tag}-b`, ownerId: `${OWNER}-b` },
    ]).returning();
    const people = await db.insert(s.teamMembers).values([
      { organizationId: org.id, userId: OWNER, displayName: "Ann Owner", role: "owner" },
      { organizationId: org.id, userId: `${tag}-agent`, displayName: "Al Agent", role: "member" },
      { organizationId: bare.id, userId: `${tag}-bagent`, displayName: "Bo Agent", role: "member" },
    ]).returning();
    [, { id: agent }, { id: bareAgent }] = people;
    await commissions.saveCommissionConfig(org.id, { tiers: [{ label: "Standard", minVolume: 0, maxVolume: null, ratePercent: 3, flatBonus: 0 }] } as never);
    app = express();
    app.use(express.json());
    (await import("../../server/routes-deals")).registerDealRoutes(app as never);
  });
  beforeEach(() => void (H.recorded.length = 0));
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!org) return;
    // A close learns a pattern and stamps outcomes in the background; let them land.
    await new Promise((r) => setTimeout(r, 1500));
    // audit_log rows are hash-chained and stay, so an organization that wrote one
    // stays as an empty shell: its own delete, the last step in here, is refused.
    for (const id of [org.id, bare.id, ...extra]) await deleteOrgRows(db, [id]).catch(() => undefined);
  });

  /** The walked deal: client book, assigned, accepted at $320,000, in escrow. */
  const deal = async (over: Partial<typeof s.deals.$inferInsert> = {}) => {
    const organizationId = over.organizationId ?? org.id;
    const [p] = await db.insert(s.properties).values({ organizationId, apn: `${tag}-${Math.random().toString(36).slice(2, 8)}`, county: "Llano", state: "TX", sizeAcres: "10" }).returning();
    const [d] = await db.insert(s.deals).values({
      organizationId, propertyId: p.id, type: "disposition", status: "in_escrow", assignedTo: agent, dealBook: "client", acceptedAmount: "320000", ...over,
    }).returning();
    return d.id;
  };
  const statusOf = async (id: number, organizationId = org.id) => (await (await import("../../server/storage")).storage.getDeal(organizationId, id))?.status;
  // (orgId, teamMemberId, dealId, salePriceCents), the order the wedge suite guards.
  const expectOneFor = async (id: number) => {
    expect(await statusOf(id)).toBe("closed");
    // 2027-01-01: a fifth argument, the day it closed, is pinned in its own case below.
    expect(H.recorded.map((a) => a.slice(0, 4))).toEqual([[org.id, agent, id, 32_000_000]]);
    const { zoneToday } = await import("../../server/utils/orgToday");
    const year = zoneToday(org.timezone ?? "UTC").getUTCFullYear();
    const credited = (await commissions.getAgentCommissionSummaries(org.id, year)).find((a) => a.teamMemberId === agent)!;
    expect(credited.records.filter((r) => r.dealId === id).map((r) => r.commissionAmountCents)).toEqual([960_000]);
  };
  const drag = (id: number) => request(app).patch(`/api/deals/${id}/stage`).send({ stage: "closed" });

  it("(a) PATCH stage close (the card dragged on the board)", async () => {
    const id = await deal();
    expect((await drag(id)).status).toBe(200);
    await expectOneFor(id);
  });

  it("(b) an own-book close records nothing — it is the agent's own P&L", async () => {
    const id = await deal({ dealBook: "own_investment" });
    expect((await drag(id)).status).toBe(200);
    expect([await statusOf(id), H.recorded]).toEqual(["closed", []]);
  });

  it("(c) no saved commission config: the deal closes and nothing is recorded (never fabricate)", async () => {
    const id = await deal({ organizationId: bare.id, assignedTo: bareAgent });
    await (await import("../../server/storage")).storage.updateDeal(id, { status: "closed" }, undefined, bare.id);
    expect([await statusOf(id, bare.id), H.recorded]).toEqual(["closed", []]);
  });

  it("(d) closing twice across paths records once — the second is not a move INTO closed", async () => {
    const id = await deal();
    expect((await drag(id)).status).toBe(200);
    expect((await request(app).put(`/api/deals/${id}`).send({ status: "closed" })).status).toBe(200);
    await expectOneFor(id);
  });

  it("(e) the deal's own form", async () => {
    const id = await deal();
    expect((await request(app).put(`/api/deals/${id}`).send({ status: "closed" })).status).toBe(200);
    await expectOneFor(id);
  });

  it("(f) advance-stage from escrow records; an advance to another stage records nothing", async () => {
    const id = await deal();
    expect((await request(app).post(`/api/deals/${id}/advance-stage`).send({})).body.nextStatus).toBe("closed");
    await expectOneFor(id);

    H.recorded.length = 0;
    const early = await deal({ status: "offer_sent" });
    expect((await request(app).post(`/api/deals/${early}/advance-stage`).send({})).body.nextStatus).toBe("countered");
    expect(H.recorded).toEqual([]);
  });

  it("(g) an unassigned close records nothing (no agent, no commission)", async () => {
    const id = await deal({ assignedTo: null });
    expect((await drag(id)).status).toBe(200);
    expect([await statusOf(id), H.recorded]).toEqual(["closed", []]);
  });

  // Every one of these credited nobody until 2026-12-28, except the bulk move.
  const others: Record<string, (id: number) => Promise<unknown>> = {
    Pax: async (id) => (await import("../../server/ai/tools")).executeTool("update_deal", { deal_id: id, status: "closed" }, org, { userId: OWNER } as never),
    "a workflow": async (id) => {
      const { workflowEngine } = await import("../../server/services/workflow-engine");
      const engine = workflowEngine as unknown as { executeUpdateRecord: (a: unknown, c: unknown) => Promise<unknown> };
      return engine.executeUpdateRecord(
        { id: "a1", type: "update_record", config: { entityType: "deal", updates: { status: "closed" } } },
        { organizationId: org.id, triggerEvent: "deal.updated", triggerData: { entityType: "deal", entityId: id }, variables: {} },
      );
    },
    "the agent engine": async (id) => {
      const { executionEngine } = await import("../../server/services/executionEngine");
      return executionEngine.getActionExecutor("advance_deal_stage")!({ orgId: org.id, agentCodename: "test", action: "advance_deal_stage", input: { dealId: id, newStage: "closed" } });
    },
    // The title company's closing and a call transcript write through this.
    "the shared deal write": async (id) => (await import("../../server/storage")).storage.updateDeal(id, { status: "closed" }, undefined, org.id),
    "a bulk move": async (id) => (await import("../../server/storage")).storage.bulkUpdateDeals(org.id, [id], { status: "closed" }),
  };
  it.each(Object.keys(others))("a close by %s", async (who) => {
    const id = await deal();
    await others[who](id);
    await expectOneFor(id);
  });

  // Entered in January, a December closing was dated by when Close was pressed.
  it.each(["the shared deal write", "a bulk move"])("the commission is dated by the deal's closing date, and a date ahead counts as now: %s", async (who) => {
    const past = await deal({ closingDate: new Date("2025-12-31T00:00:00.000Z") });
    await others[who](past);
    const year = async (y: number, id: number) =>
      (await commissions.getAgentCommissionSummaries(org.id, y)).flatMap((a) => a.records).some((r) => r.dealId === id);
    expect([await year(2025, past), await year(2026, past)]).toEqual([true, false]);
    const before = Date.now();
    const ahead = await deal({ closingDate: new Date(before + 400 * 86_400_000) });
    await others[who](ahead);
    const closedAt = H.recorded.find((a) => a[2] === ahead)![4] as Date;
    expect(Math.abs(closedAt.getTime() - before)).toBeLessThan(60_000);
  });

  /** An account of its own, where a second deal in the year pays 5% instead of 3%. */
  const stepped = async (timezone: string) => {
    const name = `${tag}-${extra.length}`;
    const [o] = await db.insert(s.organizations).values({ name, slug: name, ownerId: `${name}-o`, timezone }).returning();
    extra.push(o.id);
    const [a] = await db.insert(s.teamMembers).values({ organizationId: o.id, userId: `${name}-a`, displayName: "Cy Agent", role: "member" }).returning();
    await commissions.saveCommissionConfig(o.id, {
      tiers: [{ label: "First", minDeals: 0, ratePercent: 3 }, { label: "After", minDeals: 1, ratePercent: 5 }],
      baseFlatAmount: 0, trackingPeriod: "year",
    } as never);
    return { organizationId: o.id, assignedTo: a.id, acceptedAmount: "100000" };
  };
  const closeIn = async (organizationId: number, id: number) =>
    void (await (await import("../../server/storage")).storage.updateDeal(id, { status: "closed" }, undefined, organizationId));
  const paidOn = async (organizationId: number, year: number) =>
    new Map((await commissions.getAgentCommissionSummaries(organizationId, year)).flatMap((a) => a.records).map((r) => [r.dealId, r.commissionAmountCents]));

  // The first version counted only deals dated earlier, so the second of these paid 3%.
  it.each<[string, Date | null, Date | null]>([
    ["in date order", new Date("2026-03-01T00:00:00.000Z"), new Date("2026-04-01T00:00:00.000Z")],
    ["newest first", new Date("2026-04-01T00:00:00.000Z"), new Date("2026-03-01T00:00:00.000Z")],
    ["with no date, then today", null, clockToday()],
    ["with a date still ahead, then today", new Date(Date.now() + 200 * 86_400_000), clockToday()],
  ])("the second deal of the year gets the second deal's rate, closed %s", async (_order, first, second) => {
    const book = await stepped("UTC");
    const ids = [await deal({ ...book, closingDate: first }), await deal({ ...book, closingDate: second })];
    for (const id of ids) await closeIn(book.organizationId, id);
    const year = first && first.getTime() < Date.now() ? 2026 : new Date().getUTCFullYear();
    const paid = await paidOn(book.organizationId, year);
    expect(ids.map((id) => paid.get(id))).toEqual([300_000, 500_000]);
  });

  it("the year is the account's own: a picked day is that day, and a moment is the day it was there", async () => {
    const book = await stepped("America/Los_Angeles");
    // 1 January 2026 as picked, and 8:30 in the evening of 31 December 2025 in Los Angeles.
    const picked = await deal({ ...book, closingDate: new Date("2026-01-01T00:00:00.000Z") });
    const evening = await deal({ ...book, closingDate: new Date("2026-01-01T04:30:00.000Z") });
    for (const id of [picked, evening]) await closeIn(book.organizationId, id);
    expect([...(await paidOn(book.organizationId, 2025)).keys()]).toEqual([evening]);
    expect([...(await paidOn(book.organizationId, 2026)).keys()]).toEqual([picked]);
  });

  it("a commission that cannot be saved never undoes the close", async () => {
    const id = await deal({ assignedTo: agent, acceptedAmount: "320000" });
    const spy = vi.spyOn(H.recorded, "push").mockImplementation(() => { throw new Error("store unavailable"); });
    try {
      expect((await drag(id)).status).toBe(200);
    } finally {
      spy.mockRestore();
    }
    expect(await statusOf(id)).toBe("closed");
  });
});
