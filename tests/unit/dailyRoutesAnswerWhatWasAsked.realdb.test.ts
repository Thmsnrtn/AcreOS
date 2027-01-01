/**
 * Four things a customer does every day, through the REAL registered routes and
 * a real database.
 *
 *  - The Tasks page's Overdue, Today and This week tabs: the server took no
 *    notice of either filter and answered with every task.
 *  - Replying from a lead's email thread, and the routes beside it, act on a
 *    lead of the caller's organization.
 *  - Closing several deals at once records each agent's commission, once, as
 *    closing one deal does.
 *
 * The one mocked piece is the email sender, so nothing here can send. Skips
 * without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

// A throwaway key: the commission list is sealed at rest.
vi.hoisted(() => { process.env.FIELD_ENCRYPTION_KEY ||= "ab".repeat(32); });
const H = vi.hoisted(() => ({ org: null as { id: number; timezone?: string | null } | null, userId: "", sendEmail: vi.fn() }));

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

useRealDb("dailyRoutesAnswerWhatWasAsked");
vi.setConfig({ testTimeout: 90_000, hookTimeout: 240_000 });

const tag = `dra${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

describe.runIf(realDbAvailable)("daily routes (real DB)", () => {
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("@shared/schema");
  let clock: typeof import("../../server/utils/clock").clock;
  let commissions: typeof import("../../server/services/commissionService");
  let orgTodayIso: typeof import("../../server/utils/orgToday").orgTodayIso;
  let org: { id: number };
  let otherOrg: { id: number };
  let agentId = 0;

  const post = (url: string, body: Record<string, unknown>) =>
    request(app).post(url).set("Cookie", "csrf_token=t-token").set("x-csrf-token", "t-token").send(body);
  const newDeal = async (values: Record<string, unknown> = {}) => {
    const [p] = await db.insert(schema.properties).values({ organizationId: org.id, apn: `${tag}-${Math.random().toString(36).slice(2, 9)}`, county: "Llano", state: "TX", sizeAcres: "10" } as never).returning();
    return (await db.insert(schema.deals).values({ organizationId: org.id, propertyId: p.id, type: "acquisition", status: "in_escrow", ...values } as never).returning())[0];
  };
  const dealOf = async (id: number) => (await db.select().from(schema.deals).where(eq(schema.deals.id, id)))[0];
  const newLead = async (values: Record<string, unknown> = {}, orgId = org.id) =>
    (await db.insert(schema.leads).values({ organizationId: orgId, firstName: "Sam", lastName: tag, email: "seller@example.test", ...values } as never).returning())[0];
  const get = (url: string) => request(app).get(url);
  const threadOf = (leadId: number) => db.select().from(schema.leadEmails).where(eq(schema.leadEmails.leadId, leadId));

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    schema = await import("@shared/schema");
    ({ clock } = await import("../../server/utils/clock"));
    commissions = await import("../../server/services/commissionService");
    ({ orgTodayIso } = await import("../../server/utils/orgToday"));
    const makeOrg = async (slug: string) =>
      (await db.insert(schema.organizations).values({ name: slug, slug, ownerId: `${slug}-owner` } as never).returning())[0];
    org = await makeOrg(tag);
    otherOrg = await makeOrg(`${tag}x`);
    await db.insert(schema.teamMembers).values({ organizationId: org.id, userId: `${tag}-owner`, role: "owner" } as never);
    agentId = (await db.insert(schema.teamMembers).values({ organizationId: org.id, userId: `${tag}-va`, role: "va" } as never).returning())[0].id;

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

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    for (const id of [org?.id, otherOrg?.id].filter(Boolean)) {
      await db.execute(sql`DELETE FROM organization_integrations WHERE organization_id = ${id}`);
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

  describe("the task tabs", () => {
    const DAY = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
    const titles = async (query: string) => {
      const res = await get(`/api/tasks${query}`);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return (res.body as { title: string }[]).map((t) => t.title).sort();
    };

    beforeAll(async () => {
      const add = (title: string, dueDate: Date | null, values: Record<string, unknown> = {}, orgId = org.id) =>
        db.insert(schema.tasks).values({ organizationId: orgId, title, dueDate, status: "pending", priority: "medium", createdBy: `${tag}-owner`, ...values } as never);
      await add("late", DAY("2026-11-10"), { priority: "high" });
      await add("late but done", DAY("2026-11-10"), { status: "completed" });
      await add("late but cancelled", DAY("2026-11-10"), { status: "cancelled" });
      await add("today", DAY("2026-11-11"), { status: "in_progress" });
      await add("today, done", DAY("2026-11-11"), { status: "completed" });
      await add("tomorrow", DAY("2026-11-12"));
      await add("sixth day out", DAY("2026-11-17"));
      await add("seventh day out", DAY("2026-11-18"));
      await add("no date", null);
      await add("another organization's", DAY("2026-11-10"), {}, otherOrg.id);
    });

    beforeEach(() => {
      // 9pm on Nov 11 in Chicago; already Nov 12 in UTC.
      H.org = { ...org, timezone: "America/Chicago" };
      vi.spyOn(clock, "now").mockImplementation(() => new Date("2026-11-12T03:00:00.000Z"));
    });

    it("Overdue lists the open tasks due before the organization's own today", async () => {
      expect(await titles("?overdue=true")).toEqual(["late"]);
    });

    it("Today lists what is due today where the customer is, not in UTC", async () => {
      expect(await titles("?due_date=today")).toEqual(["today"]);
      H.org = { ...org, timezone: "UTC" };
      expect(await titles("?due_date=today")).toEqual(["tomorrow"]);
    });

    it("This week lists today and the six days after it", async () => {
      expect(await titles("?due_date=week")).toEqual(["sixth day out", "today", "tomorrow"]);
    });

    it("agrees with the counts on Today", async () => {
      const { body } = await get("/api/tasks/dashboard-summary");
      expect(body).toMatchObject({ overdueCount: 1, dueTodayCount: 1 });
      expect([(await titles("?overdue=true")).length, (await titles("?due_date=today")).length]).toEqual([body.overdueCount, body.dueTodayCount]);
    });

    it("combines with the status and priority filters", async () => {
      expect(await titles("?due_date=today&status=completed")).toEqual(["today, done"]);
      expect(await titles("?overdue=true&status=completed")).toEqual([]);
      expect(await titles("?overdue=true&priority=low")).toEqual([]);
    });

    it("still lists everything when no tab is asked for, and refuses a range it does not know", async () => {
      expect(await titles("")).toHaveLength(9);
      expect((await get("/api/tasks?due_date=month")).status).toBe(400);
    });
  });

  describe("a lead's email thread and message routes", () => {
    const reply = { to: "seller@example.test", subject: "Closing", body: "Noon." };

    it("a reply is sent and filed for a lead of this organization", async () => {
      const lead = await newLead();
      const res = await post(`/api/leads/${lead.id}/emails/reply`, reply);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(H.sendEmail).toHaveBeenCalledTimes(1);
      expect(await threadOf(lead.id)).toHaveLength(1);
    });

    it("answers 'not found' for a lead that is not in it, and sends and stores nothing", async () => {
      const lead = await newLead({}, otherOrg.id);
      const [mail] = await db.insert(schema.leadEmails).values({
        organizationId: org.id, leadId: (await newLead()).id, direction: "inbound", fromEmail: "a@example.test", toEmail: "b@example.test", subject: "Hi",
      } as never).returning();

      expect((await post(`/api/leads/${lead.id}/emails/reply`, reply)).status).toBe(404);
      expect((await get(`/api/leads/${lead.id}/emails`)).status).toBe(404);
      expect((await post(`/api/leads/${lead.id}/emails/mark-read`, { emailIds: [mail.id] })).status).toBe(404);
      expect((await post(`/api/leads/${lead.id}/analyze-message`, { message: "I want to sell this week" })).status).toBe(404);

      expect(H.sendEmail).not.toHaveBeenCalled();
      expect(await threadOf(lead.id)).toEqual([]);
      const [after] = await db.select().from(schema.leadEmails).where(eq(schema.leadEmails.id, mail.id));
      expect(after.readAt).toBeNull();
    });

    it("marks only the named lead's emails as read", async () => {
      const [a, b] = [await newLead(), await newLead()];
      const add = async (leadId: number) => (await db.insert(schema.leadEmails).values({
        organizationId: org.id, leadId, direction: "inbound", fromEmail: "a@example.test", toEmail: "b@example.test", subject: "Hi",
      } as never).returning())[0].id;
      const [mine, theirs] = [await add(a.id), await add(b.id)];
      expect((await post(`/api/leads/${a.id}/emails/mark-read`, { emailIds: [mine, theirs] })).status).toBe(200);
      expect((await threadOf(a.id))[0].readAt).not.toBeNull();
      expect((await threadOf(b.id))[0].readAt).toBeNull();
      expect((await post(`/api/leads/${a.id}/emails/mark-read`, { emailIds: ["x"] })).status).toBe(400);
    });
  });

  describe("a bulk close and the agent's commission", () => {
    const recordsFor = async (dealIds: number[]) =>
      // The account's own year (2027-01-01): on New Year's Eve in the US it is already January in UTC.
      (await commissions.getAgentCommissionSummaries(org.id, Number((await orgTodayIso(org.id)).slice(0, 4))))
        .flatMap((s) => s.records).filter((r) => dealIds.includes(r.dealId))
        .sort((a, b) => a.dealId - b.dealId);
    const until = async <T,>(read: () => Promise<T>, ok: (v: T) => boolean) => {
      let v = await read();
      for (let i = 0; i < 40 && !ok(v); i++) { await new Promise((r) => setTimeout(r, 25)); v = await read(); }
      return v;
    };
    const RATE = { tiers: [{ minDeals: 0, ratePercent: 3, label: "House" }], trackingPeriod: "annual" as const };

    beforeAll(() => commissions.saveCommissionConfig(org.id, RATE));

    it("records each closed deal once, with the figures a single close records", async () => {
      const [single, a, b] = [
        await newDeal({ assignedTo: agentId }),
        await newDeal({ assignedTo: agentId }),
        await newDeal({ assignedTo: agentId }),
      ];
      const one = await request(app).put(`/api/deals/${single.id}`).set("Cookie", "csrf_token=t-token").set("x-csrf-token", "t-token").send({ status: "closed", acceptedAmount: "14250.75" });
      expect(one.status, JSON.stringify(one.body)).toBe(200);
      const [expected] = await until(() => recordsFor([single.id]), (r) => r.length === 1);

      const close = () => post("/api/deals/bulk-stage-update", {
        ids: [a.id, b.id], newStage: "closed", confirmed: true,
        details: [{ id: a.id, acceptedAmount: "14250.75" }, { id: b.id, acceptedAmount: "9000" }],
      });
      expect((await close()).status).toBe(200);

      const records = await recordsFor([a.id, b.id]);
      expect(records.map((r) => [r.dealId, r.teamMemberId, r.salePrice, r.totalOwedCents])).toEqual([
        [a.id, agentId, 1425075, expected.totalOwedCents],
        [b.id, agentId, 900000, 27000],
      ]);
      expect(expected.totalOwedCents).toBe(42752);

      // The same request again, as after a lost answer, with the rates changed
      // and a payment made since: nothing is added, and nothing is worked out again.
      await commissions.recordCommissionPayment(org.id, records[0].id, 10000);
      const paid = await recordsFor([a.id, b.id]);
      await commissions.saveCommissionConfig(org.id, { ...RATE, tiers: [{ ...RATE.tiers[0], ratePercent: 5 }] });
      expect((await close()).status).toBe(200);
      expect((await post("/api/deals/bulk-update", { ids: [a.id, b.id], updates: { status: "closed" } })).status).toBe(200);
      await commissions.saveCommissionConfig(org.id, RATE);
      expect(await recordsFor([a.id, b.id])).toEqual(paid);
      expect(paid.map((r) => r.paidCents)).toEqual([10000, 0]);
    });

    it.each([
      ["/api/deals/bulk-update"],
      ["/api/bulk/deals/update"],
    ])("%s records it too", async (url) => {
      const deal = await newDeal({ assignedTo: agentId, acceptedAmount: "5000" });
      const res = await post(url, { ids: [deal.id], updates: { status: "closed" } });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect((await recordsFor([deal.id])).map((r) => r.totalOwedCents)).toEqual([15000]);
    });

    it("records nothing for an unassigned deal, the agent's own deal, or one with no price", async () => {
      const deals = [
        await newDeal({ acceptedAmount: "5000" }),
        await newDeal({ assignedTo: agentId, acceptedAmount: "5000", dealBook: "own_investment" }),
        await newDeal({ assignedTo: agentId }),
      ];
      const ids = deals.map((d) => d.id);
      expect((await post("/api/deals/bulk-stage-update", { ids, newStage: "closed", confirmed: true })).status).toBe(200);
      expect(await recordsFor(ids)).toEqual([]);
    });

    it("undoing the bulk close takes the unpaid commission back, and keeps one that was paid on", async () => {
      const [unpaid, paid] = [await newDeal({ assignedTo: agentId, acceptedAmount: "5000" }), await newDeal({ assignedTo: agentId, acceptedAmount: "5000" })];
      const ids = [unpaid.id, paid.id];
      const close = () => post("/api/deals/bulk-stage-update", { ids, newStage: "closed", confirmed: true });
      expect((await close()).status).toBe(200);
      const before = await recordsFor(ids);
      expect(before).toHaveLength(2);
      await commissions.recordCommissionPayment(org.id, before[1].id, 4000);

      const undo = await post("/api/deals/bulk-stage-undo", { previousStates: ids.map((id) => ({ id, previousStage: "in_escrow" })) });
      expect(undo.status, JSON.stringify(undo.body)).toBe(200);
      expect((await dealOf(unpaid.id)).status).toBe("in_escrow");
      expect((await recordsFor(ids)).map((r) => [r.dealId, r.paidCents])).toEqual([[paid.id, 4000]]);

      // Closed again: owed again, and what was already paid still counts.
      expect((await close()).status).toBe(200);
      expect((await recordsFor(ids)).map((r) => [r.dealId, r.totalOwedCents, r.paidCents, r.status])).toEqual([
        [unpaid.id, 15000, 0, "owed"],
        [paid.id, 15000, 4000, "partial"],
      ]);
    });
  });
});
