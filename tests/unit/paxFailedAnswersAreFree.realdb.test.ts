/**
 * Founder ruling 24 (2026-12-22, #1043): a failed Pax answer does not use one
 * of the customer's monthly messages.
 *
 * The real routes, chat engine, tools, cap and database; only the network is
 * stubbed, so each case is what the provider did, and the assertion is the
 * number the customer's usage page reads.
 *
 * Skips without ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { PgTable } from "drizzle-orm/pg-core";
import { TIER_LIMITS } from "@shared/billing/tier-limits";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("paxFailedAnswersAreFree");

const h = vi.hoisted(() => {
  process.env.AI_INTEGRATIONS_OPENROUTER_API_KEY = "test-key";
  return {
    org: {} as Record<string, unknown>,
    userId: "",
    screenAllows: true,
    ownKey: false,
    /** What the provider does, one step per call that carries the turn. */
    steps: [] as Step[],
    calls: 0,
    /** A chat turn is the call that offers tools; elsewhere every call is the request's own. */
    onlyToolCalls: true,
    logError: vi.fn(),
  };
});

type Step =
  | { kind: "text"; text: string }
  | { kind: "tool"; name: string; args: Record<string, unknown>; preamble?: string }
  | { kind: "error" }
  /** The provider's stream dies, after sending `text` if there is any. */
  | { kind: "dies"; text?: string }
  /** The provider keeps the stream open, after sending `text` if there is any. */
  | { kind: "hangs"; text?: string };

const pass = (_q: unknown, _s: unknown, n: () => void) => n();
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: h.logError, debug: vi.fn() } }));
vi.mock("../../server/auth", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => {
    req.user = { id: h.userId };
    n();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: Record<string, unknown>, _s: unknown, n: () => void) => {
    req.organization = h.org;
    req.organizationId = h.org.id;
    req.isFounder = false;
    n();
  },
}));
vi.mock("../../server/middleware/rateLimit", async (orig) => ({ ...(await orig<Record<string, unknown>>()), aiLimiter: pass }));
vi.mock("../../server/middleware/expensiveEndpointGuard", () => ({ paxChatGuard: pass }));
vi.mock("../../server/middleware/requirePaxDisclosure", () => ({ requirePaxDisclosure: pass }));
vi.mock("../../server/services/solene/preCallConstitutionalChecker", () => ({
  checkPromptAgainstConstitution: async () => ({ allowed: h.screenAllows, immutableNumber: null }),
}));
vi.mock("../../server/services/byok/aiByok", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  getActiveAiByokChannel: async () => (h.ownKey ? "openai" : null),
  resolveAiByokClient: async () => null,
}));

/** The provider. A side call of a chat turn (memory extraction, scoring) gets a plain line back. */
const providerFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
  if (!String(url instanceof Request ? url.url : url).includes("/chat/completions")) throw new Error("network is stubbed");
  const body = JSON.parse(String(init?.body)) as { stream?: boolean; tools?: unknown[] };
  const isTurn = !h.onlyToolCalls || Boolean(body.tools?.length);
  if (isTurn) h.calls++;
  const step: Step = isTurn ? (h.steps.length > 1 ? h.steps.shift()! : h.steps[0]) : { kind: "text", text: "ok" };
  if (step.kind === "error") return Response.json({ error: { message: "provider down" } }, { status: 400 });
  const toolCalls = step.kind === "tool" ? [{ index: 0, id: "t1", type: "function", function: { name: step.name, arguments: JSON.stringify(step.args) } }] : undefined;
  const content = step.kind === "tool" ? (step.preamble ?? null) : (step.text ?? null);
  if (!body.stream) {
    if (step.kind === "dies" || step.kind === "hangs") throw new Error("not for a plain call");
    return Response.json({ id: "x", choices: [{ index: 0, message: { role: "assistant", content, tool_calls: toolCalls }, finish_reason: "stop" }] });
  }
  const line = (delta: unknown) => new TextEncoder().encode(`data: ${JSON.stringify({ id: "x", choices: [{ index: 0, delta }] })}\n\n`);
  const stream = new ReadableStream<Uint8Array>({
    async start(c) {
      if (content !== null) c.enqueue(line({ content }));
      if (toolCalls) c.enqueue(line({ tool_calls: toolCalls }));
      if (step.kind === "hangs") {
        init?.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")));
        return;
      }
      if (step.kind === "dies") {
        // Let what was sent arrive before the connection drops.
        await new Promise((r) => setTimeout(r, 30));
        c.error(new Error("socket hang up"));
        return;
      }
      c.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
      c.close();
    },
  });
  return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
});

