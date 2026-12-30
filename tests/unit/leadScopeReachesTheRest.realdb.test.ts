/**
 * The assigned-leads rule on the rest of what a team member reads: comments,
 * @mentions, the activity log, Pax's cards and observations, live and stored
 * alerts, the weekly digest, the morning brief and what Pax did.
 *
 * A member limited to their own leads does not get what is about a colleague's
 * lead, and a page is filled with what they may see. Each case also reads as
 * someone who is not limited, for whom nothing changed.
 *
 * Real database, real routes, real socket fan-out. Sign-in, the plan gate and
 * the email provider are stand-ins. Skips without ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import request from "supertest";
import type { Express } from "express";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
useRealDb("leadScopeReachesTheRest.realdb.test.ts");

const tag = vi.hoisted(() => `restscope${Math.random().toString(36).slice(2, 10)}`);
const H = vi.hoisted(() => ({ org: null as unknown, sendEmail: vi.fn(async (_m: { to: string; subject: string; html: string }) => ({ success: true })) }));
const OWNER = `${tag}-owner`;
const ADA = `${tag}-ada`; // admin: not limited
const ANA = `${tag}-ana`; // va: limited by role
const BEN = `${tag}-ben`; // va: limited by role
const PEOPLE = [OWNER, ADA, ANA, BEN];
const EVERYONE_ELSE = [OWNER, ADA];

type Req = { header(n: string): string | undefined; user?: unknown; organization?: unknown };
vi.mock("../../server/auth", async (importActual) => ({
  ...(await importActual<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Req, _res: unknown, next: () => void) => {
    req.user = { id: req.header("x-test-user") };
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: Req, _res: unknown, next: () => void) => {
    req.organization = H.org;
    next();
  },
}));
vi.mock("../../server/services/usageLimits", async (importActual) => ({
  ...(await importActual<typeof import("../../server/services/usageLimits")>()),
  checkTeamMessagingAccess: async () => true,
}));
vi.mock("../../server/services/emailService", async (importActual) => ({
  ...(await importActual<typeof import("../../server/services/emailService")>()),
  sendEmail: H.sendEmail,
  emailService: { sendEmail: H.sendEmail },
}));

describe.runIf(realDbAvailable)("the assigned-leads rule reaches the rest (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });
  let app: Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let orgId = 0;
  const member: Record<string, number> = {};
  const lead = { ana: 0, ben: 0 };
  const property = { ana: 0, ben: 0, nobody: 0 };
  const deal = { ana: 0, ben: 0 };
  const inbox: Record<string, Array<{ type: string; payload: Record<string, unknown> }>> = {};
  const BEN_LEAD = `Bo Quill-${tag}`;

  const as = (userId: string) => ({
    get: (url: string) => request(app).get(url).set("x-test-user", userId),
    post: (url: string, body: object = {}) => request(app).post(url).set("x-test-user", userId).send(body),
    patch: (url: string, body: object = {}) => request(app).patch(url).set("x-test-user", userId).send(body),
    delete: (url: string) => request(app).delete(url).set("x-test-user", userId),
  });
  const ids = (rows: Array<{ id: number }>) => rows.map((r) => r.id);
  const viewer = () => ({ scope: { assignedTo: member[ANA] }, userId: ANA });
  const bells = async () =>
    (await db.select({ u: s.notifications.userId, m: s.notifications.message }).from(s.notifications).where(orm.eq(s.notifications.organizationId, orgId)));

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    const [org] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: OWNER }).returning();
    orgId = org.id;
    H.org = org;
    const { users } = await import("../../shared/models/auth");
    await db.insert(users).values(PEOPLE.map((id) => ({ id, email: `${id}@example.test` })));
    for (const userId of PEOPLE) {
      const role = userId === OWNER ? "owner" : userId === ADA ? "admin" : "va";
      const displayName = userId.slice(tag.length + 1);
      member[userId] = (await db.insert(s.teamMembers).values({ organizationId: orgId, userId, role, displayName, email: `${displayName}@${tag}.test` }).returning())[0].id;
    }
    for (const [who, userId, firstName] of [["ana", ANA, "Ivy"], ["ben", BEN, "Bo"]] as const) {
      lead[who] = (await db.insert(s.leads).values({
        organizationId: orgId, firstName, lastName: `Quill-${tag}`, type: "seller", assignedTo: member[userId], nurturingStage: "hot", source: `source-${who}`,
      }).returning())[0].id;
    }
    for (const who of ["ana", "ben", "nobody"] as const) {
      property[who] = (await db.insert(s.properties).values({
        organizationId: orgId, apn: randomUUID().slice(0, 8), county: "Mohave", state: "AZ", sizeAcres: "1", address: `${who} road`, sellerId: who === "nobody" ? null : lead[who],
      }).returning())[0].id;
    }
    for (const who of ["ana", "ben"] as const) {
      deal[who] = (await db.insert(s.deals).values({ organizationId: orgId, propertyId: property[who], type: "acquisition", status: "offer_sent", offerDate: new Date(), offerAmount: "1000" }).returning())[0].id;
    }

    const express = (await import("express")).default;
    const { isAuthenticated } = await import("../../server/auth");
    const { getOrCreateOrg } = await import("../../server/middleware/getOrCreateOrg");
    app = express();
    app.use(express.json());
    const signedIn = [isAuthenticated, getOrCreateOrg];
    app.use("/api/pax", ...signedIn, (await import("../../server/routes-pax-insights")).default);
    app.use("/api/pax", ...signedIn, (await import("../../server/routes-pax-controls")).default);
    app.use("/api/comments", (await import("../../server/routes-comments")).default);
    app.use("/api/today/briefs", ...signedIn, (await import("../../server/routes-today-briefs")).default);
    app.use("/api/today", ...signedIn, (await import("../../server/routes-today")).default);
    app.use("/api/realtime", ...signedIn, (await import("../../server/routes-realtime")).default);
    app.use("/api/portfolio-sentinel", ...signedIn, (await import("../../server/routes-portfolio-sentinel")).default);
    (await import("../../server/routes-ai")).registerAIRoutes(app);
    (await import("../../server/routes-core-ai")).registerCoreAIRoutes(app);
    (await import("../../server/routes-ai-operations")).registerAIOperationsRoutes(app);
    (await import("../../server/routes-communications")).registerCommunicationRoutes(app);
    (await import("../../server/routes-team-messaging")).registerTeamMessagingRoutes(app);
    (await import("../../server/routes-admin")).registerAdminRoutes(app);
    (await import("../../server/routes-micro-features")).registerMicroFeatureRoutes(app);
    (await import("../../server/routes-crm-extras")).registerCRMExtrasRoutes(app);

    const { wsServer } = await import("../../server/websocket");
    const { clients } = wsServer as unknown as { clients: Map<string, unknown> };
    const socket = (key: string, userId: string, organizationId: number) =>
      clients.set(key, {
        id: key, userId, organizationId, isFounder: false, lastPing: Date.now(),
        subscribedChannels: new Set([`org:${organizationId}`, `user:${userId}`]),
        ws: { readyState: 1, send: (raw: string) => inbox[key].push(JSON.parse(raw)) },
      });
    for (const userId of PEOPLE) socket(userId, userId, orgId);
    socket(`${OWNER}@other`, OWNER, orgId + 1_000_000); // the owner, looking at another organization they belong to
  });

  const clear = async () => {
    for (const t of [
      s.entityComments, s.notifications, s.activityLog, s.activityEvents, s.paxNudges, s.paxObservations, s.portfolioAlerts, s.systemAlerts, s.pendingActions,
      s.paxMorningBriefs, s.digestSubscriptions,
    ]) await db.delete(t).where(orm.eq(t.organizationId, orgId));
  };

  afterAll(async () => {
    await clear();
    const conversations = db.select({ id: s.teamConversations.id }).from(s.teamConversations).where(orm.eq(s.teamConversations.organizationId, orgId));
    await db.delete(s.teamMessages).where(orm.inArray(s.teamMessages.conversationId, conversations));
    for (const t of [s.teamConversations, s.tasks, s.deals, s.properties, s.leads, s.teamMembers]) await db.delete(t).where(orm.eq(t.organizationId, orgId));
    await db.delete(s.organizations).where(orm.eq(s.organizations.id, orgId));
    const { users } = await import("../../shared/models/auth");
    await db.delete(users).where(orm.inArray(users.id, PEOPLE));
  });

  beforeEach(async () => {
    await clear();
    for (const key of [...PEOPLE, `${OWNER}@other`]) inbox[key] = [];
    H.sendEmail.mockClear();
  });

  describe("comments", () => {
    it("a record Ana may not see answers as one that does not exist: list, post and delete", async () => {
      for (const [type, id] of [["lead", lead.ben], ["property", property.ben], ["deal", deal.ben]] as const) {
        const hers = await as(ANA).get(`/api/comments/${type}/${id}`);
        const missing = await as(ANA).get(`/api/comments/${type}/2000000000`);
        expect(hers.status, type).toBe(404);
        expect(hers.body, type).toEqual(missing.body);
        const posted = await as(ANA).post(`/api/comments/${type}/${id}`, { content: "hello" });
        expect(posted.status, type).toBe(404);
        expect(posted.body, type).toEqual((await as(ANA).post(`/api/comments/${type}/2000000000`, { content: "hello" })).body);
      }
      expect(await db.select().from(s.entityComments).where(orm.eq(s.entityComments.organizationId, orgId))).toEqual([]);

      // One she wrote while the lead was hers.
      const [old] = await db.insert(s.entityComments).values({ organizationId: orgId, entityType: "lead", entityId: lead.ben, userId: ANA, content: "x" }).returning();
      const refused = await as(ANA).delete(`/api/comments/${old.id}`);
      expect(refused.status).toBe(404);
      expect(refused.body).toEqual((await as(ANA).delete("/api/comments/2000000000")).body);
      expect(await db.select().from(s.entityComments).where(orm.eq(s.entityComments.organizationId, orgId))).toHaveLength(1);
    });

    it("the owner, an admin and Ben use the thread as before, and Ana uses hers", async () => {
      for (const who of [OWNER, ADA, BEN]) {
        const posted = await as(who).post(`/api/comments/lead/${lead.ben}`, { content: "hi" });
        expect(posted.status, who).toBe(201);
        expect((await as(who).get(`/api/comments/lead/${lead.ben}`)).status, who).toBe(200);
        expect((await as(who).delete(`/api/comments/${posted.body.comment.id}`)).status, who).toBe(200);
      }
      expect((await as(OWNER).get("/api/comments/lead/2000000000")).body).toEqual({ comments: [], nextCursor: null, hasMore: false });
      expect((await as(ANA).post(`/api/comments/lead/${lead.ana}`, { content: "hi" })).status).toBe(201);
      expect((await as(ANA).get(`/api/comments/property/${property.nobody}`)).status).toBe(200);
    });

    it("a comment on Ana's lead that names Ben's is left out, and her pages are still full", async () => {
      const say = (content: string) => ({ organizationId: orgId, entityType: "lead", entityId: lead.ana, userId: OWNER, content });
      const plain = ids(await db.insert(s.entityComments).values(Array.from({ length: 25 }, (_, i) => say(`note ${i}`))).returning());
      await db.insert(s.entityComments).values(Array.from({ length: 30 }, () => say(`Same as ${BEN_LEAD}`)));
      const first = (await as(ANA).get(`/api/comments/lead/${lead.ana}`)).body;
      expect(ids(first.comments)).toEqual(plain.slice(5).reverse());
      expect(first.hasMore).toBe(true);
      const rest = (await as(ANA).get(`/api/comments/lead/${lead.ana}?cursor=${first.nextCursor}`)).body;
      expect(ids(rest.comments)).toEqual(plain.slice(0, 5).reverse());
      expect(rest).toMatchObject({ hasMore: false, nextCursor: null });
      expect((await as(OWNER).get(`/api/comments/lead/${lead.ana}`)).body.comments[0].content).toContain(BEN_LEAD);
    });
  });

  describe("@mentions", () => {
    it("in a comment: someone who may not see the lead is not notified, and the author is told", async () => {
      const res = await as(OWNER).post(`/api/comments/lead/${lead.ben}`, { content: "@ana @ben @ada she said yes" });
      expect(res.status).toBe(201);
      expect(res.body.notNotified).toEqual(["ana"]);
      await vi.waitFor(async () => expect((await bells()).map((b) => b.u).sort()).toEqual([ADA, BEN].sort()));
      expect((await as(OWNER).post(`/api/comments/lead/${lead.ana}`, { content: "@ana call her" })).body.notNotified).toEqual([]);
      await vi.waitFor(async () => expect((await bells()).map((b) => b.u)).toContain(ANA));
    });

    it("in an activity note: neither a bell nor an email", async () => {
      const { processMentions } = await import("../../server/services/mentionService");
      const told = await processMentions(orgId, "@ana @ben @ada she said yes", { entityType: "lead", entityId: lead.ben, authorName: "O" });
      expect([...told].sort()).toEqual([member[ADA], member[BEN]].sort());
      expect((await bells()).map((b) => b.u).sort()).toEqual([ADA, BEN].sort());
      await vi.waitFor(() => expect(H.sendEmail.mock.calls.map(([m]) => m.to.split("@")[0]).sort()).toEqual(["ada", "ben"]));
    });

    // Until 2026-12-28 only limited members were kept out; an admin who was not in the conversation still got its words.
    it("in a conversation: nobody who is not in it is sent its words, whatever their role", async () => {
      const [c] = await db.insert(s.teamConversations).values({ organizationId: orgId, name: "#deals", isDirect: false, createdBy: OWNER, participantIds: [OWNER, BEN] }).returning();
      const res = await as(OWNER).post(`/api/team-messaging/conversations/${c.id}/messages`, { body: "@ana @ben @ada Bo signed" });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ body: "@ana @ben @ada Bo signed", notNotified: expect.arrayContaining(["ana", "ada"]) });
      expect(res.body.notNotified).toHaveLength(2);
      expect((await bells()).map((b) => b.u)).toEqual([BEN]);
    });

    it("someone who has left the team is not notified, in a comment or a conversation", async () => {
      const left = `${tag}-left`;
      const [gone] = await db.insert(s.teamMembers).values({ organizationId: orgId, userId: left, role: "admin", displayName: "leo", email: `leo@${tag}.test`, isActive: false }).returning();
      try {
        const [c] = await db.insert(s.teamConversations).values({ organizationId: orgId, name: "#old", isDirect: false, createdBy: OWNER, participantIds: [OWNER, BEN, left] }).returning();
        expect((await as(OWNER).post(`/api/team-messaging/conversations/${c.id}/messages`, { body: "@leo @ben Bo signed" })).status).toBe(201);
        expect((await as(OWNER).post(`/api/comments/lead/${lead.ben}`, { content: "@leo @ben she said yes" })).status).toBe(201);
        await vi.waitFor(async () => expect(await bells()).toHaveLength(2));
        expect((await bells()).map((b) => b.u)).toEqual([BEN, BEN]);
      } finally {
        await db.delete(s.teamMembers).where(orm.eq(s.teamMembers.id, gone.id));
      }
    });
  });

  describe("the activity log", () => {
    const entry = (over: Partial<typeof s.activityLog.$inferInsert>, minute: number) => ({
      organizationId: orgId, action: "did", entityType: "organization", entityId: orgId, description: "Did it", userId: OWNER, createdAt: new Date(Date.now() - 6 * 3_600_000 + minute * 60_000), ...over,
    });
    const seed = async () => {
      const hers = ids(await db.insert(s.activityLog).values([
        entry({ entityType: "lead", entityId: lead.ana }, 1), entry({ description: "Exported a report" }, 2), entry({ entityType: "property", entityId: property.ana }, 3),
      ]).returning());
      const [ask] = await db.insert(s.pendingActions).values({ organizationId: orgId, status: "executed", toolName: "send_email", args: { lead_id: lead.ben }, contentHash: "x", expiresAt: new Date() }).returning();
      // Newer than all of hers, and more of them than one read takes.
      await db.insert(s.activityLog).values(Array.from({ length: 130 }, (_, i) =>
        entry([
          { entityType: "lead", entityId: lead.ben }, { entityType: "property", entityId: property.ben }, { entityType: "deal", entityId: deal.ben },
          { description: `Texted ${BEN_LEAD}` }, { metadata: { leadId: lead.ben } },
          { entityType: "pending_action", entityId: ask.id }, { metadata: { pendingActionId: ask.id } },
        ][i % 7], 10 + i)));
      return hers.reverse();
    };

    it("Ana's page is filled with what is hers; the owner's and an admin's are unchanged", async () => {
      const hers = await seed();
      expect(ids((await as(ANA).get("/api/activity-feed?limit=2")).body)).toEqual(hers.slice(0, 2));
      expect(ids((await as(ANA).get("/api/activity-feed?limit=2&offset=2")).body)).toEqual(hers.slice(2));
      const newest = ids(await db.select().from(s.activityLog).where(orm.eq(s.activityLog.organizationId, orgId)).orderBy(orm.desc(s.activityLog.createdAt)).limit(20));
      for (const who of EVERYONE_ELSE) expect(ids((await as(who).get("/api/activity-feed?limit=20")).body), who).toEqual(newest);
    });

    it("the Activity page: Ana's pages, and whether there are more, are over what is hers; nobody else's changed", async () => {
      const event = (over: Partial<typeof s.activityEvents.$inferInsert>, minute: number) => ({
        organizationId: orgId, entityType: "lead", entityId: lead.ana, eventType: "email_sent", description: "Sent it", userId: OWNER, eventDate: new Date(Date.now() - 6 * 3_600_000 + minute * 60_000), ...over,
      });
      const hers = ids(await db.insert(s.activityEvents).values([
        event({}, 1), event({ entityType: "property", entityId: property.ana, eventType: "call_made" }, 2), event({ entityType: "deal", entityId: deal.ana }, 3),
      ]).returning()).reverse();
      await db.insert(s.activityEvents).values(Array.from({ length: 130 }, (_, i) =>
        event([
          { entityId: lead.ben }, { entityType: "property", entityId: property.ben }, { entityType: "deal", entityId: deal.ben },
          { description: `Emailed ${BEN_LEAD}` }, { metadata: { leadId: lead.ben } },
        ][i % 5], 10 + i)));
      const page = async (who: string, query: string) => {
        const res = await as(who).get(`/api/activity?${query}`);
        expect(res.status, who).toBe(200);
        return { ids: ids(res.body.events), hasMore: res.body.hasMore, total: res.body.total };
      };
      // How many there are in all is a figure about everyone's leads, so she gets none.
      expect(await page(ANA, "limit=2")).toEqual({ ids: hers.slice(0, 2), hasMore: true, total: null });
      expect(await page(ANA, "limit=2&offset=2")).toEqual({ ids: hers.slice(2), hasMore: false, total: null });
      expect(await page(ANA, "eventTypes=call_made")).toEqual({ ids: [hers[1]], hasMore: false, total: null });
      expect(JSON.stringify((await as(ANA).get("/api/activity?limit=100")).body)).not.toContain(BEN_LEAD);
      const newest = ids(await db.select().from(s.activityEvents).where(orm.eq(s.activityEvents.organizationId, orgId)).orderBy(orm.desc(s.activityEvents.eventDate)).limit(20));
      for (const who of EVERYONE_ELSE) expect(await page(who, "limit=20"), who).toEqual({ ids: newest, hasMore: true, total: 133 });
    });

    it("one record's activity: none for one that is not hers, and hers as before", async () => {
      await seed();
      const events = async (who: string, type: string, id: number) => ids((await as(who).get(`/api/activity/${type}/${id}`)).body.events);
      for (const [type, id] of [["lead", lead.ben], ["property", property.ben], ["deal", deal.ben]] as const) {
        expect(await events(ANA, type, id), type).toEqual([]);
        expect((await events(ADA, type, id)).length, type).toBeGreaterThan(0);
      }
      expect(await events(ANA, "lead", lead.ana)).toHaveLength(1);
    });

    it("the dashboard's recent activity and Pax's answer about the team follow it too", async () => {
      const hers = await seed();
      const { storage } = await import("../../server/storage");
      expect(ids((await storage.getDashboardStats(orgId, viewer())).recentActivity)).toEqual(hers);
      expect((await storage.getDashboardStats(orgId)).recentActivity).toHaveLength(10);
      const { readTeamActivityForPax } = await import("../../server/services/paxAccountReads");
      const said = JSON.stringify(await readTeamActivityForPax(orgId, { days: 90, viewer: viewer() }));
      expect(said).toContain("Exported a report");
      expect(said).not.toContain(BEN_LEAD);
      expect(JSON.stringify(await readTeamActivityForPax(orgId, { days: 90 }))).toContain(BEN_LEAD);
    });
  });

  describe("what Pax shows", () => {
    const card = async (over: Partial<typeof s.paxNudges.$inferInsert>) =>
      (await db.insert(s.paxNudges).values({ organizationId: orgId, content: "c", category: "opportunity", priority: 1, ...over }).returning())[0].id;

    it("cards: Ana gets five of hers past Ben's, and cannot dismiss, snooze or finish his", async () => {
      const [task] = await db.insert(s.tasks).values({ organizationId: orgId, title: "Call", createdBy: BEN, entityType: "lead", entityId: lead.ben }).returning();
      const his = [
        await card({ entityType: "lead", entityId: lead.ben }), await card({ entityType: "deal", entityId: deal.ben }), await card({ content: `${BEN_LEAD} just replied` }),
        await card({ entityType: "task", entityId: task.id }), await card({ entityType: "call_transcript", entityId: 1 }), await card({ entityType: "lead", content: "40 new leads this month" }),
      ];
      const hers = [];
      for (let i = 0; i < 6; i++) hers.push(await card(i % 2 ? { entityType: "lead", entityId: lead.ana, priority: 3 } : { priority: 3 }));
      expect(ids((await as(ANA).get("/api/ai/nudges")).body)).toEqual(hers.slice(0, 5));
      expect(ids((await as(OWNER).get("/api/ai/nudges")).body)).toEqual(his.slice(0, 5));

      const row = async (id: number) => (await db.select().from(s.paxNudges).where(orm.and(orm.eq(s.paxNudges.id, id), orm.eq(s.paxNudges.organizationId, orgId))))[0];
      const before = await row(his[0]);
      expect((await as(ANA).post(`/api/ai/nudges/${his[0]}/dismiss`)).body).toEqual({ success: true });
      expect((await as(ANA).patch(`/api/pax/nudges/${his[0]}/snooze`)).body.success).toBe(true);
      expect((await as(ANA).patch(`/api/pax/nudges/${his[0]}/action`)).body).toEqual({ success: true });
      expect(await row(his[0])).toEqual(before);
      await as(ANA).post(`/api/ai/nudges/${hers[0]}/dismiss`);
      expect((await row(hers[0])).dismissedAt).not.toBeNull();
      await as(ADA).post(`/api/ai/nudges/${his[0]}/dismiss`);
      expect((await row(his[0])).dismissedAt).not.toBeNull();
    });

    it("observations: the list, the badge and the live stream leave out Ben's, one by one or counted together", async () => {
      const saw = async (metadata: Record<string, unknown>, title = "t") =>
        (await db.insert(s.paxObservations).values({ organizationId: orgId, type: "opportunity", confidenceScore: 90, title, description: "d", notificationType: "passive", metadata: metadata as never }).returning())[0].id;
      const hers = [await saw({ relatedEntityType: "lead", relatedEntityId: lead.ana }), await saw({ dataPoints: { leadIds: [lead.ana] } }), await saw({})];
      const his = [
        await saw({ relatedEntityType: "lead", relatedEntityId: lead.ben }), await saw({ dataPoints: { leadIds: [lead.ana, lead.ben] } }), await saw({ dataPoints: { dealIds: [deal.ben] } }), await saw({}, `${BEN_LEAD} went quiet`),
      ];
      const list = async (who: string) => ids((await as(who).get("/api/pax/observations")).body.observations).sort();
      const badge = async (who: string) => Number((await as(who).get("/api/pax/observations?unread=true")).body.count);
      expect(await list(ANA)).toEqual([...hers].sort());
      expect(await badge(ANA)).toBe(3);
      expect(await list(OWNER)).toEqual([...hers, ...his].sort());
      expect(await badge(OWNER)).toBe(7);
      expect(ids((await as(ANA).get("/api/pax/insights")).body.observations).sort()).toEqual([...hers].sort());
      await as(ANA).post(`/api/pax/observations/${his[0]}/acknowledge`);
      expect((await db.select().from(s.paxObservations).where(orm.and(orm.eq(s.paxObservations.id, his[0]), orm.eq(s.paxObservations.organizationId, orgId))))[0].status).toBe("detected");

      const { pushObservationSSE } = await import("../../server/routes-ai");
      const streams = (globalThis as unknown as { __paxObsClients: Map<number, Map<unknown, string>> }).__paxObsClients;
      const got: string[] = [];
      streams.set(orgId, new Map(PEOPLE.map((p) => [{ write: () => got.push(p) }, p])));
      const { handleDomainEvent } = await import("../../server/services/paxNudges");
      await handleDomainEvent({ organizationId: orgId, eventType: "lead.responded", payload: { leadId: lead.ben, leadName: BEN_LEAD } });
      expect(got).toEqual([OWNER, ADA, BEN]);
      got.length = 0;
      await pushObservationSSE(orgId, {}, { kind: "no_record" });
      expect(got).toEqual(PEOPLE);
      streams.delete(orgId);
    });

    it("recent offers: only those on a property Ana may know about", async () => {
      const offers = async (who: string) => ids((await as(who).get("/api/pax/insights")).body.expiringOffers).sort();
      expect(await offers(ANA)).toEqual([deal.ana]);
      expect(await offers(OWNER)).toEqual([deal.ana, deal.ben].sort());
    });
  });

  describe("alerts", () => {
    it("live alerts: the list and the unread count are over what Ana may see", async () => {
      const { realtimeAlertsService } = await import("../../server/services/realtimeAlerts");
      const push = (title: string, metadata?: Record<string, unknown>) =>
        realtimeAlertsService.pushAlert({ type: "system", title, message: "m", priority: "high", organizationId: orgId, metadata });
      await push("hers", { leadId: lead.ana });
      for (let i = 0; i < 25; i++) await push("his", i % 2 ? { leadId: lead.ben } : { note: `${BEN_LEAD} wrote` });
      const list = (await as(ANA).get("/api/realtime/alerts?limit=5")).body;
      expect(list.alerts.map((a: { title: string }) => a.title)).toEqual(["hers"]);
      expect(list.unreadCount).toBe(1);
      expect((await as(ANA).get("/api/realtime/alerts/count")).body.count).toBe(1);
      const full = (await as(OWNER).get("/api/realtime/alerts?limit=5")).body;
      expect([full.alerts.length, full.unreadCount]).toEqual([5, 26]);
      expect((await as(OWNER).get("/api/realtime/alerts/count")).body.count).toBe(26);
    });

    it("portfolio alerts: by the property's lead, on both routes, in the page, the counts and the writes", async () => {
      const alert = async (propertyId: number, severity: string) =>
        (await db.insert(s.portfolioAlerts).values({ organizationId: orgId, propertyId, alertType: "tax_due", severity, title: "Taxes" }).returning())[0].id;
      const his = [await alert(property.ben, "critical"), await alert(property.ben, "critical")];
      const hers = [await alert(property.ana, "high"), await alert(property.nobody, "low")];
      const page = (await as(ANA).get("/api/ai/portfolio/alerts?withTotal=1&limit=1")).body;
      expect(ids(page.alerts)).toEqual([hers[0]]);
      expect(page).toMatchObject({ total: 2, bySeverity: { high: 1, low: 1 } });
      expect((await as(OWNER).get("/api/ai/portfolio/alerts?withTotal=1")).body.total).toBe(4);
      expect(ids((await as(ANA).get("/api/portfolio-sentinel/alerts")).body.alerts)).toEqual(hers);
      expect(ids((await as(ADA).get("/api/portfolio-sentinel/alerts")).body.alerts).sort()).toEqual([...his, ...hers].sort());
      expect((await as(ANA).get(`/api/portfolio-sentinel/property/${property.ben}/alerts`)).body).toEqual({ alerts: [] });
      expect((await as(ANA).get(`/api/portfolio-sentinel/alerts/${his[0]}/suggest`)).body).toEqual((await as(ANA).get("/api/portfolio-sentinel/alerts/2000000000/suggest")).body);

      expect((await as(ANA).patch(`/api/ai/portfolio/alerts/${his[0]}`, { action: "dismiss" })).status).toBe(404);
      expect((await as(ANA).patch(`/api/ai/portfolio/alerts/${his[0]}`, { action: "resolve", resolution: "x" })).status).toBe(404);
      expect((await as(ANA).patch(`/api/portfolio-sentinel/alerts/${his[0]}/dismiss`)).status).toBe(404);
      expect((await as(ANA).patch(`/api/portfolio-sentinel/alerts/${his[0]}/resolve`, { resolution: "x" })).status).toBe(404);
      const [still] = await db.select().from(s.portfolioAlerts).where(orm.and(orm.eq(s.portfolioAlerts.id, his[0]), orm.eq(s.portfolioAlerts.organizationId, orgId)));
      expect(still.status).toBe("active");
      expect((await as(ANA).patch(`/api/portfolio-sentinel/alerts/${hers[0]}/dismiss`)).status).toBe(200);
      expect((await as(ADA).patch(`/api/portfolio-sentinel/alerts/${his[0]}/dismiss`)).status).toBe(200);
    });

    it("stored alerts: Ana's page is filled past the ones about Ben's leads", async () => {
      const at = (n: number) => new Date(Date.UTC(2026, 11, 1, 0, n));
      const hers = ids(await db.insert(s.systemAlerts).values([1, 2, 3].map((n) => ({ organizationId: orgId, type: "trial_ending", title: "t", message: "m", status: "new", createdAt: at(n) }))).returning());
      await db.insert(s.systemAlerts).values(Array.from({ length: 60 }, (_, i) => ({ organizationId: orgId, type: `lead_aging_${lead.ben}`, title: "t", message: "m", status: "new", createdAt: at(10 + i) })));
      const page = (await as(ANA).get("/api/monitor/alerts?limit=2")).body;
      expect(ids(page.alerts)).toEqual(hers.slice(1).reverse());
      expect((await as(OWNER).get("/api/monitor/alerts?limit=2")).body.alerts.every((a: { type: string }) => a.type.startsWith("lead_aging_"))).toBe(true);
    });
  });

  it("the weekly digest: a limited member's is over their own leads and asks, with the rest left out", async () => {
    const { actionContentHash } = await import("../../server/utils/actionContentHash");
    const ask = (leadId: number, hours: number) => {
      const args = { lead_id: leadId, subject: "a", message: "b" };
      return { organizationId: orgId, status: "pending", toolName: "send_email", args, contentHash: actionContentHash("send_email", args), expiresAt: new Date(Date.now() + hours * 3_600_000) };
    };
    const [, , hers] = await db.insert(s.pendingActions).values([ask(lead.ben, 1), ask(lead.ana, 9), ask(lead.ana, 5)]).returning();
    await db.insert(s.digestSubscriptions).values([ANA, OWNER].map((userId) => ({ organizationId: orgId, userId, frequency: "weekly", emailEnabled: true })));
    const { digestService } = await import("../../server/services/digest");
    const mine = await digestService.generateWeeklyDigest(orgId, viewer());
    expect(mine.leads).toEqual({ new: 1, bySegment: { hot: 1 }, topSources: [{ source: "source-ana", count: 1 }] });
    expect(mine.paxWaiting).toEqual({ count: 2, oldestExpiresAt: hers.expiresAt });
    expect([mine.paxDid, mine.campaigns.responded, mine.campaigns.responseRate]).toEqual([null, null, null]);
    const everyone = await digestService.generateWeeklyDigest(orgId);
    expect([everyone.leads.new, everyone.paxWaiting.count, everyone.paxDid]).toEqual([2, 3, { recordChanges: 0, rulesRan: 0, approvedSends: 0 }]);

    // The job, for these two subscribers only: each email is made for the person it goes to.
    vi.spyOn(digestService, "getSubscriptionsNeedingDigest").mockResolvedValue([ANA, OWNER].map((userId) => ({ userId, organizationId: orgId })));
    expect(await digestService.processWeeklyDigests()).toEqual({ sent: 2, failed: 0, skipped: 0 });
    const mail = Object.fromEntries(H.sendEmail.mock.calls.map(([m]) => [m.to.split("@")[0], m.html]));
    expect(mail.ana).toMatch(/\(2, oldest expires/);
    expect(mail.owner).toMatch(/\(3, oldest expires/);
    for (const label of ["Responses logged", "Rules ran", "Record changes on its own"]) {
      expect(mail.ana, label).not.toContain(label);
      expect(mail.owner, label).toContain(label);
    }
    expect(mail.ana).not.toMatch(/null|undefined|NaN/);
  });

  it("the morning brief: Ana's counts never reach the organization's row, and she is not shown it", async () => {
    const stored = () => db.select().from(s.paxMorningBriefs).where(orm.eq(s.paxMorningBriefs.organizationId, orgId));
    const first = await as(ANA).get("/api/today?tz=0");
    expect(first.status).toBe(200);
    const cardOf = (body: Record<string, unknown>) => Object.values(body).find((v) => !!v && typeof v === "object" && "archive" in v) as { id: number | null; archive: boolean };
    expect(cardOf(first.body)).toMatchObject({ id: null, dismissed: false, archive: false });
    expect(await stored()).toEqual([]);

    const card = cardOf((await as(OWNER).get("/api/today?tz=0")).body);
    const [row] = await stored();
    expect(card).toMatchObject({ id: row.id, archive: true });
    expect(JSON.stringify(row.sections)).toMatch(/2 (new )?leads/i);
    await as(ANA).get("/api/today?tz=0");
    expect(await stored()).toEqual([row]);

    for (const url of ["/api/today/briefs", `/api/today/briefs/${row.id}`]) {
      expect((await as(ANA).get(url)).status, url).toBe(403);
      expect((await as(ADA).get(url)).status, url).toBe(200);
    }
    for (const act of ["dismiss", "restore"]) expect((await as(ANA).post(`/api/today/briefs/${row.id}/${act}`)).status, act).toBe(403);
    expect(await stored()).toEqual([row]);
    expect((await as(ADA).post(`/api/today/briefs/${row.id}/dismiss`)).status).toBe(200);
  });

  it("What Pax did: rows written in one millisecond are not lost at the edge of a page, from a new or an older cursor", async () => {
    const micro = (n: number) => orm.sql`timestamp '2026-12-01 10:00:00.123000' + ${n} * interval '1 microsecond'`;
    const made: number[] = [];
    for (const n of [100, 200, 300, 400, 500]) {
      made.push((await db.insert(s.activityLog).values({ organizationId: orgId, agentType: "pax", action: "did", entityType: "organization", entityId: orgId, description: `r${n}`, createdAt: micro(n) as never }).returning())[0].id);
    }
    for (const who of [OWNER, ANA]) {
      const seen: number[] = [];
      let cursor: string | null = null;
      do {
        const page: { items: Array<{ id: number }>; nextCursor: string | null } = (await as(who).get(`/api/pax/receipts?limit=2${cursor ? `&cursor=${cursor}` : ""}`)).body;
        seen.push(...ids(page.items));
        cursor = page.nextCursor;
      } while (cursor && seen.length < 10);
      expect(seen, who).toEqual([...made].reverse());
    }
    // As written before today: milliseconds and the id.
    const older = Buffer.from(`${Date.UTC(2026, 11, 1, 10, 0, 0, 123)}:${made[3]}`).toString("base64url");
    expect(ids((await as(OWNER).get(`/api/pax/receipts?cursor=${older}`)).body.items)).toEqual([made[2], made[1], made[0]]);
    // The row it names is gone: the time in the cursor stands in.
    await db.delete(s.activityLog).where(orm.and(orm.eq(s.activityLog.id, made[3]), orm.eq(s.activityLog.organizationId, orgId)));
    const later = Buffer.from(`${Date.UTC(2026, 11, 1, 10, 0, 0, 124)}:${made[3]}`).toString("base64url");
    expect(ids((await as(OWNER).get(`/api/pax/receipts?cursor=${later}`)).body.items)).toEqual([made[4], made[2], made[1], made[0]]);
  });

  it("a live message to one person stays in the organization it is about", async () => {
    const { storage } = await import("../../server/storage");
    await storage.createNotification({ organizationId: orgId, userId: OWNER, type: "system", title: "t" });
    expect(inbox[OWNER].map((m) => m.type)).toEqual(["notification.new"]);
    expect(inbox[`${OWNER}@other`]).toEqual([]);
    const { proposePendingAction } = await import("../../server/services/approvalKernel");
    await proposePendingAction({ organizationId: orgId, toolName: "send_email", args: { lead_id: lead.ben, subject: "a", message: "b" } });
    expect(inbox[OWNER].some((m) => m.type === "notification")).toBe(true);
    expect(inbox[`${OWNER}@other`]).toEqual([]);
  });
});
