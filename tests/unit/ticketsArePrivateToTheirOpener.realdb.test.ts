/**
 * A support ticket is private to the person who opened it (founder ruling
 * 2026-12-22, issue #1043).
 *
 * Before: every ticket and case route checked the organization only, so a
 * teammate could read, answer, rate, resolve or close a colleague's ticket by
 * its number, and the Help page listed the whole team's cases.
 *
 * Real routes and storage on PostgreSQL. The model entry points and `sendEmail`
 * are stand-ins. That every route is in this shape is held by
 * ticketRoutesCheckTheOpener.test.ts. Skips without ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import request from "supertest";
import type { Express } from "express";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
useRealDb("ticketsArePrivateToTheirOpener.realdb.test.ts");

const tag = vi.hoisted(() => `privtick${Math.random().toString(36).slice(2, 10)}`);
const H = vi.hoisted(() => ({ orgFor: {} as Record<string, unknown>, resolve: vi.fn() }));
const FOUNDER = `${tag}-founder`;
const FOUNDER_TEAMMATE = `${tag}-fmate`;
const OPENER = `${tag}-opener`;
const LEAVER = `${tag}-leaver`;
const TEAMMATE = `${tag}-mate`;
const OWNER = `${tag}-owner`;
const STRANGER = `${tag}-stranger`;

type Req = { header(n: string): string | undefined; user?: unknown; isFounder?: boolean; organization?: unknown };
vi.mock("../../server/auth", async (importActual) => ({
  ...(await importActual<typeof import("../../server/auth")>()),
  // As clerkAuth: the founder flag is the signed-in person's, never the org's.
  isAuthenticated: (req: Req, _res: unknown, next: () => void) => {
    req.user = { id: req.header("x-test-user"), email: `${req.header("x-test-user")}@example.test` };
    if (req.header("x-test-user") === `${tag}-founder`) req.isFounder = true;
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: Req, _res: unknown, next: () => void) => {
    req.organization = H.orgFor[req.header("x-test-user") ?? ""];
    next();
  },
}));
vi.mock("../../server/services/emailService", async (importActual) => ({
  ...(await importActual<typeof import("../../server/services/emailService")>()),
  sendEmail: vi.fn(async () => ({ success: true, messageId: "m" })),
}));
vi.mock("../../server/ai/supportAgent", async (importActual) => ({
  ...(await importActual<typeof import("../../server/ai/supportAgent")>()),
  processSupportChat: vi.fn(async () => ({ response: "Here is how.", toolsUsed: [], actionsPerformed: [] })),
}));
vi.mock("../../server/ai/paxSupportResolver", async (importActual) => ({
  ...(await importActual<typeof import("../../server/ai/paxSupportResolver")>()),
  resolveTicketWithPax: H.resolve,
}));
vi.mock("../../server/services/paxLearning", () => ({ paxLearningService: { learnFromHumanResolution: vi.fn(async () => null) } }));

describe.runIf(realDbAvailable)("tickets and cases are private to their opener (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
  let app: Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let orgId = 0;
  let founderOrgId = 0;
  let otherOrgId = 0;
  const orgs = () => [orgId, founderOrgId, otherOrgId];

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    const { supportBrainService } = await import("../../server/services/supportBrain");
    vi.spyOn(supportBrainService, "handleMessage").mockResolvedValue({ response: "ok", actionsTaken: [], escalated: false } as never);
    const org = async (name: string, ownerId: string, isFounder = false) =>
      (await db.insert(s.organizations).values({ name, slug: name, ownerId, isFounder }).returning())[0];
    const team = await org(tag, OWNER);
    const founders = await org(`${tag}-f`, FOUNDER, true);
    const other = await org(`${tag}-o`, STRANGER);
    [orgId, founderOrgId, otherOrgId] = [team.id, founders.id, other.id];
    for (const u of [OPENER, LEAVER, TEAMMATE, OWNER]) H.orgFor[u] = team;
    for (const u of [FOUNDER, FOUNDER_TEAMMATE]) H.orgFor[u] = founders;
    H.orgFor[STRANGER] = other;
    await db.insert(s.teamMembers).values([
      { organizationId: orgId, userId: OWNER, role: "owner" },
      { organizationId: orgId, userId: TEAMMATE, role: "admin" },
      { organizationId: orgId, userId: OPENER, role: "member" },
      { organizationId: orgId, userId: LEAVER, role: "member", isActive: false },
    ]);
    const express = (await import("express")).default;
    app = express();
    app.use(express.json());
    (await import("../../server/routes-support-tickets")).registerSupportTicketRoutes(app);
    (await import("../../server/routes-admin")).registerAdminRoutes(app);
    (await import("../../server/routes-communications")).registerCommunicationRoutes(app);
    app.use("/api/pax", (await import("../../server/auth")).isAuthenticated, (await import("../../server/middleware/getOrCreateOrg")).getOrCreateOrg, (await import("../../server/routes-pax-controls")).default);
  });

  afterAll(async () => {
    const inOrgs = (c: import("drizzle-orm").AnyColumn) => orm.inArray(c, orgs());
    await db.delete(s.paxMemory).where(inOrgs(s.paxMemory.organizationId));
    await db.delete(s.knowledgeBaseArticles).where(orm.like(s.knowledgeBaseArticles.slug, `%${tag}%`));
    await db.delete(s.supportTicketMessages).where(orm.inArray(s.supportTicketMessages.ticketId, db.select({ id: s.supportTickets.id }).from(s.supportTickets).where(inOrgs(s.supportTickets.organizationId))));
    await db.delete(s.supportTickets).where(inOrgs(s.supportTickets.organizationId));
    const cases = db.select({ id: s.supportCases.id }).from(s.supportCases).where(inOrgs(s.supportCases.organizationId));
    await db.delete(s.supportMessages).where(orm.inArray(s.supportMessages.caseId, cases));
    await db.delete(s.supportActions).where(orm.inArray(s.supportActions.caseId, cases));
    await db.delete(s.supportCases).where(inOrgs(s.supportCases.organizationId));
    await db.delete(s.activityLog).where(inOrgs(s.activityLog.organizationId));
    await db.delete(s.systemActivity).where(inOrgs(s.systemActivity.orgId));
    await db.delete(s.systemAlerts).where(inOrgs(s.systemAlerts.organizationId));
    await db.delete(s.teamMembers).where(inOrgs(s.teamMembers.organizationId));
    await db.delete(s.organizations).where(inOrgs(s.organizations.id));
  });

  const newTicket = async (userId = OPENER) =>
    (await db.insert(s.supportTickets).values({ organizationId: orgId, userId, subject: "Private subject", description: "Private words", assignedAgent: "pax" }).returning())[0].id;
  const newCase = async (userId = OPENER) =>
    (await db.insert(s.supportCases).values({ organizationId: orgId, userId, subject: "Private case" }).returning())[0].id;
  const ticketRow = async (id: number) => (await db.select().from(s.supportTickets).where(orm.eq(s.supportTickets.id, id)))[0];
  const caseRow = async (id: number) => (await db.select().from(s.supportCases).where(orm.eq(s.supportCases.id, id)))[0];
  const as = (user: string, verb: "get" | "post", path: string, body?: object) => {
    const r = request(app)[verb](path).set("x-test-user", user);
    return body ? r.send(body) : r;
  };

  const ROUTES: Array<["ticket" | "case", "get" | "post", (id: number | string) => string, object?]> = [
    ["ticket", "get", (id) => `/api/support/tickets/${id}`],
    ["ticket", "post", (id) => `/api/support/tickets/${id}/messages`, { message: "And on my phone?" }],
    ["ticket", "post", (id) => `/api/support/tickets/${id}/pax-resolve`],
    ["ticket", "post", (id) => `/api/support/tickets/${id}/close`, { rating: 5 }],
    ["ticket", "post", (id) => `/api/support/tickets/${id}/resolve-human`, { resolution: "Done" }],
    ["case", "get", (id) => `/api/support/cases/${id}`],
    ["case", "post", (id) => `/api/support/cases/${id}/messages`, { message: "And on my phone?" }],
    ["case", "post", (id) => `/api/support/cases/${id}/rate`, { rating: 1 }],
    ["case", "post", (id) => `/api/support/cases/${id}/resolve`],
  ];

  it.each(ROUTES)("%s %s %s: anyone but the opener gets the answer a missing one gets, and changes nothing", async (kind, verb, path, body) => {
    const [make, row] = kind === "ticket" ? [newTicket, ticketRow] : [newCase, caseRow];
    H.resolve.mockReset();
    // The leaver's stays private too: nobody inherits it.
    for (const opener of [OPENER, LEAVER]) {
      const id = await make(opener);
      const before = await row(id);
      for (const user of [TEAMMATE, OWNER, STRANGER, FOUNDER_TEAMMATE]) {
        const theirs = await as(user, verb, path(id), body);
        const missing = await as(user, verb, path(2_000_000_000), body);
        expect([theirs.status, theirs.body], user).toEqual([404, missing.body]);
        expect(missing.status).toBe(404);
      }
      expect(await row(id)).toEqual(before);
    }
    expect(H.resolve).not.toHaveBeenCalled();
    for (const notAnId of ["abc", "12abc", "99999999999", "0"]) expect((await as(OPENER, verb, path(notAnId), body)).status, notAnId).toBe(404);
  });

  it.each(ROUTES)("%s %s %s: the opener still can", async (kind, verb, path, body) => {
    H.resolve.mockReset().mockResolvedValue({ autoResolved: true, escalated: false, confidence: 95, resolutionType: "answer", response: "Pax answer.", toolsUsed: [] });
    const id = await (kind === "ticket" ? newTicket() : newCase());
    const r = await as(OPENER, verb, path(id), body);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  });

  it("the lists are the signed-in person's own", async () => {
    const [ticketId, caseId] = [await newTicket(), await newCase()];
    const mateCase = await newCase(TEAMMATE);
    const ids = async (user: string, path: string) => ((await as(user, "get", path)).body as Array<{ id: number }>).map((x) => x.id);
    expect(await ids(OPENER, "/api/support/tickets")).toContain(ticketId);
    expect(await ids(OPENER, "/api/support/cases")).toContain(caseId);
    expect(await ids(OPENER, "/api/support/cases")).not.toContain(mateCase);
    expect(await ids(TEAMMATE, "/api/support/cases")).toEqual([mateCase]);
    expect(await ids(TEAMMATE, "/api/support/cases?status=closed")).toEqual([]);
    expect(await ids(OWNER, "/api/support/cases")).toEqual([]);
    expect(await ids(OWNER, "/api/support/tickets")).toEqual([]);
  });

  it("the founder's support tools still work, and only for the founder", async () => {
    const id = await newTicket();
    await db.update(s.supportTickets).set({ resolutionType: "escalated" }).where(orm.eq(s.supportTickets.id, id));
    expect((await as(FOUNDER, "get", `/api/support/tickets/${id}`)).body.ticket.id).toBe(id);
    for (const path of ["/api/founder/support/tickets", "/api/founder/escalations"]) {
      const list = await as(FOUNDER, "get", path);
      expect(list.status, path).toBe(200);
      expect(JSON.stringify(list.body), path).toContain("Private subject");
      // A teammate in the founder's own organization is not the founder.
      const mate = await as(FOUNDER_TEAMMATE, "get", path);
      expect(mate.status, path).toBe(403);
      expect(JSON.stringify(mate.body)).not.toContain("Private");
    }
    // A close by the founder lands on the ticket's own organization.
    expect((await as(FOUNDER, "post", `/api/support/tickets/${id}/close`, { resolution: "Closed by us" })).status).toBe(200);
    expect(await ticketRow(id)).toMatchObject({ status: "closed", resolution: "Closed by us", organizationId: orgId });
    const second = await newTicket();
    expect((await as(FOUNDER_TEAMMATE, "post", `/api/founder/escalations/${second}/resolve`, {})).status).toBe(403);
    expect((await ticketRow(second)).status).toBe("open");
    expect((await as(FOUNDER, "post", `/api/founder/escalations/${second}/resolve`, {})).status).toBe(200);
    expect((await ticketRow(second)).status).toBe("resolved");
  });

  it("an escalated ticket is told what happens next, never the draft's promise of a person", async () => {
    H.resolve.mockReset().mockResolvedValue({ autoResolved: false, escalated: true, confidence: 0, resolutionType: "custom", response: "a specialist will follow up shortly", toolsUsed: [] });
    const r = await as(OPENER, "post", `/api/support/tickets/${await newTicket()}/pax-resolve`);
    expect(r.body.escalated).toBe(true);
    expect(r.body.response).toMatch(/passed this ticket to the AcreOS team.*can't tell you when/);
    expect(r.body.response).not.toMatch(/specialist|human|shortly|soon|hours?|minutes?/i);
  });

  it("what Pax noted from a ticket is listed for its opener only, and only the opener can delete it", async () => {
    await db.delete(s.paxMemory).where(orm.eq(s.paxMemory.organizationId, orgId)); // left by the resolve-human case above
    const id = await newTicket();
    const [note] = await db.insert(s.paxMemory).values({
      organizationId: orgId, userId: OWNER, memoryType: "issue_history", key: `ticket_${id}`, value: { summary: "Private words, summarised" } as never, sourceTicketId: id,
    }).returning();
    await db.insert(s.paxMemory).values({ organizationId: orgId, userId: OWNER, memoryType: "preference", key: "likes_short_answers", value: {} as never });
    const keys = async (user: string) => ((await as(user, "get", "/api/ai/memory")).body.memories as Array<{ key: string }>).map((m) => m.key).sort();
    expect(await keys(OPENER)).toEqual(["likes_short_answers", `ticket_${id}`]);
    for (const user of [TEAMMATE, OWNER]) {
      expect(await keys(user)).toEqual(["likes_short_answers"]);
      await request(app).delete(`/api/ai/memory/${note.id}`).set("x-test-user", user);
    }
    expect(await keys(OPENER)).toContain(`ticket_${id}`);
    await request(app).delete(`/api/ai/memory/${note.id}`).set("x-test-user", OPENER);
    expect(await keys(OPENER)).toEqual(["likes_short_answers"]);
  });

  it("the activity feed and What Pax did keep the effect and drop a colleague's ticket", async () => {
    const id = await newTicket();
    await db.insert(s.activityLog).values({
      organizationId: orgId, agentType: "pax", action: "fix_common_issue", entityType: "support_ticket", entityId: id,
      description: "Fix common issue", changes: { before: null, after: { note: "Private words" } } as never,
    });
    for (const path of ["/api/activity-feed", "/api/pax/receipts"]) {
      const rows = async (user: string) => {
        const { body } = await as(user, "get", path);
        return (body.items ?? body) as Array<{ entityType: string; entityId: number }>;
      };
      expect(await rows(OPENER), path).toMatchObject([{ entityType: "support_ticket", entityId: id }]);
      expect(JSON.stringify(await rows(OPENER)), path).toContain("Private words");
      const seen = await rows(OWNER);
      expect(seen, path).toMatchObject([{ entityType: "organization", entityId: orgId, action: "fix_common_issue" }]);
      expect(JSON.stringify(seen), path).not.toContain("Private words");
    }
  });

  it("a draft article written from a ticket cannot be opened by its address; a published one can", async () => {
    const article = (slug: string, isDraft: boolean, isPublished: boolean) =>
      db.insert(s.knowledgeBaseArticles).values({ title: "T", slug, content: "Private words", category: "general", isDraft, isPublished });
    await article(`draft-general-${tag}`, true, false);
    await article(`live-${tag}`, false, true);
    const open = (slug: string) => request(app).get(`/api/support/knowledge-base/${slug}`);
    const draft = await open(`draft-general-${tag}`);
    expect([draft.status, draft.body]).toEqual([404, (await open(`nothing-${tag}`)).body]);
    expect((await open(`live-${tag}`)).status).toBe(200);
  });
});
