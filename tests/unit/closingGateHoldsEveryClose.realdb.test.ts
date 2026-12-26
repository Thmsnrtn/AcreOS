/**
 * Every way of closing a deal is held to its required closing items, against a
 * REAL database built from this repository.
 *
 * The check ran only on the deal page and in PATCH /api/deals/:id/stage, so a
 * card dragged to Closed on the board, a swipe, a bulk move, a workflow, an
 * agent action, a call transcript and Pax all closed a deal whose wire check
 * was still open. It now runs inside the repository's status writers.
 * `closingGateWriters.test.ts` is the population half: it fails when a new
 * writer of the deals table skips the gate.
 *
 * SYNTHETIC data only; every run uses its own tagged org.
 */
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("closingGateHoldsEveryClose.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// Signing in is the only thing stubbed on the way to the real org middleware.
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAuthenticated: (req: Record<string, any>, _res: unknown, next: () => void) => {
    req.user = { id: req.headers["x-test-user"] };
    next();
  },
}));

const tag = `cgate${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;
let org: any;

const item = (id: string, title: string, over: Record<string, unknown> = {}) => ({ id, title, required: true, documentRequired: false, ...over });

type Handler = (req: unknown, res: unknown) => Promise<unknown>;
let routes: Record<string, Handler> = {};
function res() {
  const r: any = { statusCode: 200, body: undefined };
  r.status = (c: number) => ((r.statusCode = c), r);
  r.json = (b: unknown) => ((r.body = b), r);
  r.send = (b: unknown) => ((r.body = b), r);
  return r;
}
async function call(route: string, id: number, body: Record<string, unknown>) {
  const out = res();
  await routes[route](
    { params: { id: String(id) }, body, query: {}, organization: org, organizationId: orgId, user: { id: `${tag}-owner` }, headers: {}, ip: "127.0.0.1", socket: {} },
    out,
  );
  return out as { statusCode: number; body: any };
}

/** An in-escrow deal with two closing items open, one done, one due after closing and one optional. */
async function dealWithOpenItems(open = true): Promise<number> {
  const { db } = await import("../../server/db");
  const { deals, dealChecklists, properties } = await import("@shared/schema");
  const [p] = await db.insert(properties).values({ organizationId: orgId, apn: `${tag}-${Math.random().toString(36).slice(2, 8)}`, county: "Llano", state: "TX", sizeAcres: "10" } as never).returning();
  const [d] = await db.insert(deals).values({ organizationId: orgId, propertyId: p.id, type: "disposition", status: "in_escrow" } as never).returning();
  const done = open ? {} : { completed: true };
  await db.insert(dealChecklists).values({
    dealId: d.id,
    items: [
      item("wire", "Confirm the wire by phone", { phase: "closing_day", ...done }),
      item("title", "Title commitment reviewed", { phase: "pre_closing", ...done }),
      item("emd", "Earnest money received", { phase: "under_contract", completed: true }),
      item("record", "Record the deed", { phase: "post_closing" }),
      item("gift", "Send a thank-you note", { required: false, phase: "closing_day" }),
    ],
  } as never);
  return d.id;
}
async function statusOf(id: number) {
  const { storage } = await import("../../server/storage");
  return (await storage.getDeal(orgId, id))?.status;
}

describe.runIf(realDbAvailable)("a deal with required closing items open cannot be closed by any path", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-owner` } as never).returning();
    orgId = org.id;
    const { teamMembers } = await import("@shared/schema");
    await db.insert(teamMembers).values([
      { organizationId: orgId, userId: `${tag}-owner`, displayName: "Ann Owner", role: "owner" },
      { organizationId: orgId, userId: `${tag}-member`, displayName: "Max Member", role: "member" },
      { organizationId: orgId, userId: `${tag}-viewer`, displayName: "Vee Viewer", role: "viewer" },
    ]);
    const app: Record<string, unknown> = {};
    for (const m of ["get", "post", "patch", "put", "delete", "use"]) {
      app[m] = (path: string, ...args: unknown[]) => {
        if (typeof path === "string") routes[`${m.toUpperCase()} ${path}`] = args[args.length - 1] as Handler;
      };
    }
    (await import("../../server/routes-deals")).registerDealRoutes(app as never);
  });

  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    if (!orgId) return;
    await db.execute(sql`DELETE FROM call_transcripts WHERE organization_id = ${orgId}`);
    await db.execute(sql`DELETE FROM activity_events WHERE organization_id = ${orgId}`);
    await db.execute(sql`DELETE FROM leads WHERE organization_id = ${orgId}`);
    // Closing a deal learns a pattern and stamps outcomes in the background.
    await new Promise((r) => setTimeout(r, 1000));
    await db.execute(sql`DELETE FROM ml_training_snapshots WHERE organization_id = ${orgId}`);
    await db.execute(sql`DELETE FROM outcome_telemetry WHERE organization_id = ${orgId}`);
    await db.execute(sql`DELETE FROM model_calibration_log WHERE organization_id = ${orgId}`);
    await db.execute(sql`DELETE FROM activation_events WHERE organization_id = ${orgId}`);
    await db.execute(sql`DELETE FROM deal_patterns WHERE organization_id = ${orgId}`);
    await db.execute(sql`DELETE FROM agent_events WHERE organization_id = ${orgId}`);
    await db.execute(sql`DELETE FROM deal_checklists WHERE deal_id IN (SELECT id FROM deals WHERE organization_id = ${orgId})`);
    await db.execute(sql`DELETE FROM deals WHERE organization_id = ${orgId}`);
    await db.execute(sql`DELETE FROM properties WHERE organization_id = ${orgId}`);
    // audit_log rows are hash-chained and stay, so their org stays as an empty shell.
    await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId} AND NOT EXISTS (SELECT 1 FROM audit_log WHERE organization_id = ${orgId})`);
  });

  const doors: Array<[string, (id: number) => Promise<{ statusCode: number; body: any }>]> = [
    ["the board (PUT)", (id) => call("PUT /api/deals/:id", id, { status: "closed" })],
    ["the swipe (advance-stage)", (id) => call("POST /api/deals/:id/advance-stage", id, {})],
    ["PATCH /stage", (id) => call("PATCH /api/deals/:id/stage", id, { stage: "closed" })],
    ["bulk update", (id) => call("POST /api/deals/bulk-update", id, { ids: [id], updates: { status: "closed" } })],
    ["/api/bulk/deals/update", async (id) => {
      const app = express();
      app.use(express.json());
      app.use((rq, _rs, next) => {
        Object.assign(rq, { organization: org, organizationId: orgId, user: { id: `${tag}-owner` } });
        next();
      });
      app.use("/api/bulk", (await import("../../server/routes-bulk")).default);
      const r = await request(app).post("/api/bulk/deals/update").send({ ids: [id], updates: { status: "closed" } });
      return { statusCode: r.status, body: r.body };
    }],
  ];

  it.each(doors)("%s: refused in plain words naming what is missing, and the deal has not moved", async (_name, close) => {
    const id = await dealWithOpenItems();
    const r = await close(id);
    expect(r.statusCode).toBe(400);
    expect(r.body.message).toBe(
      `Deal #${id} can't be closed yet. Still to do: Confirm the wire by phone; Title commitment reviewed. Finish them on the Tasks tab, or open the deal to close with them open.`,
    );
    expect(r.body.details).toEqual({ blocked: [{ dealId: id, openItems: ["Confirm the wire by phone", "Title commitment reviewed"] }] });
    expect(await statusOf(id)).toBe("in_escrow");
  });

  it.each(doors)("%s: closes once the items are done (what comes after closing does not hold it)", async (_name, close) => {
    const id = await dealWithOpenItems(false);
    const r = await close(id);
    expect(r.statusCode, JSON.stringify(r.body)).toBe(200);
    expect(await statusOf(id)).toBe("closed");
  });

  it("sending the override to any other door changes nothing", async () => {
    const extra = { force: true, closeWithOpenItems: true };
    const id = await dealWithOpenItems();
    const { executeTool } = await import("../../server/ai/tools");
    const { workflowEngine } = await import("../../server/services/workflow-engine");
    const { executionEngine } = await import("../../server/services/executionEngine");
    const engine = workflowEngine as unknown as { executeUpdateRecord: (a: unknown, c: unknown) => Promise<unknown> };
    await call("PUT /api/deals/:id", id, { status: "closed", ...extra });
    await call("POST /api/deals/:id/advance-stage", id, extra);
    await call("POST /api/deals/bulk-update", id, { ids: [id], updates: { status: "closed", ...extra }, ...extra });
    await executeTool("update_deal", { deal_id: id, status: "closed", ...extra }, org, { userId: `${tag}-owner` } as never);
    await engine.executeUpdateRecord(
      { id: "a1", type: "update_record", config: { entityType: "deal", updates: { status: "closed", ...extra }, ...extra } },
      { organizationId: orgId, triggerData: { entityType: "deal", entityId: id }, variables: {} },
    ).catch(() => undefined);
    await executionEngine.getActionExecutor("advance_deal_stage")!({ orgId, agentCodename: "test", action: "advance_deal_stage", input: { dealId: id, newStage: "closed", ...extra } });
    expect(await statusOf(id)).toBe("in_escrow");
  });

  it("a bulk close with one blocked deal moves none of them", async () => {
    const [ready, blocked] = [await dealWithOpenItems(false), await dealWithOpenItems()];
    const r = await call("POST /api/deals/bulk-update", ready, { ids: [ready, blocked], updates: { status: "closed" } });
    expect(r.statusCode).toBe(400);
    expect(r.body.message).toContain(`Deal #${blocked} can't be closed yet`);
    expect([await statusOf(ready), await statusOf(blocked)]).toEqual(["in_escrow", "in_escrow"]);
  });

  it("cancelling is never held", async () => {
    const id = await dealWithOpenItems();
    expect((await call("PUT /api/deals/:id", id, { status: "cancelled" })).statusCode).toBe(200);
    expect(await statusOf(id)).toBe("cancelled");
  });

  const recordsOf = async (id: number) => {
    const { storage } = await import("../../server/storage");
    const audit = (await storage.getAuditLogs(orgId, { entityType: "deal", entityId: id })).filter((a) => a.metadata?.closedWithOpenItems);
    const timeline = (await storage.getActivityEvents(orgId, "deal", id)).filter((e) => e.eventType === "stage_changed");
    return { audit, timeline };
  };

  it("closing with items open leaves them open and records who did it and which ones", async () => {
    const { storage } = await import("../../server/storage");
    const id = await dealWithOpenItems();
    const before = await storage.getDealChecklist(orgId, id);
    expect((await call("PATCH /api/deals/:id/stage", id, { stage: "closed", force: true })).statusCode).toBe(200);
    expect(await statusOf(id)).toBe("closed");
    expect((await storage.getDealChecklist(orgId, id))?.items).toEqual(before?.items);

    const open = ["Confirm the wire by phone", "Title commitment reviewed"];
    const { audit, timeline } = await recordsOf(id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ userId: `${tag}-owner`, changes: { before: { status: "in_escrow" }, after: { status: "closed" } }, metadata: { closedWithOpenItems: open } });
    expect(timeline).toHaveLength(1);
    expect(timeline[0]).toMatchObject({
      userId: `${tag}-owner`,
      description: `Ann Owner closed this deal with 2 required closing items still open: ${open.join("; ")}.`,
    });
  });

  it("the price and date sent with the override are saved with the close; a bad one closes nothing", async () => {
    const { storage } = await import("../../server/storage");
    const id = await dealWithOpenItems();
    const bad = await call("PATCH /api/deals/:id/stage", id, { stage: "closed", force: true, details: { closingDate: "2026-02-31" } });
    expect(bad.statusCode).toBe(400);
    expect(await statusOf(id)).toBe("in_escrow");
    expect((await call("PATCH /api/deals/:id/stage", id, { stage: "closed", force: true, details: { id, acceptedAmount: "12500.00", closingDate: "2026-12-01" } })).statusCode).toBe(200);
    const deal = await storage.getDeal(orgId, id);
    expect(deal).toMatchObject({ status: "closed", acceptedAmount: "12500.00" });
    expect(deal!.closingDate!.toISOString().slice(0, 10)).toBe("2026-12-01");
  });

  it("a close with nothing open records no override, and a refused one records nothing", async () => {
    const done = await dealWithOpenItems(false);
    expect((await call("PATCH /api/deals/:id/stage", done, { stage: "closed", force: true })).statusCode).toBe(200);
    expect(await recordsOf(done)).toEqual({ audit: [], timeline: [] });
    const refused = await dealWithOpenItems();
    await call("PATCH /api/deals/:id/stage", refused, { stage: "closed" });
    expect(await recordsOf(refused)).toEqual({ audit: [], timeline: [] });
  });

  it("no record, no close: when the audit row cannot be written the deal stays where it was", async () => {
    const { storage } = await import("../../server/storage");
    const id = await dealWithOpenItems();
    const spy = vi.spyOn(storage, "createAuditLogEntry").mockRejectedValueOnce(new Error("audit store down"));
    expect((await call("PATCH /api/deals/:id/stage", id, { stage: "closed", force: true })).statusCode).toBe(500);
    spy.mockRestore();
    expect(await statusOf(id)).toBe("in_escrow");
  });

  it("the override needs a person: the repository refuses it with nobody to record", async () => {
    const { storage } = await import("../../server/storage");
    const id = await dealWithOpenItems();
    await expect(storage.updateDeal(id, { status: "closed" }, undefined, orgId, { closeWithOpenItems: true })).rejects.toThrow(/can't be closed yet/);
    expect(await statusOf(id)).toBe("in_escrow");
  });

  it("the override does not lift the usury block", async () => {
    const { db } = await import("../../server/db");
    const { deals } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    const id = await dealWithOpenItems();
    await db.update(deals).set({ analysisResults: { interestRate: 95 } } as never).where(eq(deals.id, id));
    const r = await call("PATCH /api/deals/:id/stage", id, { stage: "closed", force: true });
    expect(r.statusCode).toBe(400);
    expect(r.body.details).toMatchObject({ code: "USURY_VIOLATION", state: "TX" });
    expect(await statusOf(id)).toBe("in_escrow");
  });

  it("through the real org middleware: a viewer cannot close with items open, a member can", async () => {
    const { storage } = await import("../../server/storage");
    const { registerDealRoutes } = await import("../../server/routes-deals");
    const app = express();
    app.use(express.json());
    registerDealRoutes(app as never);
    const close = (id: number, who: string) => request(app).patch(`/api/deals/${id}/stage`).set("x-test-user", `${tag}-${who}`).send({ stage: "closed", force: true });
    const id = await dealWithOpenItems();
    const viewer = await close(id, "viewer");
    expect(viewer.status).toBe(403);
    expect(viewer.body.message).toMatch(/read-only/);
    expect(await statusOf(id)).toBe("in_escrow");
    expect(await recordsOf(id)).toEqual({ audit: [], timeline: [] });

    expect((await close(id, "member")).status).toBe(200);
    expect(await statusOf(id)).toBe("closed");
    expect((await recordsOf(id)).audit[0].userId).toBe(`${tag}-member`);
    expect((await storage.getDealChecklist(orgId, id))?.items.filter((i) => i.completed || i.checkedAt).map((i) => i.id)).toEqual(["emd"]);
  });

  it("Pax's update_deal does not close it either", async () => {
    const { executeTool } = await import("../../server/ai/tools");
    const id = await dealWithOpenItems();
    const r = await executeTool("update_deal", { deal_id: id, status: "closed" }, org, { userId: `${tag}-owner` } as never);
    expect(r.success).toBe(false);
    expect(await statusOf(id)).toBe("in_escrow");
  });

  it("a workflow's update_record fails the step with the items named", async () => {
    const { workflowEngine } = await import("../../server/services/workflow-engine");
    const id = await dealWithOpenItems();
    const engine = workflowEngine as unknown as { executeUpdateRecord: (a: unknown, c: unknown) => Promise<unknown> };
    await expect(
      engine.executeUpdateRecord(
        { id: "a1", type: "update_record", config: { entityType: "deal", updates: { status: "closed" } } },
        { organizationId: orgId, triggerData: { entityType: "deal", entityId: id }, variables: {} },
      ),
    ).rejects.toThrow(/can't be closed yet\. Still to do: Confirm the wire by phone/);
    expect(await statusOf(id)).toBe("in_escrow");
  });

  it("an agent's advance_deal_stage reports the items, and reports no move", async () => {
    const { executionEngine } = await import("../../server/services/executionEngine");
    const id = await dealWithOpenItems();
    const r = await executionEngine.getActionExecutor("advance_deal_stage")!({ orgId, agentCodename: "test", action: "advance_deal_stage", input: { dealId: id, newStage: "closed" } });
    expect(r).toMatchObject({ success: false, sideEffects: [], error: expect.stringContaining("Still to do: Confirm the wire by phone") });
    expect(await statusOf(id)).toBe("in_escrow");
  });

  it("a call transcript that says 'closed' keeps its notes and leaves the stage", async () => {
    const { db } = await import("../../server/db");
    const { callTranscripts, leads } = await import("@shared/schema");
    const { voiceCallAIService } = (await import("../../server/services/voiceCallAI")) as unknown as { voiceCallAIService: { applyCRMUpdates: (id: number, u: unknown) => Promise<unknown> } };
    const id = await dealWithOpenItems();
    const [lead] = await db.insert(leads).values({ organizationId: orgId, firstName: "Ann", lastName: "Fixture", type: "seller" } as never).returning();
    const [t] = await db.insert(callTranscripts).values({ organizationId: orgId, leadId: lead.id, dealId: id, callId: tag, direction: "inbound", callType: "closing", callStartedAt: new Date() } as never).returning();
    await voiceCallAIService.applyCRMUpdates(t.id, { dealUpdates: { status: "closed", notes: "Seller asked about keys" } });
    const { storage } = await import("../../server/storage");
    const deal = await storage.getDeal(orgId, id);
    expect(deal?.status).toBe("in_escrow");
    expect(deal?.notes).toContain("Seller asked about keys");
  });
});
