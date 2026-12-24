/**
 * The customer can open their ticket, and every reply on it is emailed once.
 *
 * The defect (hunt 2026-12-21, finding 3): Pax files a support ticket, tells
 * the customer it is under Help → Support, and that page read another table.
 * The founder's reply, an approved card's reply and Pax's own answer were
 * written to the thread and emailed to nobody.
 *
 * This drives the REAL routes, writers and settlement against PostgreSQL. Only
 * `sendEmail` is a stand-in (no test may send) plus the two model entry points.
 * Every path that posts an agent reply is a row in REPLY_PATHS;
 * supportReplyChokepoint.test.ts holds that this population is complete.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import request from "supertest";
import type { Express } from "express";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
useRealDb("supportReplyIsEmailed.realdb.test.ts");

const H = vi.hoisted(() => ({
  sendEmail: vi.fn(),
  chat: vi.fn(),
  orgFor: {} as Record<string, unknown>,
  askFounder: vi.fn(async () => ({ askId: 1, deduped: false })),
}));

vi.mock("../../server/services/emailService", async (importActual) => ({
  ...(await importActual<typeof import("../../server/services/emailService")>()),
  sendEmail: H.sendEmail,
}));
vi.mock("../../server/ai/supportAgent", async (importActual) => ({
  ...(await importActual<typeof import("../../server/ai/supportAgent")>()),
  processSupportChat: H.chat,
}));
vi.mock("../../server/services/solene/founderCollab", async (importActual) => ({
  ...(await importActual<typeof import("../../server/services/solene/founderCollab")>()),
  askFounder: H.askFounder,
}));
vi.mock("../../server/auth", async (importActual) => ({
  ...(await importActual<typeof import("../../server/auth")>()),
  isAuthenticated: (req: { header(n: string): string | undefined; user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { id: req.header("x-test-user"), email: `${req.header("x-test-user")}@example.test` };
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { header(n: string): string | undefined; organization?: unknown }, _res: unknown, next: () => void) => {
    req.organization = H.orgFor[req.header("x-test-user") ?? ""];
    next();
  },
}));
vi.mock("../../server/services/founder", async (importActual) => ({
  ...(await importActual<typeof import("../../server/services/founder")>()),
  isFounderIdentity: () => true,
}));

const tag = `supmail${randomUUID().slice(0, 8)}`;
const owner = `${tag}-owner`;
const member = `${tag}-member`;
const leaver = `${tag}-leaver`;
const stranger = `${tag}-stranger`;
const mail = (u: string) => `${u}@example.test`;

describe.runIf(realDbAvailable)("support replies reach the customer", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
  let app: Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let orgId = 0;
  let otherOrgId = 0;

  beforeAll(async () => {
    process.env.APP_URL = "https://app.acreos.test";
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    const { users } = await import("../../shared/models/auth");
    const [org] = await db.insert(schema.organizations).values({ name: tag, slug: tag, ownerId: owner }).returning();
    const [other] = await db.insert(schema.organizations).values({ name: `${tag}-b`, slug: `${tag}-b`, ownerId: stranger }).returning();
    orgId = org.id;
    otherOrgId = other.id;
    for (const u of [owner, member, leaver]) H.orgFor[u] = org;
    H.orgFor[stranger] = other;
    await db.insert(users).values([owner, member, leaver, stranger].map((id) => ({ id, email: mail(id) })));
    await db.insert(schema.teamMembers).values([
      { organizationId: orgId, userId: member, role: "member" },
      { organizationId: orgId, userId: leaver, role: "member", isActive: false },
    ]);
    const express = (await import("express")).default;
    app = express();
    app.use(express.json());
    (await import("../../server/routes-support-tickets")).registerSupportTicketRoutes(app);
    (await import("../../server/routes-admin")).registerAdminRoutes(app);
  });

  afterAll(async () => {
    const { users } = await import("../../shared/models/auth");
    const orgs = [orgId, otherOrgId];
    const ids = (await db.select({ id: schema.supportTickets.id }).from(schema.supportTickets).where(orm.inArray(schema.supportTickets.organizationId, orgs))).map((r) => r.id);
    if (ids.length) await db.delete(schema.supportTicketMessages).where(orm.inArray(schema.supportTicketMessages.ticketId, ids));
    await db.delete(schema.supportTickets).where(orm.inArray(schema.supportTickets.organizationId, orgs));
    await db.delete(schema.systemAlerts).where(orm.inArray(schema.systemAlerts.organizationId, orgs));
    await db.delete(schema.emailSuppressions).where(orm.eq(schema.emailSuppressions.email, mail(owner)));
    await db.delete(schema.teamMembers).where(orm.inArray(schema.teamMembers.organizationId, orgs));
    await db.delete(schema.organizations).where(orm.inArray(schema.organizations.id, orgs));
    await db.delete(users).where(orm.inArray(users.id, [owner, member, leaver, stranger]));
  });

  beforeEach(() => {
    H.sendEmail.mockReset().mockResolvedValue({ success: true, messageId: "m-1" });
    H.askFounder.mockClear();
    H.chat.mockReset().mockImplementation(async (_m: string, _o: unknown, _u: string, ticketId: number) => {
      // What the real chat persists, tool detail included.
      await db.insert(schema.supportTicketMessages).values({ ticketId, role: "agent", agentName: "Pax", content: "Here is how.", toolsUsed: ["diagnose_account"] });
      return { response: "Here is how.", toolsUsed: ["diagnose_account"], actionsPerformed: [{ secret: "raw tool result" }] };
    });
  });

  async function newTicket(over: Record<string, unknown> = {}): Promise<number> {
    const [t] = await db
      .insert(schema.supportTickets)
      .values({ organizationId: orgId, userId: owner, subject: "Map question", description: "How do I hide a layer on the map?", assignedAgent: "pax", ...over })
      .returning();
    return t.id;
  }
  const ticketRow = async (id: number) => (await db.select().from(schema.supportTickets).where(orm.eq(schema.supportTickets.id, id)))[0];
  const thread = (id: number) =>
    db.select().from(schema.supportTicketMessages).where(orm.eq(schema.supportTicketMessages.ticketId, id)).orderBy(orm.asc(schema.supportTicketMessages.id));
  const mailed = () => H.sendEmail.mock.calls.map((c) => c[0] as Record<string, string | boolean | undefined>);

  const settle = async (ticketId: number, outcome: { kind: "answer"; response: string; confidence: number; toolsUsed: string[] } | { kind: "escalate"; confidence: number }, attemptsAtStart = 0) => {
    const { settleResolutionPass } = await import("../../server/services/support/ticketResolutionSettlement");
    return settleResolutionPass({ ticketId, organizationId: orgId, attemptsAtStart, outcome });
  };

  const REPLY_PATHS: Array<{ path: string; says: string; from: string; post: (id: number) => Promise<unknown> }> = [
    {
      path: "an approved card's reply",
      says: "Card reply.",
      from: "Pax",
      post: async (id) => {
        const { postAgentSupportReply } = await import("../../server/services/customerComms/supportReply");
        return postAgentSupportReply({ ticketId: id, organizationId: orgId, content: "Card reply.", agentName: "Pax (RangeMeridian Support)", resolveTicket: true });
      },
    },
    {
      path: "the autopilot hand",
      says: "Hand reply.",
      from: "Pax",
      post: async (id) => {
        await import("../../server/services/autopilot/hands");
        const { getHand } = await import("../../server/services/autopilot/hands/registry");
        const r = await getHand("reply_support_ticket")!.handler({ ticket_id: id, organization_id: orgId, message: "Hand reply." }, {});
        expect(JSON.parse(r.output)).toMatchObject({ replied: true, emailed: true, emailNote: "emailed" });
      },
    },
    { path: "Pax's own answer", says: "Pax answer.", from: "Pax", post: (id) => settle(id, { kind: "answer", response: "Pax answer.", confidence: 95, toolsUsed: [] }) },
    {
      path: "the founder's reply",
      says: "Founder reply.",
      from: "RangeMeridian team",
      post: async (id) => {
        const r = await request(app).post(`/api/founder/support/${id}/reply`).set("x-test-user", stranger).send({ message: "Founder reply." });
        expect(r.body).toMatchObject({ ok: true, emailed: true });
      },
    },
    {
      path: "Pax's reply in the ticket conversation",
      says: "Here is how.",
      from: "Pax",
      post: async (id) => {
        const r = await request(app).post(`/api/support/tickets/${id}/messages`).set("x-test-user", owner).send({ message: "And on my phone?" });
        expect(r.body).toEqual({ response: "Here is how.", inSupportQueue: false });
        await vi.waitFor(() => expect(H.sendEmail).toHaveBeenCalled());
      },
    },
  ];

  it.each(REPLY_PATHS)("$path is on the thread and emailed exactly once, from the system lane", async ({ says, from, post }) => {
    const id = await newTicket();
    await post(id);
    await vi.waitFor(async () => {
      const row = (await thread(id)).find((m) => m.role === "agent");
      expect(row?.actionsPerformed).toEqual([{ action: "email_customer", target: "ticket opener", result: "emailed", success: true }]);
    });
    expect((await thread(id)).filter((m) => m.role === "agent").map((m) => m.content)).toEqual([says]);
    expect(H.sendEmail).toHaveBeenCalledTimes(1);
    const sent = mailed()[0];
    expect(sent).toMatchObject({ to: mail(owner), purpose: "system", transactional: true });
    // The org's own sender and warmup allowance are not spent on RangeMeridian's mail.
    expect(sent.organizationId).toBeUndefined();
    expect(sent.html).toContain(says);
    expect(sent.html).toContain(`${from} replied to your support ticket`);
    expect(sent.html).toContain("https://app.acreos.test/help#support");
    expect(sent.html).not.toContain("Settings");

    // …and the customer can read it, under a name they know.
    const read = await request(app).get(`/api/support/tickets/${id}`).set("x-test-user", owner);
    expect(read.body.messages.at(-1)).toMatchObject({ role: "agent", agentName: from, content: says });
  });

  it("a withdrawn answer is emailed too; a pass that writes nothing emails nothing", async () => {
    const id = await newTicket();
    await settle(id, { kind: "answer", response: "Wrong answer.", confidence: 95, toolsUsed: [] });
    expect((await settle(id, { kind: "answer", response: "Second answer.", confidence: 95, toolsUsed: [] })).settled).toBe("superseded");
    expect(H.sendEmail).toHaveBeenCalledTimes(1);
    await settle(id, { kind: "escalate", confidence: 0 }, 1);
    expect(H.sendEmail).toHaveBeenCalledTimes(2);
    expect(mailed()[1].html).toContain("withdrawing the answer");
    // An escalation with no standing answer says nothing to the customer.
    const quiet = await newTicket();
    await settle(quiet, { kind: "escalate", confidence: 0 });
    expect(H.sendEmail).toHaveBeenCalledTimes(2);
  });

  it("a failed email keeps the reply, and says so on the reply's own row", async () => {
    const { postAgentSupportReply } = await import("../../server/services/customerComms/supportReply");
    for (const fail of [() => H.sendEmail.mockResolvedValue({ success: false, error: "provider down" }), () => H.sendEmail.mockRejectedValue(new Error("provider down"))]) {
      fail();
      const id = await newTicket();
      const r = await postAgentSupportReply({ ticketId: id, organizationId: orgId, content: "Still here.", agentName: "Pax" });
      expect(r.posted).toBe(true);
      expect(r.detail).toContain("email failed: provider down");
      const [row] = await thread(id);
      expect(row.content).toBe("Still here.");
      expect(row.actionsPerformed).toMatchObject([{ action: "email_customer", success: false, result: expect.stringContaining("provider down") }]);
    }
  });

  it("nobody is mailed who should not be: suppressed, gone from the org, or another org's ticket", async () => {
    const { postAgentSupportReply } = await import("../../server/services/customerComms/supportReply");
    const post = (ticketId: number, organizationId = orgId) => postAgentSupportReply({ ticketId, organizationId, content: "Reply.", agentName: "Pax" });

    expect((await post(await newTicket({ userId: leaver }))).email).toMatchObject({ emailed: false, note: expect.stringContaining("no longer belongs") });
    expect((await post(await newTicket(), otherOrgId)).posted).toBe(false);
    expect((await post(await newTicket({ userId: `${tag}-nobody` }))).email).toMatchObject({ emailed: false, note: expect.stringContaining("no email on file") });
    const { suppress } = await import("../../server/services/emailSuppressions");
    await suppress(mail(owner), "test", "unsubscribe");
    const r = await post(await newTicket());
    expect(r).toMatchObject({ posted: true, email: { emailed: false, note: expect.stringContaining("suppression list") } });
    await db.delete(schema.emailSuppressions).where(orm.eq(schema.emailSuppressions.email, mail(owner)));
    expect(H.sendEmail).not.toHaveBeenCalled();
    // A teammate who opened the ticket is mailed at their own address.
    await post(await newTicket({ userId: member }));
    expect(mailed().map((m) => m.to)).toEqual([mail(member)]);
  });

  it("the customer's routes never carry an internal note, a tool result or an AI score", async () => {
    const id = await newTicket({
      aiConfidenceScore: "41",
      errorContext: { systemContext: "INTERNAL-CONTEXT" },
      escalationBundle: { gatheredAt: "INTERNAL-BUNDLE" },
      resolution: "INTERNAL-RESOLUTION",
    });
    await db.insert(schema.supportTicketMessages).values([
      { ticketId: id, role: "user", content: "Hello?" },
      { ticketId: id, role: "system", content: "[SYSTEM CONTEXT - AUTO-ATTACHED] INTERNAL-SYSTEM" },
      {
        ticketId: id,
        role: "agent",
        agentName: "sophie_genius",
        content: "Visible answer",
        toolsUsed: ["INTERNAL-TOOL"],
        actionsPerformed: [
          { action: "INTERNAL-ACTION", target: "INTERNAL-ARGS", result: { pendingApproval: true, pendingActionId: 77, detail: "INTERNAL-RESULT" } as unknown as string, success: true },
          { action: "email_customer", target: "ticket opener", result: "INTERNAL-NOTE", success: false },
        ],
      },
    ]);
    const one = await request(app).get(`/api/support/tickets/${id}`).set("x-test-user", owner);
    const list = await request(app).get("/api/support/tickets").set("x-test-user", owner);
    const text = JSON.stringify([one.body, list.body]);
    expect(text).not.toMatch(/INTERNAL|sophie|aiConfidence|assignedAgent|escalationBundle|errorContext|toolsUsed|"sla"/);
    expect(one.body.messages.map((m: { content: string }) => m.content)).toEqual(["Hello?", "Visible answer"]);
    expect(one.body.messages[1]).toMatchObject({ agentName: "Pax", actionsPerformed: [{ result: { pendingApproval: true, pendingActionId: 77 } }] });
    expect(list.body.map((t: { id: number }) => t.id)).toContain(id);
  });

  it("the list is the signed-in person's own; another org can neither read nor write a ticket", async () => {
    const id = await newTicket();
    const asMember = await request(app).get("/api/support/tickets").set("x-test-user", member);
    expect(asMember.body.map((t: { id: number }) => t.id)).not.toContain(id);
    // 2026-12-22 (founder ruling, #1043): was 403, which told a stranger the
    // ticket exists. Someone else's ticket now answers as a missing one does.
    expect((await request(app).get(`/api/support/tickets/${id}`).set("x-test-user", stranger)).status).toBe(404);
    expect((await request(app).post(`/api/support/tickets/${id}/messages`).set("x-test-user", stranger).send({ message: "hi" })).status).toBe(404);
    expect(await thread(id)).toEqual([]);
  });

  const HELD: Array<[string, Record<string, unknown>, string]> = [
    ["the customer asked for a person", { assignedAgent: null, resolutionType: "escalated" }, "Any news?"],
    ["a worker answered and is waiting on the customer", { assignedAgent: "solene-support", resolutionType: "escalated", status: "waiting_on_customer" }, "That did not help."],
    ["it was escalated and then resolved", { assignedAgent: "founder", resolutionType: "escalated", status: "resolved" }, "It is back."],
    ["billing", { category: "billing" }, "Why was I charged?"],
    ["a follow-up that turns legal", {}, "My attorney will be in touch."],
    ["a follow-up about account standing", {}, "Please cancel my subscription."],
  ];
  it.each(HELD)("Pax does not answer when %s: the message is kept and the ticket is queued", async (_why, over, message) => {
    const id = await newTicket(over);
    const r = await request(app).post(`/api/support/tickets/${id}/messages`).set("x-test-user", owner).send({ message });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ response: null, inSupportQueue: true });
    expect(H.chat).not.toHaveBeenCalled();
    expect(H.sendEmail).not.toHaveBeenCalled();
    expect((await thread(id)).map((m) => [m.role, m.content])).toEqual([["user", message]]);
    expect(await ticketRow(id)).toMatchObject({ status: "open", resolutionType: "escalated", assignedAgent: null, resolvedAt: null });
    // The support worker's queue really counts it.
    const { readEscalatedSupportTickets } = await import("../../server/services/autopilot/senses");
    expect((await readEscalatedSupportTickets(10_000, { excludePickedUp: true })).ticketIds).toContain(id);
  });

  it("a legal follow-up reaches the founder as a legal ask", async () => {
    const id = await newTicket();
    await request(app).post(`/api/support/tickets/${id}/messages`).set("x-test-user", owner).send({ message: "My attorney will be in touch." });
    expect(H.askFounder).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(H.askFounder.mock.calls[0])).toContain(`support ticket #${id}`);
  });

  it("a ticket someone is still working keeps its assignee", async () => {
    const id = await newTicket({ assignedAgent: "founder", resolutionType: "escalated", status: "in_progress" });
    await request(app).post(`/api/support/tickets/${id}/messages`).set("x-test-user", owner).send({ message: "One more thing." });
    expect(await ticketRow(id)).toMatchObject({ status: "in_progress", assignedAgent: "founder" });
  });

  it("writing on a ticket Pax resolved opens it again", async () => {
    const id = await newTicket({ status: "resolved", resolvedBy: "pax", aiHandled: true, resolvedAt: new Date() });
    await request(app).post(`/api/support/tickets/${id}/messages`).set("x-test-user", owner).send({ message: "That did not work on my phone." });
    expect(H.chat).toHaveBeenCalledTimes(1);
    expect(await ticketRow(id)).toMatchObject({ status: "open", resolvedAt: null, aiResolutionOutcome: "reopened" });
  });

  it("when Pax fails, the message is not lost and the ticket goes to the queue", async () => {
    H.chat.mockRejectedValue(new Error("model down"));
    const id = await newTicket();
    const r = await request(app).post(`/api/support/tickets/${id}/messages`).set("x-test-user", owner).send({ message: "And on my phone?" });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ response: null, inSupportQueue: true });
    expect((await thread(id)).map((m) => m.content)).toEqual(["And on my phone?"]);
    expect(await ticketRow(id)).toMatchObject({ status: "open", resolutionType: "escalated", assignedAgent: null });
  });
});
