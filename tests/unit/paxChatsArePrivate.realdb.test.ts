/**
 * A Pax conversation is private to the person who had it — on every route that
 * lists, opens, exports, searches, renames, rates, deletes or continues one.
 *
 * The defect: every read filtered on the organization only. A reply is stored
 * with its full tool results, so a VA (or a read-only viewer) opened the
 * owner's chat and read the tenant contacts and income in it, which Pax itself
 * refuses to tell a VA.
 *
 * Three people in one organization, the owner included, each with a chat; the
 * real routes and the real middleware chain, with only authentication replaced
 * by a header. Someone else's conversation id must answer byte for byte like an
 * id that does not exist.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("paxChatsArePrivate");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: any, res: any, next: any) => {
    const id = req.header("x-test-user");
    if (!id) return res.status(401).json({ error: "unauthorized" });
    req.user = { id, email: null };
    next();
  },
}));
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));
vi.mock("../../server/services/paxLearning", () => ({ paxLearningService: { learnFromRating: async () => undefined } }));

const tag = `pax-private-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const NO_SUCH = 2_000_000_000;

describeReal("Pax conversations are private to their person (real DB)", () => {
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let orgId = 0;
  let org: import("../../shared/schema").Organization;
  const PEOPLE = ["owner", "member", "va"] as const;
  type Person = (typeof PEOPLE)[number];
  const userOf = (p: Person) => `${tag}-${p}`;
  const chat = {} as Record<Person, number>;
  const reply = {} as Record<Person, number>;
  let helperChat = 0;
  let nobodysChat = 0;
  const taskOf = {} as Record<"owner" | "unknown", number>;

  const as = (p: Person) => ({ "x-test-user": userOf(p) });
  const others = (p: Person) => PEOPLE.filter((o) => o !== p);
  /** The parts of an answer a client can tell two refusals apart by. */
  const shape = (r: request.Response) => ({ status: r.status, body: { ...r.body, requestId: undefined, correlationId: undefined } });

  beforeAll(async () => {
    const express = (await import("express")).default;
    orm = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    const { registerAIRoutes } = await import("../../server/routes-ai");
    app = express();
    app.use(express.json());
    registerAIRoutes(app);

    [org] = await db.insert(schema.organizations).values({ name: tag, slug: tag, ownerId: userOf("owner") } as never).returning();
    orgId = org.id;
    for (const p of PEOPLE) {
      await db.insert(schema.teamMembers).values({ organizationId: orgId, userId: userOf(p), role: p, isActive: true } as never);
    }
    const conversation = async (userId: string, words: string) => {
      const [c] = await db.insert(schema.aiConversations).values({ organizationId: orgId, userId, title: `Tenants ${words}`, agentRole: "executive" }).returning();
      await db.insert(schema.aiMessages).values({ conversationId: c.id, role: "user", content: `Show my tenants ${words}` });
      const [m] = await db.insert(schema.aiMessages).values({
        conversationId: c.id, role: "assistant", content: `Income ${words}`, toolCalls: [{ name: "get_tenants", arguments: {}, result: { phone: words } }],
      } as never).returning();
      return { conversationId: c.id, replyId: m.id };
    };
    for (const p of PEOPLE) {
      const c = await conversation(userOf(p), `words-of-${p}`);
      chat[p] = c.conversationId;
      reply[p] = c.replyId;
    }
    helperChat = (await conversation("pax_subagent", "words-of-helper")).conversationId;
    nobodysChat = (await conversation("unknown", "words-of-nobody")).conversationId;

    for (const [who, userId, conversationId] of [["owner", userOf("owner"), chat.owner], ["unknown", undefined, nobodysChat]] as const) {
      const [t] = await db.insert(schema.scheduledTasks).values({
        organizationId: orgId, name: `Prompt ${who}`, type: "pax_prompt", schedule: "0 9 * * *", status: "active",
        lastRunAt: new Date(), config: { prompt: "Summarize income", userId, timezone: "UTC", agentRole: "executive" },
      } as never).returning();
      taskOf[who] = t.id;
      await db.insert(schema.scheduledTaskRuns).values([
        { taskId: t.id, organizationId: orgId, runAt: new Date(), status: "success", summary: `Income words-of-${who}`, conversationId },
        { taskId: t.id, organizationId: orgId, runAt: new Date(Date.now() - 3_600_000), status: "skipped_paused", summary: "Pax was paused" },
      ] as never);
    }
  }, 60_000);

  afterAll(async () => {
    await deleteOrgRows(db, [orgId]);
  }, 60_000);

  it.each(PEOPLE)("the %s's list and search hold only their own chat", async (p) => {
    const list = await request(app).get("/api/ai/conversations").set(as(p));
    expect(list.status).toBe(200);
    expect(list.body.map((c: { id: number }) => c.id)).toEqual([chat[p]]);
    const search = await request(app).get("/api/ai/conversations?q=tenants").set(as(p));
    expect(search.body.map((c: { id: number }) => c.id)).toEqual([chat[p]]);
    expect((await request(app).get("/api/ai/conversations?q=nothing-like-it").set(as(p))).body).toEqual([]);
  });

  it.each(PEOPLE)("the %s opens and exports their own chat, tool results included", async (p) => {
    const open = await request(app).get(`/api/ai/conversations/${chat[p]}`).set(as(p));
    expect(open.body.messages).toHaveLength(2);
    expect(JSON.stringify(open.body)).toContain(`words-of-${p}`);
    expect((await request(app).get(`/api/ai/conversations/${chat[p]}/messages`).set(as(p))).body.messages).toHaveLength(2);
    expect((await request(app).get(`/api/ai/conversations/${chat[p]}/export`).set(as(p))).text).toContain(`Income words-of-${p}`);
  });

  it.each(PEOPLE)("for the %s, someone else's chat answers exactly like one that does not exist", async (p) => {
    const calls: Array<[string, (id: number) => request.Test]> = [
      ["open", (id) => request(app).get(`/api/ai/conversations/${id}`)],
      ["messages", (id) => request(app).get(`/api/ai/conversations/${id}/messages`)],
      ["export", (id) => request(app).get(`/api/ai/conversations/${id}/export`)],
      ["export pdf", (id) => request(app).get(`/api/ai/conversations/${id}/export?format=pdf`)],
      ["project", (id) => request(app).patch(`/api/ai/conversations/${id}/project`).send({ projectId: null })],
      ["delete", (id) => request(app).delete(`/api/ai/conversations/${id}`)],
    ];
    for (const [name, call] of calls) {
      const missing = shape(await call(NO_SUCH).set(as(p)));
      expect(missing.status, name).toBe(404);
      for (const id of [...others(p).map((o) => chat[o]), helperChat, nobodysChat]) {
        expect(shape(await call(id).set(as(p))), `${name} ${id}`).toEqual(missing);
      }
    }
    const missing = shape(await request(app).patch(`/api/ai/messages/${NO_SUCH}/rating`).set(as(p)).send({ rating: -1 }));
    expect(missing.status).toBe(404);
    for (const o of others(p)) {
      expect(shape(await request(app).patch(`/api/ai/messages/${reply[o]}/rating`).set(as(p)).send({ rating: -1 }))).toEqual(missing);
    }
    // Nothing above changed anyone's chat.
    const rows = await db.select().from(schema.aiMessages).where(orm.inArray(schema.aiMessages.conversationId, Object.values(chat)));
    expect(rows).toHaveLength(6);
    expect(rows.every((m) => m.rating === null)).toBe(true);
  });

  it("continuing someone else's chat starts a new one and never loads it", async () => {
    const { getOrCreateConversation } = await import("../../server/ai/executive");
    expect((await getOrCreateConversation(orgId, userOf("va"), chat.va)).id).toBe(chat.va);
    const started = await getOrCreateConversation(orgId, userOf("va"), chat.owner);
    expect(started).toMatchObject({ userId: userOf("va"), title: "New Conversation" });
    expect(started.id).not.toBe(chat.owner);
    await db.delete(schema.aiConversations).where(orm.eq(schema.aiConversations.id, started.id));
  });

  it("the storage rename and rating reach only the person's own chat", async () => {
    const { storage } = await import("../../server/storage");
    expect(await storage.updateAiConversation(orgId, userOf("va"), chat.owner, { title: "Taken" })).toBeUndefined();
    expect(await storage.updateAiConversation(orgId, userOf("owner"), chat.owner, { title: "Tenants renamed" })).toMatchObject({ title: "Tenants renamed" });
    const rated = await request(app).patch(`/api/ai/messages/${reply.va}/rating`).set(as("va")).send({ rating: 1 });
    expect(rated.body).toEqual({ success: true });
  });

  it("a scheduled prompt's answer goes only to the person who scheduled it", async () => {
    const pending = async (p: Person) => (await request(app).get("/api/ai/scheduled-tasks/pending-results").set(as(p))).body;
    expect((await pending("owner")).map((t: { id: number }) => t.id)).toEqual([taskOf.owner]);
    expect(await pending("va")).toEqual([]);

    for (const p of PEOPLE) {
      const list = (await request(app).get("/api/ai/scheduled-tasks").set(as(p))).body as Array<Record<string, unknown>>;
      // The team still sees that both prompts exist and that they ran.
      expect(list.map((t) => [t.name, t.lastRunStatus])).toEqual([["Prompt owner", "success"], ["Prompt unknown", "success"]]);
      expect(list[0].lastRunSummary, p).toBe(p === "owner" ? "Income words-of-owner" : null);
      expect(list[0].lastRunConversationId, p).toBe(p === "owner" ? chat.owner : null);
      expect(JSON.stringify(list), p).not.toContain("words-of-unknown");

      const runs = (await request(app).get(`/api/ai/scheduled-tasks/${taskOf.owner}/runs`).set(as(p))).body as Array<Record<string, unknown>>;
      expect(runs).toHaveLength(2);
      expect(JSON.stringify(runs).includes("words-of-owner"), p).toBe(p === "owner");
      // The system's own words about a skipped run are not Pax's answer.
      expect(runs[1].summary).toBe("Pax was paused");
    }
  });

  it("what Pax learns from a chat is remembered for that person, not the team", async () => {
    const { processConversationMemories } = await import("../../server/services/atlasMemory");
    const { buildPreferencePromptBlock, recallFacts } = await import("../../server/services/pax/memoryRecall");
    const client = {
      chat: { completions: { create: async () => ({ choices: [{ message: { content: JSON.stringify({ memories: [{ type: "preference", key: "price", value: { summary: "never pays over 9000" }, confidence: 0.9 }] }) } }] }) } },
    };
    const said = [{ role: "user", content: "I never pay over 9000" }, { role: "assistant", content: "Noted" }];
    expect(await processConversationMemories(orgId, userOf("owner"), said, client)).toBe(1);
    expect(await processConversationMemories(orgId, userOf("owner"), said, client)).toBe(1);
    expect(await processConversationMemories(orgId, null, said, client)).toBe(0);
    const blockFor = (p: Person) => buildPreferencePromptBlock({ organizationId: orgId, userId: userOf(p) });
    expect(await blockFor("owner")).toContain("never pays over 9000");
    expect(await blockFor("va")).not.toContain("9000");
    expect(await recallFacts({ organizationId: orgId, userId: userOf("owner") })).toMatchObject([{ category: "preference", fact: "never pays over 9000" }]);
    const teamWide = await db.select().from(schema.agentMemory).where(orm.eq(schema.agentMemory.organizationId, orgId));
    expect(JSON.stringify(teamWide)).not.toContain("9000");
  });

  it("a person deletes their own chat, and its messages go with it", async () => {
    expect((await request(app).delete(`/api/ai/conversations/${chat.member}`).set(as("member"))).body).toEqual({ success: true });
    expect(await db.select().from(schema.aiMessages).where(orm.eq(schema.aiMessages.conversationId, chat.member))).toEqual([]);
    expect(await db.select().from(schema.aiMessages).where(orm.eq(schema.aiMessages.conversationId, chat.owner))).toHaveLength(2);
  });
});
