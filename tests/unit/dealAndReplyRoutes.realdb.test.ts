/**
 * Two customer writes, through the REAL registered routes and a real database.
 *
 *  - POST /api/deals/bulk-stage-update carries each deal's agreed price and
 *    closing date, validates them, and still closes a deal that has none.
 *  - POST /api/send-email (a reply from the Inbox) carried no reply-to, stored
 *    nothing on the lead's thread, took any lead number from anyone, and
 *    answered a refused send with a 500 the screen could not explain. The one
 *    mocked piece is the email sender, so nothing here can send.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

const H = vi.hoisted(() => ({ org: null as { id: number } | null, userId: "", sendEmail: vi.fn() }));

vi.mock("../../server/utils/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/utils/logger")>()),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Request, _res: Response, next: NextFunction) => { Object.assign(req, { user: { id: H.userId } }); next(); },
}));
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>()),
  getOrCreateOrg: (req: Request, _res: Response, next: NextFunction) => { Object.assign(req, { organization: H.org, organizationId: H.org?.id }); next(); },
}));
vi.mock("../../server/services/emailService", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/services/emailService")>();
  return { ...real, sendEmail: H.sendEmail, emailService: Object.assign(Object.create(real.emailService), { sendEmail: H.sendEmail }) };
});
vi.mock("../../server/services/dealLifecycleEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/dealLifecycleEvents")>()),
  recordDealTransitionEvidence: vi.fn(),
}));

useRealDb("dealAndReplyRoutes");
vi.setConfig({ testTimeout: 90_000, hookTimeout: 240_000 });

const tag = `drr${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

describe.runIf(realDbAvailable)("deal and reply routes (real DB)", () => {
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("@shared/schema");
  let org: { id: number };
  let otherOrg: { id: number };
  let assistantId = 0;

  const post = (url: string, body: Record<string, unknown>) =>
    request(app).post(url).set("Cookie", "csrf_token=t-token").set("x-csrf-token", "t-token").send(body);
  const newDeal = async (values: Record<string, unknown> = {}) => {
    const [p] = await db.insert(schema.properties).values({ organizationId: org.id, apn: `${tag}-${Math.random().toString(36).slice(2, 9)}`, county: "Llano", state: "TX", sizeAcres: "10" } as never).returning();
    return (await db.insert(schema.deals).values({ organizationId: org.id, propertyId: p.id, type: "acquisition", status: "in_escrow", ...values } as never).returning())[0];
  };
  const dealOf = async (id: number) => (await db.select().from(schema.deals).where(eq(schema.deals.id, id)))[0];
  const newLead = async (values: Record<string, unknown> = {}, orgId = org.id) =>
    (await db.insert(schema.leads).values({ organizationId: orgId, firstName: "Sam", lastName: tag, email: "seller@example.test", ...values } as never).returning())[0];
  const threadOf = (leadId: number) => db.select().from(schema.leadEmails).where(eq(schema.leadEmails.leadId, leadId));

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    schema = await import("@shared/schema");
    const makeOrg = async (slug: string) =>
      (await db.insert(schema.organizations).values({ name: slug, slug, ownerId: `${slug}-owner` } as never).returning())[0];
    org = await makeOrg(tag);
    otherOrg = await makeOrg(`${tag}x`);
    await db.insert(schema.teamMembers).values({ organizationId: org.id, userId: `${tag}-owner`, role: "owner" } as never);
    assistantId = (await db.insert(schema.teamMembers).values({ organizationId: org.id, userId: `${tag}-va`, role: "va" } as never).returning())[0].id;

    const { registerRoutes } = await import("../../server/routes");
    const { installBodyParsers } = await import("../../server/middleware/bodyParsing");
    const { default: cookieParser } = await import("cookie-parser");
    app = express();
    installBodyParsers(app);
    app.use(cookieParser());
    await registerRoutes(http.createServer(app), app);
  });

  beforeEach(() => {
    H.org = org;
    H.userId = `${tag}-owner`;
    H.sendEmail.mockReset().mockResolvedValue({ success: true, messageId: "m-1" });
  });

  afterAll(async () => {
    for (const id of [org?.id, otherOrg?.id].filter(Boolean)) {
      await db.execute(sql`DELETE FROM tasks WHERE organization_id = ${id}`);
      await db.execute(sql`DELETE FROM deals WHERE organization_id = ${id}`);
      await db.execute(sql`DELETE FROM properties WHERE organization_id = ${id}`);
      await db.execute(sql`DELETE FROM lead_emails WHERE organization_id = ${id}`);
      await db.execute(sql`DELETE FROM leads WHERE organization_id = ${id}`);
      await db.execute(sql`DELETE FROM team_members WHERE organization_id = ${id}`);
      await db.execute(sql`DELETE FROM activity_events WHERE organization_id = ${id}`);
      await db.execute(sql`DELETE FROM activity_log WHERE organization_id = ${id}`);
      // audit_log is hash-chained and cannot be deleted, so an org that wrote one stays as an empty shell.
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id} AND NOT EXISTS (SELECT 1 FROM audit_log WHERE organization_id = ${id})`);
    }
  });

  describe("bulk stage move", () => {
    it("writes the price and closing date it was given, and closes a deal that has none", async () => {
      const [a, b] = [await newDeal({ offerAmount: "15000" }), await newDeal({ offerAmount: "9000" })];
      const res = await post("/api/deals/bulk-stage-update", {
        ids: [a.id, b.id], newStage: "closed", confirmed: true,
        details: [{ id: a.id, acceptedAmount: "14250.75", closingDate: "2026-11-03" }, { id: b.id }],
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const after = await dealOf(a.id);
      expect([after.status, Number(after.acceptedAmount), after.closingDate?.toISOString()]).toEqual(["closed", 14250.75, "2026-11-03T00:00:00.000Z"]);
      expect(await dealOf(b.id)).toMatchObject({ status: "closed", acceptedAmount: null, closingDate: null });
    });

    it("a move with no details at all still works", async () => {
      const deal = await newDeal();
      expect((await post("/api/deals/bulk-stage-update", { ids: [deal.id], newStage: "closed", confirmed: true })).status).toBe(200);
      expect((await dealOf(deal.id)).status).toBe("closed");
    });

    it.each([
      ["a price of $0", { acceptedAmount: "0" }],
      ["a negative price", { acceptedAmount: "-5" }],
      ["words for a price", { acceptedAmount: "ten" }],
      ["a day that does not exist", { closingDate: "2026-02-30" }],
    ])("refuses %s, and moves nothing", async (_what, bad) => {
      const deal = await newDeal();
      const res = await post("/api/deals/bulk-stage-update", { ids: [deal.id], newStage: "closed", confirmed: true, details: [{ id: deal.id, ...bad }] });
      expect(res.status).toBe(400);
      expect((await dealOf(deal.id)).status).toBe("in_escrow");
    });

    it("refuses details for a deal that is not in the move", async () => {
      const [moved, other] = [await newDeal(), await newDeal()];
      const res = await post("/api/deals/bulk-stage-update", { ids: [moved.id], newStage: "closed", confirmed: true, details: [{ id: other.id, acceptedAmount: "5" }] });
      expect(res.status).toBe(400);
      expect((await dealOf(other.id)).acceptedAmount).toBeNull();
    });
  });

  describe("a task due today, in the customer's evening", () => {
    // 10:30 pm on November 3 in Chicago; already November 4 in UTC, where the server runs.
    const evening = Date.parse("2026-11-04T04:30:00.000Z");
    const ids: Record<string, number> = {};
    beforeAll(async () => {
      await db.update(schema.organizations).set({ timezone: "America/Chicago" }).where(eq(schema.organizations.id, org.id));
      org = (await db.select().from(schema.organizations).where(eq(schema.organizations.id, org.id)))[0];
      for (const day of ["2026-11-01", "2026-11-02", "2026-11-03", "2026-11-04"]) {
        ids[day] = (await db.insert(schema.tasks).values({ organizationId: org.id, createdBy: "t", title: `Due ${day}`, status: "pending", priority: "medium", entityType: "none", dueDate: new Date(`${day}T00:00:00.000Z`) } as never).returning())[0].id;
      }
    });
    beforeEach(async () => {
      const { setSimulatedClockOffset } = await import("../../server/utils/clock");
      setSimulatedClockOffset(evening - Date.now());
    });
    afterEach(async () => {
      const { setSimulatedClockOffset } = await import("../../server/utils/clock");
      setSimulatedClockOffset(0);
    });

    it("the task summary calls it due today, not overdue", async () => {
      const { body } = await request(app).get("/api/tasks/dashboard-summary");
      expect(body.dueToday.map((t: { id: number }) => t.id)).toEqual([ids["2026-11-03"]]);
      expect(body.overdue.map((t: { id: number }) => t.id)).toEqual([ids["2026-11-01"], ids["2026-11-02"]]);
    });

    it("the Today queue shows its own day, and tomorrow's task is not in it yet", async () => {
      const { body } = await request(app).get("/api/today");
      const shown = Object.fromEntries((body.queue as { id: string; description: string }[]).filter((i) => i.id.startsWith("task-")).map((i) => [i.id, i.description]));
      // 2027-01-01: a row's id names its day too, so a task moved to another day comes back after Done.
      expect(shown).toEqual({
        [`task-${ids["2026-11-01"]}.2026-11-01`]: "Overdue · Due Nov 1",
        [`task-${ids["2026-11-02"]}.2026-11-02`]: "Overdue · Due Nov 2",
        [`task-${ids["2026-11-03"]}.2026-11-03`]: "Due Nov 3",
      });
    });

    it("Pax counts the two that are overdue", async () => {
      const { getSystemContext } = await import("../../server/services/aiContextAggregator");
      expect((await getSystemContext(org.id)).quickActions).toContain("Complete 2 overdue tasks");
    });

    it("a task an automation makes for tomorrow is due tomorrow on the customer's calendar", async () => {
      const { workflowEngine } = await import("../../server/services/workflow-engine");
      const make = Reflect.get(workflowEngine, "executeCreateTask") as (action: unknown, context: unknown) => Promise<{ taskId: number }>;
      const { taskId } = await make.call(workflowEngine, { config: { title: "Call back", dueInDays: 1 } }, { organizationId: org.id, variables: {}, triggerData: { entityType: "none" } });
      const [task] = await db.select().from(schema.tasks).where(eq(schema.tasks.id, taskId));
      expect(task.dueDate?.toISOString()).toBe("2026-11-04T00:00:00.000Z");
    });
  });

  describe("a reply from the Inbox", () => {
    const reply = (leadId?: unknown) =>
      post("/api/send-email", { to: "seller@example.test", subject: "Re: closing", text: "Noon.", html: "<p>Noon.</p>", leadId });

    it("carries the lead's reply-to, goes out on the customer's own identity, and is on the lead's thread", async () => {
      const lead = await newLead();
      const res = await reply(lead.id);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const { generateReplyToAddress } = await import("../../server/services/inboundEmailService");
      const replyTo = generateReplyToAddress(lead.id, org.id);
      expect(H.sendEmail).toHaveBeenCalledTimes(1);
      expect(H.sendEmail.mock.calls[0][0]).toMatchObject({ to: "seller@example.test", replyTo, organizationId: org.id, purpose: "counterparty" });
      expect(await threadOf(lead.id)).toMatchObject([
        { organizationId: org.id, direction: "outbound", fromEmail: replyTo, toEmail: "seller@example.test", subject: "Re: closing", bodyText: "Noon.", messageId: "m-1" },
      ]);
    });

    it("a refused send says why in a 4xx, and leaves nothing on the thread", async () => {
      const lead = await newLead();
      H.sendEmail.mockResolvedValue({ success: false, error: "Connect your email in Settings to send this." });
      const res = await reply(lead.id);
      expect(res.status).toBe(422);
      expect(res.body.message).toBe("Connect your email in Settings to send this.");
      expect(await threadOf(lead.id)).toEqual([]);
    });

    it("a lead that is deleted, not in this organization, or not a lead number, is refused before anything is sent", async () => {
      const theirs = await newLead({}, otherOrg.id);
      const deleted = await newLead({ deletedAt: new Date() });
      for (const lead of [theirs, deleted]) expect((await reply(lead.id)).status).toBe(404);
      for (const bad of ["7", 0, 1.5]) expect((await reply(bad)).status).toBe(400);
      expect(H.sendEmail).not.toHaveBeenCalled();
      expect(await threadOf(theirs.id)).toEqual([]);
    });

    it("a member limited to assigned leads can reply to their own, and to no other", async () => {
      H.userId = `${tag}-va`;
      const [mine, unassigned] = [await newLead({ assignedTo: assistantId }), await newLead()];
      expect((await reply(unassigned.id)).status).toBe(403);
      expect(H.sendEmail).not.toHaveBeenCalled();
      expect((await reply(mine.id)).status).toBe(200);
      expect(H.sendEmail).toHaveBeenCalledTimes(1);
    });

    it("mail with no lead still sends as before", async () => {
      expect((await reply()).status).toBe(200);
      expect(H.sendEmail.mock.calls[0][0].replyTo).toBeUndefined();
    });
  });
});
