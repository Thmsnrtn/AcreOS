/**
 * The list of asks and the messages sent to a whole team follow the
 * assigned-leads rule: a member limited to their own leads does not see, count
 * or act on what is about a colleague's lead, or what came out of a ticket
 * someone else opened. Everyone else sees what they always saw.
 *
 * Real database, real routes, real socket fan-out: each person has a stand-in
 * socket in the real server, and what lands on it is what is asserted. The
 * push provider and sign-in are stand-ins. That every org-wide send is classed
 * is orgWideSendsAreClassed.test.ts. Skips without ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import request from "supertest";
import type { Express } from "express";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
useRealDb("teamMessagesFollowLeadScope.realdb.test.ts");

const tag = vi.hoisted(() => `teamscope${Math.random().toString(36).slice(2, 10)}`);
const H = vi.hoisted(() => ({ org: null as unknown, orgId: 0, pushed: [] as string[] }));
const OWNER = `${tag}-owner`;
const ANA = `${tag}-ana`; // va: limited by role
const BEN = `${tag}-ben`; // va: limited by role
const PEOPLE = [OWNER, ANA, BEN];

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
vi.mock("../../server/stripeClient", async (importActual) => ({
  ...(await importActual<typeof import("../../server/stripeClient")>()),
  // The borrower's checkout behind a dispute: its session id is the payment intent's, renamed.
  getUncachableStripeClient: async () => ({
    checkout: {
      sessions: {
        list: async ({ payment_intent }: { payment_intent: string }) => ({
          data: [{ id: payment_intent.replace("pi_", "cs_"), metadata: { type: "borrower_portal_payment", organizationId: String(H.orgId) } }],
        }),
      },
    },
  }),
}));
vi.mock("../../server/services/pushNotificationService", async (importActual) => ({
  ...(await importActual<typeof import("../../server/services/pushNotificationService")>()),
  // Every member has a phone; the real recipient gate decides which of them buzz.
  sendPushToOrg: async (_org: number, _p: unknown, o: { mayPushToUser: (ids: string[]) => Promise<Map<string, boolean>> }) => {
    const people = [OWNER, ANA, BEN];
    const may = await o.mayPushToUser(people);
    H.pushed = people.filter((id) => may.get(id) !== false);
    return { status: "sent", sent: H.pushed.length, failed: 0 };
  },
}));

describe.runIf(realDbAvailable)("team messages follow the assigned-leads rule (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });
  let app: Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let kernel: typeof import("../../server/services/approvalKernel");
  let orgId = 0;
  const member: Record<string, number> = {};
  const lead = { ana: 0, ben: 0, twin: 0 };
  const ticket = { ana: 0, ben: 0 };
  const inbox: Record<string, Array<{ type: string; payload: Record<string, unknown> }>> = {};

  const insertLead = async (assignedTo: number | null, firstName: string, over: Record<string, unknown> = {}) =>
    (await db.insert(s.leads).values({ organizationId: orgId, firstName, lastName: `Quill-${tag}`, type: "seller", assignedTo, ...over }).returning())[0].id;
  const insertProperty = async (sellerId: number | null) =>
    (await db.insert(s.properties).values({ organizationId: orgId, apn: randomUUID().slice(0, 8), county: "Mohave", state: "AZ", sizeAcres: "1", sellerId }).returning())[0].id;
  const insertNote = async (borrowerId: number | null) =>
    (await db.insert(s.notes).values({
      organizationId: orgId, atrExemptionCode: "raw_land", originalPrincipal: "1000", currentBalance: "900", interestRate: "9", termMonths: 12,
      monthlyPayment: "90", startDate: new Date("2026-01-01"), firstPaymentDate: new Date("2026-02-01"), borrowerId,
    }).returning())[0].id;

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    kernel = await import("../../server/services/approvalKernel");
    const [org] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: OWNER }).returning();
    orgId = org.id;
    H.org = org;
    H.orgId = orgId;
    const { users } = await import("../../shared/models/auth");
    await db.insert(users).values(PEOPLE.map((id) => ({ id, email: `${id}@example.test` })));
    for (const userId of PEOPLE) {
      const role = userId === OWNER ? "owner" : "va";
      member[userId] = (await db.insert(s.teamMembers).values({ organizationId: orgId, userId, role }).returning())[0].id;
    }
    lead.ana = await insertLead(member[ANA], "Ada", { email: `ada-${tag}@example.test` });
    lead.ben = await insertLead(member[BEN], "Bo", { email: `bo-${tag}@example.test`, phone: "+15125550177", phoneNormalized: "15125550177" });
    lead.twin = await insertLead(null, "Cy");
    for (const [who, userId] of [["ana", ANA], ["ben", BEN]] as const) {
      ticket[who] = (await db.insert(s.supportTickets).values({ organizationId: orgId, userId, subject: "Help", description: "x" }).returning())[0].id;
    }

    const express = (await import("express")).default;
    const { isAuthenticated } = await import("../../server/auth");
    const { getOrCreateOrg } = await import("../../server/middleware/getOrCreateOrg");
    app = express();
    app.use(express.json());
    app.use("/api/pax", isAuthenticated, getOrCreateOrg, (await import("../../server/routes-pax-insights")).default);
    app.use("/api/pax", isAuthenticated, getOrCreateOrg, (await import("../../server/routes-pax-controls")).default);
    app.use("/api/comments", (await import("../../server/routes-comments")).default);
    app.use("/api/today", isAuthenticated, getOrCreateOrg, (await import("../../server/routes-today")).default);
    app.use("/api/portfolio-health", isAuthenticated, getOrCreateOrg, (await import("../../server/routes-portfolio-health")).default);
    (await import("../../server/routes-team-messaging")).registerTeamMessagingRoutes(app);
    (await import("../../server/routes-dashboard")).registerDashboardRoutes(app);
    (await import("../../server/routes-support-tickets")).registerSupportTicketRoutes(app);
    (await import("../../server/routes-admin")).registerAdminRoutes(app);

    const { wsServer } = await import("../../server/websocket");
    const { clients } = wsServer as unknown as { clients: Map<string, unknown> };
    for (const userId of PEOPLE) {
      clients.set(userId, {
        id: userId, userId, organizationId: orgId, isFounder: false, lastPing: Date.now(),
        subscribedChannels: new Set([`org:${orgId}`, `user:${userId}`]),
        ws: { readyState: 1, send: (raw: string) => inbox[userId].push(JSON.parse(raw)) },
      });
    }
  });

  afterAll(async () => {
    const mine = <T extends { organizationId: import("drizzle-orm").AnyColumn }>(t: T) => orm.eq(t.organizationId, orgId);
    const conversations = db.select({ id: s.teamConversations.id }).from(s.teamConversations).where(mine(s.teamConversations));
    await db.delete(s.teamMessages).where(orm.inArray(s.teamMessages.conversationId, conversations));
    for (const t of [
      s.teamConversations, s.notifications, s.activityLog, s.pendingActions, s.entityComments, s.systemAlerts, s.supportTickets, s.tasks,
      s.paxMorningBriefs, s.payments, s.notes, s.properties, s.leads, s.teamMembers,
    ]) await db.delete(t).where(mine(t));
    await db.delete(s.organizations).where(orm.eq(s.organizations.id, orgId));
    const { users } = await import("../../shared/models/auth");
    await db.delete(users).where(orm.inArray(users.id, PEOPLE));
  });

  beforeEach(async () => {
    for (const t of [s.pendingActions, s.systemAlerts, s.activityLog, s.notifications]) await db.delete(t).where(orm.eq(t.organizationId, orgId));
    for (const userId of PEOPLE) inbox[userId] = [];
    H.pushed = [];
  });

  const as = (userId: string) => ({
    get: (url: string) => request(app).get(url).set("x-test-user", userId),
    post: (url: string, body: object = {}) => request(app).post(url).set("x-test-user", userId).send(body),
    delete: (url: string) => request(app).delete(url).set("x-test-user", userId),
  });
  type Ask = Partial<typeof s.pendingActions.$inferInsert>;
  const ask = async (over: Ask, minutes = 60) => {
    const args = (over.args ?? { message: "Post this" }) as Record<string, unknown>;
    const toolName = over.toolName ?? "send_slack_message";
    const { actionContentHash } = await import("../../server/utils/actionContentHash");
    const [row] = await db.insert(s.pendingActions).values({
      organizationId: orgId, status: "pending", expiresAt: new Date(Date.now() + minutes * 60_000), ...over, toolName, args,
      contentHash: actionContentHash(toolName, args),
    }).returning();
    return row.id;
  };
  const listed = async (userId: string, query = "") => {
    const res = await as(userId).get(`/api/pax/needs-you${query}`);
    expect(res.status).toBe(200);
    return res.body.items.map((i: { id: number }) => i.id) as number[];
  };
  const counted = async (userId: string) => (await as(userId).get("/api/pax/needs-you/count")).body.count as number;
  const statusOf = async (id: number) =>
    (await db.select({ status: s.pendingActions.status }).from(s.pendingActions).where(orm.and(orm.eq(s.pendingActions.id, id), orm.eq(s.pendingActions.organizationId, orgId))))[0].status;
  const got = (userId: string, type: string) => inbox[userId].filter((m) => m.type === type).map((m) => m.payload);
  /** Whose socket has it, once the fire-and-forget sends have landed. The owner always gets these. */
  const reached = async (type: string) => {
    await vi.waitFor(() => expect(got(OWNER, type).length).toBeGreaterThan(0), { timeout: 10_000 });
    return PEOPLE.filter((p) => got(p, type).length > 0);
  };

  /** One row per way an ask can be about Ben's lead or his ticket. */
  const BENS: Array<[string, () => Promise<Ask>]> = [
    ["names the lead", async () => ({ args: { lead_id: lead.ben, message: "hi" } })],
    ["names it only in where it came from", async () => ({ sourceRef: { leadId: lead.ben } })],
    ["names it inside a nested object", async () => ({ args: { data: { items: [{ leadId: lead.ben }] } } })],
    ["is on the lead's property", async () => ({ args: { property_id: await insertProperty(lead.ben) } })],
    ["is on the lead's note", async () => ({ sourceRef: { noteId: await insertNote(lead.ben) } })],
    ["finishes a task about the lead", async () => {
      const [t] = await db.insert(s.tasks).values({ organizationId: orgId, title: "Call", createdBy: BEN, entityType: "lead", entityId: lead.ben }).returning();
      return { args: { task_id: t.id } };
    }],
    ["says the lead's name in its text", async () => ({ args: { message: `Good news, bo  quill-${tag.toUpperCase()}: we close Friday` } })],
    ["says the lead's name in Pax's explanation", async () => ({ reason: `Bo Quill-${tag} replied yesterday` })],
    ["says the lead's number in its text", async () => ({ args: { message: `See lead #${lead.ben}.` } })],
    ["has the lead's email in its text", async () => ({ args: { message: `Write to (BO-${tag}@example.test).` } })],
    ["has the lead's phone in its text", async () => ({ args: { message: "Call (512) 555-0177 today" } })],
    ["adds a person Ben described", async () => ({ toolName: "create_lead", args: { first_name: "New", last_name: "Person" }, createdByUserId: BEN })],
    ["came out of Ben's ticket", async () => ({ toolName: "fix_common_issue", args: { issue_type: "x" }, sourceRef: { ticketId: ticket.ben } })],
  ];

  it.each(BENS)("an ask that %s: Ben and the owner see it, Ana cannot see, count or act on it", async (_what, make) => {
    const id = await ask(await make());
    const neutral = await ask({ args: { message: "Post the holiday hours", channel: "#general" } });
    expect(await listed(ANA)).toEqual([neutral]);
    expect(await counted(ANA)).toBe(1);
    for (const who of [BEN, OWNER]) {
      expect((await listed(who)).sort(), who).toEqual([id, neutral].sort());
      expect(await counted(who), who).toBe(2);
    }
    for (const act of ["approve", "reject", "revise"]) {
      expect((await as(ANA).post(`/api/pax/pending-actions/${id}/${act}`, act === "revise" ? { args: { message: "x" } } : {})).status, act).toBe(404);
    }
    expect(await statusOf(id)).toBe("pending");
    expect((await as(BEN).post(`/api/pax/pending-actions/${id}/reject`)).status).toBe(200);
  });

  it("an ask whose lead cannot be worked out is left out for limited members only", async () => {
    const unknown = [
      await ask({ args: { lead_id: 2_000_000_000 } }),
      await ask({ args: { lead_id: "the tall one" } }),
      await ask({ args: { lead_ids: [lead.ana, null] } }),
      await ask({ args: { lead_name: "Somebody Else" } }),
      await ask({ args: { lead_id: lead.twin } }), // assigned to nobody
    ];
    for (const who of [ANA, BEN]) {
      expect(await listed(who), who).toEqual([]);
      expect(await counted(who), who).toBe(0);
    }
    expect((await listed(OWNER)).sort()).toEqual(unknown.sort());
  });

  it("Ana keeps every ask that is hers, or about nobody", async () => {
    const hers = [
      await ask({ args: { lead_id: lead.ana, message: `Hi Ada Quill-${tag}` } }),
      await ask({ args: { to: `ada-${tag}@example.test`, body: "hi" } }),
      await ask({ args: { to: `stranger-${tag}@example.test`, body: "hi" } }),
      await ask({ args: { note_id: await insertNote(null) } }), // a note with no lead follows no lead rule
      await ask({ toolName: "create_lead", args: { first_name: "New", last_name: "Person" }, createdByUserId: ANA }),
      await ask({ args: { message: "x" }, sourceRef: { ticketId: ticket.ana } }),
    ];
    expect((await listed(ANA)).sort()).toEqual(hers.sort());
    expect(await counted(ANA)).toBe(hers.length);
  });

  it("the limit is applied after the rule, and an expired ask follows it too", async () => {
    const expired = await ask({ args: { lead_id: lead.ben } }, -60);
    await ask({ args: { lead_id: lead.ben } }, 5);
    const later = await ask({ args: { lead_id: lead.ana } }, 90);
    expect(await listed(ANA, "?limit=1")).toEqual([later]);
    expect(await listed(OWNER)).toContain(expired);
  });

  it("Ana cannot turn her own ask into one about Ben's lead", async () => {
    const id = await ask({ toolName: "send_email", args: { lead_id: lead.ana, subject: "a", message: "b" } });
    const edit = (leadId: number) => as(ANA).post(`/api/pax/pending-actions/${id}/revise`, { args: { lead_id: leadId, subject: "a", message: "c" } });
    expect((await edit(lead.ben)).status).toBe(404);
    expect(await statusOf(id)).toBe("pending");
    expect((await edit(lead.ana)).status).toBe(200);
  });

  it("the Controls page and the morning brief count the same asks as the list", async () => {
    await ask({ toolName: "send_email", args: { lead_id: lead.ben, subject: "a", message: "b" } });
    await ask({ toolName: "send_email", args: { lead_id: lead.ana, subject: "a", message: "b" } });
    for (const [who, n] of [[ANA, 1], [OWNER, 2]] as const) {
      expect((await as(who).get("/api/pax/controls")).body.rightNow.waiting, who).toBe(n);
      const today = await as(who).get("/api/today?tz=0");
      expect(today.status).toBe(200);
      const prepared = JSON.stringify(today.body.briefCard?.sections?.prepared ?? today.body.brief?.sections?.prepared ?? null);
      expect(prepared, who).toContain(`${n} email`);
    }
  });

  it("the live count: the owner is sent the number, a limited member is told to read their own", async () => {
    await kernel.proposePendingAction({ organizationId: orgId, toolName: "send_email", args: { lead_id: lead.ben, subject: "a", message: "b" } });
    expect(got(OWNER, "pax.needs_you")).toEqual([{ count: 1 }]);
    expect(got(ANA, "pax.needs_you")).toEqual([{}]);
    // An ask everyone may see: the notice's total is for those the total is true for.
    await kernel.proposePendingAction({ organizationId: orgId, toolName: "send_slack_message", args: { message: "Hello" } });
    const titles = (who: string) => got(who, "notification").map((n) => String(n.title));
    expect(titles(OWNER).at(-1)).toMatch(/\(2\)$/);
    expect(titles(ANA)).toHaveLength(1);
    expect(titles(ANA)[0]).not.toMatch(/\d/);
    const rows = await db.select().from(s.notifications).where(orm.eq(s.notifications.organizationId, orgId));
    expect(rows.filter((r) => r.userId === ANA).map((r) => [/\d/.test(r.title), (r.metadata as { count: unknown }).count])).toEqual([[false, null]]);
  });

  it("What Pax did: a receipt about Ben's lead, or from an ask about it, is not on Ana's page", async () => {
    const askId = await ask({ args: { lead_id: lead.ben } });
    // A second apart: the page cursor holds milliseconds, so rows in one millisecond could straddle it.
    let at = Date.now() - 60_000;
    const receipt = async (over: Partial<typeof s.activityLog.$inferInsert>) =>
      (await db.insert(s.activityLog).values({ createdAt: new Date((at += 1000)), organizationId: orgId, agentType: "pax", action: "did", entityType: "organization", entityId: orgId, description: "Did it", ...over }).returning())[0].id;
    const plain = await receipt({});
    const mine = await receipt({ entityType: "lead", entityId: lead.ana });
    const his = [
      await receipt({ entityType: "lead", entityId: lead.ben }),
      await receipt({ description: `Texted Bo Quill-${tag}` }),
      await receipt({ metadata: { receipt: "pax_effect", pendingActionId: askId } }),
      await receipt({ entityType: "pending_action", entityId: askId }),
    ];
    const receipts = async (who: string, q = "") => (await as(who).get(`/api/pax/receipts${q}`)).body.items.map((i: { id: number }) => i.id).sort();
    expect(await receipts(ANA)).toEqual([plain, mine].sort());
    expect(await receipts(OWNER)).toEqual([plain, mine, ...his].sort());
    // The newest page is all Ben's: Ana gets the first page with something on it.
    expect(await receipts(ANA, "?limit=2")).toEqual([plain, mine].sort());
  });

  it("a comment on a lead is sent live to the people who may see the lead", async () => {
    expect((await as(BEN).post(`/api/comments/lead/${lead.ben}`, { content: "She said yes" })).status).toBe(201);
    expect(await reached("entity_comment")).toEqual([OWNER, BEN]);
  });

  it("a team message is sent live to the people in the conversation", async () => {
    const [c] = await db.insert(s.teamConversations).values({ organizationId: orgId, name: "#deals", isDirect: false, createdBy: OWNER, participantIds: [OWNER, BEN] }).returning();
    expect((await as(BEN).post(`/api/team-messaging/conversations/${c.id}/messages`, { body: "Bo signed" })).status).toBe(201);
    expect(await reached("message.new")).toEqual([OWNER, BEN]);
  });

  const event = async (eventType: string, payload: Record<string, unknown>) => {
    const { eventMeshDrain } = await import("../../server/services/eventMeshDrain");
    const { eventMeshService } = await import("../../server/services/eventMeshV12");
    await eventMeshDrain.initialize();
    const row = { eventId: randomUUID(), orgId, channel: "deal:lifecycle", eventType, payload, publisher: "t", priority: 2, createdAt: new Date() };
    const next = vi.spyOn(eventMeshService, "getUnprocessedEvents").mockImplementation(async () => [row] as never);
    const ack = vi.spyOn(eventMeshService, "acknowledge").mockResolvedValue(undefined as never);
    try {
      await eventMeshDrain.drain();
    } finally {
      next.mockRestore();
      ack.mockRestore();
    }
  };

  it("an event, and the alert made from it, skip a limited member when it names someone else's lead", async () => {
    await event("agent:escalation", { title: "Stuck", context: { leadId: lead.ben } });
    expect(await reached("event_mesh:agent:escalation")).toEqual([OWNER, BEN]);
    expect(await reached("notification")).toEqual([OWNER, BEN]);
    for (const p of PEOPLE) inbox[p] = [];
    await event("market:alert", { title: "Mohave is up", leads: 5 });
    expect(await reached("event_mesh:market:alert")).toEqual(PEOPLE);
    expect(await reached("notification")).toEqual(PEOPLE);
  });

  it("a stored real-time alert is sent by the same rule", async () => {
    const { realtimeAlertsService } = await import("../../server/services/realtimeAlerts");
    const { wsServer } = await import("../../server/websocket");
    realtimeAlertsService.setWebSocketServer(wsServer);
    await realtimeAlertsService.pushAlert({ type: "system", title: "Reply", message: `Bo Quill-${tag} wrote back`, priority: "high", organizationId: orgId });
    expect(await reached("notification")).toEqual([OWNER, BEN]);
  });

  it("a push about Ben's lead buzzes nobody limited but Ben; with the member list unreadable, nobody", async () => {
    const { pushOrgEvent } = await import("../../server/services/orgPushFanout");
    const { storage } = await import("../../server/storage");
    const push = { family: "pax_nudge", title: "t", body: "b", url: "/", tag: "t", about: { kind: "payload", data: { entityType: "lead", entityId: lead.ben } } } as const;
    await pushOrgEvent(orgId, push);
    expect(H.pushed).toEqual([OWNER, BEN]);
    await pushOrgEvent(orgId, { ...push, about: { kind: "no_record" } });
    expect(H.pushed).toEqual(PEOPLE);
    const spy = vi.spyOn(storage, "getTeamMembers").mockRejectedValue(new Error("database down"));
    try {
      await pushOrgEvent(orgId, push);
      expect(H.pushed).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it.each(["message", "dispute"])("a borrower's %s follows the note: its lead's people, or everyone when it has no lead", async (what) => {
    const { notifyLenderOfBorrowerMessage } = await import("../../server/services/borrowerMessageNotify");
    const { processBorrowerChargeDispute } = await import("../../server/services/connectDisputes");
    const dispute = async (noteId: number) => {
      const ref = `${tag}_${noteId}`;
      await db.insert(s.payments).values({
        organizationId: orgId, noteId, amount: "90", principalAmount: "80", interestAmount: "10",
        paymentDate: new Date("2026-02-01"), dueDate: new Date("2026-02-01"), transactionId: `cs_${ref}`, status: "completed",
      });
      const opened = { id: `dp_${ref}`, charge: `ch_${ref}`, payment_intent: `pi_${ref}`, amount: 9000, status: "needs_response" };
      const outcome = await processBorrowerChargeDispute("charge.dispute.created", opened as import("stripe").default.Dispute, `acct_${tag}`);
      expect(outcome).toMatchObject({ matched: true, noteId });
    };
    const told = async (noteId: number) => {
      H.pushed = [];
      await db.delete(s.notifications).where(orm.eq(s.notifications.organizationId, orgId));
      if (what === "message") await notifyLenderOfBorrowerMessage({ orgId, noteId, messageId: 1, content: "Can I pay Friday?" });
      else await dispute(noteId);
      const rows = await db.select({ u: s.notifications.userId }).from(s.notifications).where(orm.eq(s.notifications.organizationId, orgId));
      return { bell: rows.map((r) => r.u).sort(), push: H.pushed };
    };
    expect(await told(await insertNote(lead.ben))).toEqual({ bell: [BEN, OWNER].sort(), push: [OWNER, BEN] });
    expect(await told(await insertNote(null))).toEqual({ bell: [...PEOPLE].sort(), push: PEOPLE });
  });

  it("stored alerts: Ana cannot list, dismiss or resolve one about Ben's lead, and keeps the rest", async () => {
    const alert = async (type: string, over: Partial<typeof s.systemAlerts.$inferInsert> = {}) =>
      (await db.insert(s.systemAlerts).values({ organizationId: orgId, type, title: type, message: "m", status: "new", ...over }).returning())[0].id;
    const his = [
      await alert(`lead_aging_${lead.ben}`),
      await alert("direct_mail_failure", { relatedEntityType: "lead", relatedEntityId: lead.ben }),
      await alert("proactive_outreach", { message: `Bo Quill-${tag} is waiting` }),
      await alert("stale_leads", { relatedEntityType: "lead", metadata: { count: 2, sampleIds: [lead.ana, lead.ben] } }),
    ];
    const hers = [await alert(`lead_aging_${lead.ana}`), await alert("trial_ending"), await alert("stuck_deals", { relatedEntityType: "deal" })];
    const reads: Array<[string, (b: unknown) => Array<{ id: number }>]> = [
      ["/api/portfolio-health/alerts", (b) => (b as { alerts: Array<{ id: number }> }).alerts],
      ["/api/support/alerts", (b) => (b as { alerts: Array<{ id: number }> }).alerts],
      ["/api/monitor/alerts", (b) => (b as { alerts: Array<{ id: number }> }).alerts],
    ];
    for (const [url, rows] of reads) {
      expect(rows((await as(ANA).get(url)).body).map((r) => r.id).sort(), url).toEqual([...hers].sort());
      expect(rows((await as(OWNER).get(url)).body).map((r) => r.id).sort(), url).toEqual([...his, ...hers].sort());
    }
    for (const id of his) {
      expect((await as(ANA).delete(`/api/portfolio-health/alerts/${id}`)).status).toBe(404);
      expect((await as(ANA).delete(`/api/alerts/${id}/dismiss`)).status).toBe(404);
      expect((await as(ANA).post(`/api/monitor/alerts/${id}/resolve`)).status).toBe(404);
    }
    const still = await db.select({ status: s.systemAlerts.status }).from(s.systemAlerts).where(orm.and(orm.eq(s.systemAlerts.organizationId, orgId), orm.inArray(s.systemAlerts.id, his)));
    expect(new Set(still.map((r) => r.status))).toEqual(new Set(["new"]));
    expect((await as(ANA).delete(`/api/alerts/${hers[0]}/dismiss`)).status).toBe(200);
    // These two recompute the account's own alerts first, so only the ones about a lead are compared.
    for (const url of ["/api/alerts/active", "/api/today?tz=0"]) {
      const seen = JSON.stringify((await as(ANA).get(url)).body);
      expect(seen, url).not.toContain(`Bo Quill-${tag} is waiting`);
      expect(JSON.stringify((await as(OWNER).get(url)).body), url).toContain(`Bo Quill-${tag} is waiting`);
    }
  });
});
