/**
 * A customer whose account is read-only can always STOP outreach and can always
 * take a copy of their records, through the real routes, the real gates and a
 * real database. Starting, resuming and editing stay refused.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("stoppingOutreachIsAlwaysAllowed.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: { user?: unknown; header: (n: string) => string | undefined }, _res: unknown, next: () => void) => {
    const id = req.header("x-test-user");
    req.user = { id, email: `${id}@stop.test` };
    next();
  },
}));
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));

const tag = `sto${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const owner = `${tag}-owner`;
const as = { "x-test-user": owner };
const soon = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

const READ_ONLY = {
  "a payment past due": { subscriptionStatus: "past_due", subscriptionPaused: false, subscriptionPauseEndsAt: null, dunningStage: "restricted" },
  "a paused subscription": { subscriptionStatus: "active", subscriptionPaused: true, subscriptionPauseEndsAt: soon, dunningStage: "none" },
};

describe.runIf(realDbAvailable)("stopping outreach", () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let orgId = 0;
  const id = { lead: 0, lead2: 0, sequence: 0, enrollment: 0, enrollment2: 0, campaign: 0, workflow: 0, task: 0, letter: 0, shipment: 0 };

  beforeAll(async () => {
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-campaigns")).registerCampaignRoutes(app);
    (await import("../../server/routes-communications")).registerCommunicationRoutes(app);
    (await import("../../server/routes-leads")).registerLeadRoutes(app);
    (await import("../../server/routes-import-export")).registerImportExportRoutes(app);
    (await import("../../server/routes-outreach-mail")).registerOutreachMailRoutes(app);
    (await import("../../server/routes-team-messaging")).registerTeamMessagingRoutes(app);
    (await import("../../server/routes-platform-features")).registerPlatformFeatureRoutes(app);
    const { isAuthenticated } = await import("../../server/auth");
    const { getOrCreateOrg } = await import("../../server/middleware/getOrCreateOrg");
    app.use("/api/pax", isAuthenticated, getOrCreateOrg, (await import("../../server/routes-pax-controls")).default);

    const { users } = await import("@shared/models/auth");
    await db.insert(users).values({ id: owner, email: `${owner}@stop.test` });
    [{ id: orgId }] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: owner, subscriptionTier: "pro" } as never).returning();
    await db.insert(s.teamMembers).values({ organizationId: orgId, userId: owner, role: "owner", isActive: true });
    const newLead = async () => (await db.insert(s.leads).values({ organizationId: orgId, type: "seller", firstName: "Ada", lastName: "Reed", email: "ada@example.test", status: "new" } as never).returning())[0].id;
    id.lead = await newLead();
    id.lead2 = await newLead();
    [{ id: id.sequence }] = await db.insert(s.campaignSequences).values({ organizationId: orgId, name: tag }).returning();
    await db.insert(s.sequenceSteps).values({ sequenceId: id.sequence, stepNumber: 1, channel: "email", content: "x" });
    const enroll = async () => (await db.insert(s.sequenceEnrollments).values({ sequenceId: id.sequence, leadId: id.lead }).returning())[0].id;
    id.enrollment = await enroll();
    id.enrollment2 = await enroll();
    [{ id: id.campaign }] = await db.insert(s.campaigns).values({ organizationId: orgId, name: tag, type: "email" } as never).returning();
    [{ id: id.workflow }] = await db.insert(s.workflows).values({ organizationId: orgId, name: tag, trigger: { event: "lead.created" }, actions: [] } as never).returning();
    [{ id: id.task }] = await db.insert(s.scheduledTasks).values({ organizationId: orgId, name: tag, type: "workflow", config: { workflowId: id.workflow }, schedule: "daily" } as never).returning();
    [{ id: id.letter }] = await db.insert(s.offerLetters).values({ organizationId: orgId, offerAmount: "1000", letterContent: "x" } as never).returning();
    [{ id: id.shipment }] = await db.insert(s.mailShipments).values({ organizationId: orgId, pieceType: "postcard_4x6", speed: "standard", pieceCount: 1, perPieceCents: 0, totalCents: 0, leavesAt: soon } as never).returning();
  });
  afterAll(async () => {
    if (!db) return;
    const { users } = await import("@shared/models/auth");
    await db.delete(s.sequenceEnrollments).where(eq(s.sequenceEnrollments.sequenceId, id.sequence));
    await db.delete(s.sequenceSteps).where(eq(s.sequenceSteps.sequenceId, id.sequence));
    // audit_log is hash-chained and cannot be deleted, so the org that wrote one stays as an empty shell.
    await deleteOrgRows(db, [orgId]).catch(() => undefined);
    await db.delete(users).where(eq(users.id, owner));
    const { pool } = await import("../../server/db");
    await pool.end();
  });
  // Everything on again before each test.
  beforeEach(async () => {
    await db.update(s.campaignSequences).set({ isActive: true }).where(eq(s.campaignSequences.id, id.sequence));
    await db.update(s.sequenceEnrollments).set({ status: "active" }).where(eq(s.sequenceEnrollments.sequenceId, id.sequence));
    await db.update(s.campaigns).set({ status: "active" }).where(eq(s.campaigns.id, id.campaign));
    await db.update(s.workflows).set({ isActive: true }).where(eq(s.workflows.id, id.workflow));
    await db.update(s.scheduledTasks).set({ status: "active" }).where(eq(s.scheduledTasks.id, id.task));
    await db.update(s.offerLetters).set({ status: "queued" }).where(eq(s.offerLetters.id, id.letter));
    // Its time has passed: that is what a held mailing looks like.
    await db.update(s.mailShipments).set({ status: "queued", leavesAt: new Date(Date.now() - 60_000) }).where(eq(s.mailShipments.id, id.shipment));
    await db.update(s.leads).set({ doNotContact: false }).where(inArray(s.leads.id, [id.lead, id.lead2]));
  });

  const send = (method: string, url: string, body?: object) =>
    request(app)[method.toLowerCase() as "post" | "put" | "patch" | "delete"](url).set(as).send(body);
  const one = async (q: Promise<Array<Record<string, unknown>>>) => (await q)[0];

  describe.each(Object.entries(READ_ONLY))("with %s", (_name, state) => {
    beforeEach(() => db.update(s.organizations).set(state as never).where(eq(s.organizations.id, orgId)));

    it("each way of stopping works, and really stops it", async () => {
      const ok = async (method: string, url: string, body: object) => {
        const r = await send(method, url, body);
        expect(r.status, `${method} ${url} ${JSON.stringify(r.body)}`).toBe(200);
      };
      await ok("PUT", `/api/sequences/${id.sequence}`, { isActive: false });
      await ok("POST", `/api/enrollments/${id.enrollment}/pause`, {});
      await ok("POST", `/api/enrollments/${id.enrollment2}/cancel`, {});
      await ok("PUT", `/api/campaigns/${id.campaign}`, { status: "paused" });
      await ok("POST", `/api/workflows/${id.workflow}/toggle`, { isActive: false });
      await ok("POST", `/api/scheduled-tasks/${id.task}/pause`, {});
      await ok("POST", `/api/outreach/mail/cancel/${id.shipment}`, { reason: "changed my mind" });
      await ok("PUT", `/api/offer-letters/${id.letter}`, { status: "draft" });
      await ok("PATCH", `/api/leads/${id.lead}/consent`, { tcpaConsent: false, optOutReason: "asked us to stop" });
      await ok("PUT", `/api/leads/${id.lead2}`, { doNotContact: true });
      await ok("POST", "/api/pax/pause", { until: "3d" });

      expect((await one(db.select().from(s.campaignSequences).where(eq(s.campaignSequences.id, id.sequence)))).isActive).toBe(false);
      expect((await one(db.select().from(s.sequenceEnrollments).where(eq(s.sequenceEnrollments.id, id.enrollment)))).status).toBe("paused");
      expect((await one(db.select().from(s.sequenceEnrollments).where(eq(s.sequenceEnrollments.id, id.enrollment2)))).status).toBe("cancelled");
      expect((await one(db.select().from(s.campaigns).where(eq(s.campaigns.id, id.campaign)))).status).toBe("paused");
      expect((await one(db.select().from(s.workflows).where(eq(s.workflows.id, id.workflow)))).isActive).toBe(false);
      expect((await one(db.select().from(s.scheduledTasks).where(eq(s.scheduledTasks.id, id.task)))).status).toBe("paused");
      expect((await one(db.select().from(s.mailShipments).where(eq(s.mailShipments.id, id.shipment)))).status).toBe("cancelled");
      expect((await one(db.select().from(s.offerLetters).where(eq(s.offerLetters.id, id.letter)))).status).toBe("draft");
      const leads = await db.select().from(s.leads).where(inArray(s.leads.id, [id.lead, id.lead2]));
      expect(leads.map((l) => l.doNotContact)).toEqual([true, true]);
    });

    it("do not contact, in bulk", async () => {
      const r = await send("POST", "/api/leads/bulk-update", { ids: [id.lead, id.lead2], updates: { doNotContact: true } });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      const leads = await db.select().from(s.leads).where(inArray(s.leads.id, [id.lead, id.lead2]));
      expect(leads.map((l) => l.doNotContact)).toEqual([true, true]);
    });

    it.each([
      ["turning a sequence on", "PUT", (): string => `/api/sequences/${id.sequence}`, { isActive: true }],
      ["turning a sequence off while renaming it", "PUT", (): string => `/api/sequences/${id.sequence}`, { isActive: false, name: "new" }],
      ["turning a sequence off while changing its steps", "PUT", (): string => `/api/sequences/${id.sequence}`, { isActive: false, steps: [] }],
      ["an empty sequence edit", "PUT", (): string => `/api/sequences/${id.sequence}`, {}],
      ["deleting a sequence", "DELETE", (): string => `/api/sequences/${id.sequence}`, {}],
      ["resuming an enrollment", "POST", (): string => `/api/enrollments/${id.enrollment}/resume`, {}],
      ["enrolling a lead", "POST", (): string => `/api/sequences/${id.sequence}/enroll`, { leadId: 1 }],
      ["starting a campaign", "PUT", (): string => `/api/campaigns/${id.campaign}`, { status: "active" }],
      ["pausing a campaign while rewriting it", "PUT", (): string => `/api/campaigns/${id.campaign}`, { status: "paused", content: "new" }],
      ["turning a workflow on", "POST", (): string => `/api/workflows/${id.workflow}/toggle`, { isActive: true }],
      ["flipping a workflow without saying which way", "POST", (): string => `/api/workflows/${id.workflow}/toggle`, {}],
      ["resuming a scheduled task", "POST", (): string => `/api/scheduled-tasks/${id.task}/resume`, {}],
      ["queueing an offer letter", "PUT", (): string => `/api/offer-letters/${id.letter}`, { status: "queued" }],
      ["recording consent", "PATCH", (): string => `/api/leads/${id.lead}/consent`, { tcpaConsent: true, consentSource: "manual" }],
      ["lifting do not contact", "PUT", (): string => `/api/leads/${id.lead}`, { doNotContact: false }],
      ["editing a lead alongside do not contact", "PUT", (): string => `/api/leads/${id.lead}`, { doNotContact: true, firstName: "New" }],
      ["resuming Pax", "POST", (): string => "/api/pax/resume", {}],
    ] as const)("%s is still refused", async (_what, method, url, body) => {
      const r = await send(method, url(), body);
      expect(r.status, JSON.stringify(r.body)).toBe(402);
    });

    it("the customer can take a copy of their records", async () => {
      const started = await send("POST", "/api/export/everything", {});
      expect(started.status, JSON.stringify(started.body)).toBe(202);
      expect(started.body.jobId).toBeGreaterThan(0);
      const whole = await send("POST", "/api/export/full", {});
      expect(whole.status, JSON.stringify(whole.body).slice(0, 300)).toBe(200);
    });
  });

  it("an account that is not read-only still cannot cancel a mailing whose hold is over", async () => {
    await db.update(s.organizations).set({ subscriptionStatus: "active", subscriptionPaused: false, subscriptionPauseEndsAt: null, dunningStage: "none" } as never).where(eq(s.organizations.id, orgId));
    expect((await send("POST", `/api/outreach/mail/cancel/${id.shipment}`, {})).status).toBe(400);
  });
});