const tag = `pfa_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const CHAT = "/api/ai/chat";
const STREAM = "/api/ai/chat/stream";
const CAP = TIER_LIMITS.starter.ai_requests!;
const TASK: Step = { kind: "tool", name: "create_task", args: { title: "Call Ana" } };

describeReal("a failed Pax answer does not use a message (real DB)", () => {
  let db: typeof import("../../server/db")["db"];
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let limits: typeof import("../../server/services/usageLimits");
  let count: typeof import("../../server/services/paxMessageCount");
  let app: express.Express;
  const orgIds: number[] = [];

  const orgId = () => h.org.id as number;
  const used = async () => (await limits.getAllUsageLimits(orgId())).usage.ai_requests.current;
  const rows = () =>
    db.select().from(schema.usageEvents).where(orm.eq(schema.usageEvents.organizationId, orgId())).orderBy(schema.usageEvents.id);
  const send = (route: string, body: Record<string, unknown> = {}) => request(app).post(route).send({ message: "hi", ...body });
  const events = (text: string) =>
    text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>);

  /** Send a streamed turn and hang up once `until` has arrived; resolves when the server has settled it. */
  async function hangUpAfter(until: string | null) {
    const settle = vi.spyOn(count.PaxMessage.prototype, "settle");
    const server = app.listen(0);
    try {
      await new Promise<void>((resolve, reject) => {
        const req = http.request(
          { port: (server.address() as AddressInfo).port, path: STREAM, method: "POST", headers: { "Content-Type": "application/json" } },
          (res) => {
            let got = "";
            res.on("error", () => resolve());
            res.on("data", (d) => {
              got += d;
              if (until && got.includes(until)) {
                req.destroy();
                resolve();
              }
            });
          },
        );
        req.on("error", () => resolve());
        req.end(JSON.stringify({ message: "hi" }));
        if (!until) {
          const started = Date.now();
          const poll = setInterval(() => {
            if (h.calls > 0) {
              clearInterval(poll);
              // Once the provider has the request the server is waiting on it.
              setTimeout(() => { req.destroy(); resolve(); }, 50);
            } else if (Date.now() - started > 20_000) {
              clearInterval(poll);
              reject(new Error("the provider was never called"));
            }
          }, 10);
        }
      });
      await vi.waitFor(() => expect(settle).toHaveBeenCalled(), { timeout: 10_000 });
      await settle.mock.results.at(-1)!.value;
    } finally {
      settle.mockRestore();
      server.close();
    }
  }

  beforeAll(async () => {
    vi.stubGlobal("fetch", providerFetch);
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    limits = await import("../../server/services/usageLimits");
    count = await import("../../server/services/paxMessageCount");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-ai")).registerAIRoutes(app);
    (await import("../../server/routes-leads")).registerLeadRoutes(app);
    (await import("../../server/routes-campaigns")).registerCampaignRoutes(app);
    const { getOrCreateOrg } = await import("../../server/middleware/getOrCreateOrg");
    app.use("/docs", getOrCreateOrg, (await import("../../server/routes-document-intelligence")).default);
  }, 180_000);

  beforeEach(async () => {
    const ownerId = `${tag}-${orgIds.length}`;
    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Failed answers ${ownerId}`, slug: ownerId, ownerId, subscriptionTier: "starter", subscriptionStatus: "active" })
      .returning();
    orgIds.push(org.id);
    h.org = org;
    h.userId = ownerId;
    h.screenAllows = true;
    h.ownKey = false;
    h.steps = [{ kind: "text", text: "You have three open deals." }];
    h.calls = 0;
    h.onlyToolCalls = true;
    h.logError.mockClear();
  });

  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    vi.unstubAllGlobals();
    const { inArray } = orm;
    // Late fire-and-forget writes (memory, scoring) finish first.
    await new Promise((r) => setTimeout(r, 500));
    await db.delete(schema.aiMessages).where(
      inArray(schema.aiMessages.conversationId, db.select({ id: schema.aiConversations.id }).from(schema.aiConversations).where(inArray(schema.aiConversations.organizationId, orgIds))),
    );
    // Twice: a row another table still points at goes on the second pass.
    for (let pass = 0; pass < 2; pass++) {
      for (const table of Object.values(schema)) {
        if (!orm.is(table, PgTable)) continue;
        const { organizationId } = orm.getTableColumns(table);
        if (organizationId) await db.delete(table).where(inArray(organizationId, orgIds)).catch(() => undefined);
      }
    }
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgIds));
  }, 60_000);

  describe.each([CHAT, STREAM])("%s", (route) => {
    it("a delivered answer uses one message", async () => {
      const res = await send(route);
      expect(res.status).toBe(200);
      expect(res.text).toContain("You have three open deals.");
      expect(await used()).toBe(1);
    });

    it("the model failing uses none", async () => {
      h.steps = [{ kind: "error" }];
      const res = await send(route);
      if (route === CHAT) expect(res.status).toBe(500);
      else expect(events(res.text).at(-1)?.type).toBe("error");
      expect(await used()).toBe(0);
      expect(await rows()).toMatchObject([{ quantity: 0, metadata: { notDelivered: expect.any(String) } }]);
    });

    it.each(["", "  \n"])("an empty answer (%j) uses none and charges nothing", async (text) => {
      h.steps = [{ kind: "text", text }];
      const res = await send(route);
      if (route === CHAT) {
        expect(res.status).toBe(503);
        expect(res.body.message).toMatch(/couldn't produce an answer/);
      }
      expect(await used()).toBe(0);
      const charged = await db.select().from(schema.usageRecords).where(orm.eq(schema.usageRecords.organizationId, orgId()));
      expect(charged).toEqual([]);
    });

    it("a tool that changed something, then a failure, uses one: the work was done", async () => {
      h.steps = [TASK, { kind: "error" }];
      await send(route);
      const tasks = await db.select().from(schema.tasks).where(orm.eq(schema.tasks.organizationId, orgId()));
      expect(tasks.map((t) => t.title)).toEqual(["Call Ana"]);
      expect(await used()).toBe(1);
    });

    it("a message Pax filed for approval, then a failure, uses one", async () => {
      h.steps = [{ kind: "tool", name: "send_email", args: { to: "ana@example.com", subject: "Hello", body: "Hi Ana" } }, { kind: "error" }];
      await send(route);
      const asks = await db.select().from(schema.pendingActions).where(orm.eq(schema.pendingActions.organizationId, orgId()));
      expect(asks).toHaveLength(1);
      expect(await used()).toBe(1);
    });

    it("a tool that only looked, or was refused, then a failure, uses none", async () => {
      h.steps = [{ kind: "tool", name: "get_tasks", args: {}, preamble: "Let me look that up. " }, { kind: "error" }];
      await send(route);
      expect(h.calls).toBe(2);
      expect(await used()).toBe(0);

      h.steps = [{ kind: "tool", name: "update_task", args: { task_id: 2_000_000_000, status: "completed" } }, { kind: "error" }];
      await send(route);
      expect(h.calls).toBe(4);
      expect(await used()).toBe(0);
    });

    it("a refusal that never reached the model uses none", async () => {
      h.screenAllows = false;
      await send(route);
      expect(h.calls).toBe(0);
      expect(await used()).toBe(0);
    });

    it("a turn refused for credits uses none", async () => {
      await db.update(schema.organizations).set({ subscriptionTier: "free" }).where(orm.eq(schema.organizations.id, orgId()));
      h.org = { ...h.org, subscriptionTier: "free" };
      const res = await send(route);
      expect(res.status).toBe(402);
      expect(await used()).toBe(0);
    });

    it("ten turns at once with one message left: one is answered, nine are refused", async () => {
      await db.insert(schema.usageEvents).values({ organizationId: orgId(), eventType: "ai_request", quantity: CAP - 1 });
      const all = await Promise.all(Array.from({ length: 10 }, () => send(route)));
      expect(all.map((r) => r.status).sort()).toEqual([200, ...Array(9).fill(429)]);
      const refused = all.find((r) => r.status === 429)!;
      expect(refused.body).toMatchObject({ error: "PLAN_LIMIT_REACHED", details: { currentCount: CAP, currentLimit: CAP } });
      expect(h.calls).toBe(1);
      expect(await used()).toBe(CAP);
    });

    it("the last message, failed, is still there to send again", async () => {
      await db.insert(schema.usageEvents).values({ organizationId: orgId(), eventType: "ai_request", quantity: CAP - 1 });
      h.steps = [{ kind: "error" }];
      await send(route);
      expect(await used()).toBe(CAP - 1);
      h.steps = [{ kind: "text", text: "Here it is." }];
      expect((await send(route)).status).toBe(200);
      expect((await send(route)).status).toBe(429);
      expect(await used()).toBe(CAP);
    });

    it("an organization on its own AI key is not capped", async () => {
      await db.insert(schema.usageEvents).values({ organizationId: orgId(), eventType: "ai_request", quantity: CAP - 1 });
      h.ownKey = true;
      const all = await Promise.all([send(route), send(route), send(route)]);
      expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(await used()).toBe(CAP + 2);
    });
  });

  it("an empty stream's message is given back before the page is told it is done", async () => {
    h.steps = [{ kind: "text", text: "" }];
    // The page re-reads its count on "done", so the order is what matters.
    const order: string[] = [];
    const update = db.update.bind(db);
    vi.spyOn(db, "update").mockImplementation(((table: Parameters<typeof db.update>[0]) => {
      if (table === schema.usageEvents) order.push("given back");
      return update(table);
    }) as typeof db.update);
    const write = http.ServerResponse.prototype.write;
    vi.spyOn(http.ServerResponse.prototype, "write").mockImplementation(function (this: http.ServerResponse, ...a: unknown[]) {
      if (String(a[0]).includes('"type":"done"')) order.push("done");
      return (write as (...x: unknown[]) => boolean).apply(this, a);
    });
    await send(STREAM);
    expect(order).toEqual(["given back", "done"]);
    expect(await used()).toBe(0);
  });

  it("a stream the provider drops: none before any text, one after", async () => {
    h.steps = [{ kind: "dies" }];
    const before = await send(STREAM);
    expect(events(before.text).at(-1)?.type).toBe("error");
    expect(await used()).toBe(0);

    h.steps = [{ kind: "dies", text: "Your three deals are" }];
    const after = await send(STREAM);
    expect(after.text).toContain("Your three deals are");
    expect(await used()).toBe(1);
  });

  it("Stop, or a lost connection: none before any text, one after", async () => {
    h.steps = [{ kind: "hangs" }];
    await hangUpAfter(null);
    expect(await used()).toBe(0);

    h.steps = [{ kind: "hangs", text: "Your three deals are" }];
    await hangUpAfter("Your three deals are");
    expect(await used()).toBe(1);
  });

  it("Stop after a tool changed something uses one", async () => {
    h.steps = [TASK, { kind: "hangs" }];
    await hangUpAfter("tool_result");
    expect(await used()).toBe(1);
  });

  it("taking back touches only this turn's own row, however often it is asked", async () => {
    const other = await count.countPaxMessage(orgId());
    const mine = await count.countPaxMessage(orgId());
    if (!other.ok || !mine.ok) throw new Error("refused under the cap");
    await Promise.all([mine.message.settle("failed"), mine.message.settle("failed")]);
    await mine.message.settle("failed again");
    expect((await rows()).map((r) => r.quantity)).toEqual([1, 0]);
    expect((await rows())[1].metadata).toEqual({ notDelivered: "failed" });
  });

  it("a take-back that cannot be written is logged and the customer still gets the real error", async () => {
    h.steps = [{ kind: "error" }];
    const update = db.update.bind(db);
    vi.spyOn(db, "update").mockImplementation(((table: Parameters<typeof db.update>[0]) => {
      if (table === schema.usageEvents) throw new Error("db down");
      return update(table);
    }) as typeof db.update);
    const res = await send(STREAM);
    expect(events(res.text).at(-1)).toMatchObject({ type: "error", content: "AI request failed. Please try again." });
    expect(h.logError).toHaveBeenCalledWith(expect.stringContaining("stayed counted"), expect.any(Error), expect.anything());
    vi.restoreAllMocks();
    expect(await used()).toBe(1);
  });

  it("an AI lead follow-up: one when written, none when it fails or comes back blank", async () => {
    h.onlyToolCalls = false;
    const [lead] = await db.insert(schema.leads).values({ organizationId: orgId(), firstName: "Ana", lastName: "Ruiz" }).returning();
    const url = `/api/leads/${lead.id}/nurture`;
    for (const [step, status, total] of [
      [{ kind: "error" }, 500, 0],
      [{ kind: "text", text: '{"subject":"Hello","message":" "}' }, 500, 0],
      [{ kind: "text", text: '{"subject":"Hello","message":"Hi Ana"}' }, 200, 1],
    ] as Array<[Step, number, number]>) {
      h.steps = [step];
      expect((await request(app).post(url)).status).toBe(status);
      expect(await used()).toBe(total);
    }
  });

  it("campaign suggestions: one from the AI, none when the built-in rules stand in or nothing was asked", async () => {
    h.onlyToolCalls = false;
    // Replies are counted from what is logged, not from a stored number (#1636),
    // and a campaign with none logged is not judged at all.
    const now = Date.now();
    const campaign = async (name: string, totalSent: number, replied: boolean) => {
      const [c] = await db.insert(schema.campaigns).values({ organizationId: orgId(), name, type: "sms", totalSent }).returning();
      const [lead] = await db.insert(schema.leads).values({ organizationId: orgId(), firstName: name, lastName: "Owner" }).returning();
      if (replied) {
        await db.insert(schema.campaignDeliveryEvents).values({ campaignId: c.id, leadId: lead.id, channel: "sms", status: "sent", sentAt: new Date(now - 2 * 86_400_000) });
        await db.insert(schema.campaignResponses).values({ organizationId: orgId(), leadId: lead.id, campaignId: c.id, channel: "sms", responseDate: new Date(now - 86_400_000) });
      }
      return c;
    };
    const weak = await campaign("Weak", 1000, true);
    const strong = await campaign("Strong", 10, true);
    const silent = await campaign("Silent", 100, false);
    const optimize = (id: number) => request(app).post(`/api/campaigns/${id}/optimize`);

    h.steps = [{ kind: "error" }];
    expect((await optimize(weak.id)).body.source).toBe("rules");
    expect((await optimize(strong.id)).body.source).toBe("none");
    expect((await optimize(silent.id)).body.source).toBe("no_replies");
    expect(await used()).toBe(0);

    h.steps = [{ kind: "text", text: '{"suggestions":[{"type":"content","suggestion":"Shorten it","reasoning":"r","priority":"high"}]}' }];
    expect((await optimize(weak.id)).body.source).toBe("ai");
    expect(await used()).toBe(1);
    await db.delete(schema.campaignDeliveryEvents).where(orm.inArray(schema.campaignDeliveryEvents.campaignId, [weak.id, strong.id]));
  });

  it("document answers: one when the AI answered, none when it failed or was never asked", async () => {
    h.onlyToolCalls = false;
    const [read] = await db
      .insert(schema.documentAnalysis)
      .values({ organizationId: orgId(), documentType: "contract", documentName: "Lot 9", rawText: "Buyer pays $9,000", fileUrl: "https://files.invalid/lot9.png" })
      .returning();
    const [unread] = await db
      .insert(schema.documentAnalysis)
      .values({ organizationId: orgId(), documentType: "contract", documentName: "Lot 10" })
      .returning();
    const get = (id: number, what: string) => request(app).get(`/docs/documents/${id}/${what}`);

    h.steps = [{ kind: "error" }];
    // 2026-12-23: a failed reading is an error now, where it used to be an empty
    // list that read as "none found" (documentAnalysisFailuresAreSaid.test.ts).
    for (const res of [
      await get(read.id, "key-terms"),
      await get(read.id, "risks"),
      await get(read.id, "summary"),
      await request(app).post(`/docs/documents/${read.id}/process`),
    ]) {
      expect(res.status).toBeGreaterThanOrEqual(500);
    }
    expect(await used()).toBe(0);
    // Nothing was read out of this one yet, so the AI is not asked.
    h.steps = [{ kind: "text", text: '{"keyTerms":[],"riskFlags":[]}' }];
    const asked = h.calls;
    await get(unread.id, "key-terms");
    expect(h.calls).toBe(asked);
    expect((await get(2_000_000_000, "risks")).status).toBe(404);
    expect(await used()).toBe(0);

    // "No risks found" is an answer.
    await db.update(schema.documentAnalysis).set({ rawText: "Buyer pays $9,000" }).where(orm.eq(schema.documentAnalysis.id, read.id));
    expect((await get(read.id, "risks")).body).toEqual({ risks: [] });
    expect(await used()).toBe(1);
    // Nothing was read out of the other one, so there is nothing to compare or count.
    const compare = () => request(app).post(`/docs/documents/${read.id}/compare`).send({ compareDocumentId: unread.id });
    expect((await compare()).status).toBeGreaterThanOrEqual(400);
    expect(await used()).toBe(1);
    for (const [id, purchasePrice] of [[read.id, 9000], [unread.id, 9500]] as const) {
      await db.update(schema.documentAnalysis).set({ extractedData: { purchasePrice } }).where(orm.eq(schema.documentAnalysis.id, id));
    }
    expect((await compare()).status).toBe(200);
    expect(await used()).toBe(2);
  });
});
