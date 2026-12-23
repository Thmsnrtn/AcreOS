/**
 * Our AI account runs out of credit, against a real database.
 *
 * Every customer's Pax stops at once. The customer read "We've been notified"
 * and nobody was: the refusal ended in a log line (found 2026-12-23 on
 * staging). Now:
 *
 *   1. A refused call on our account pages the founder, from every place an AI
 *      call is made, and the customer's sentence is true.
 *   2. A refused call on the customer's OWN key pages nobody and names the key:
 *      waiting for us would never have fixed it.
 *
 * No model is called: the provider's answer is a stub on the wire.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import OpenAI from "openai";
import type { RaiseAlertInput } from "../../server/services/alertSpine";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { listServerSources, rel } from "../helpers/serverPopulation";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

useRealDb("aiCreditRunsOut.realdb.test.ts");
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const h = vi.hoisted(() => ({ alerts: [] as unknown[], ownKey: false, replyOnly: false, refusal: { status: 402, body: {} as unknown } }));
vi.mock("../../server/services/alertSpine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/alertSpine")>()),
  raiseAlert: async (input: unknown) => {
    h.alerts.push(input);
    return { paged: true, findingRecorded: true, systemAlertWritten: true };
  },
}));
const wire = () => new OpenAI({ apiKey: "sk-test", baseURL: "https://openrouter.ai/api/v1", maxRetries: 0 });
vi.mock("../../server/services/byok/aiByok", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/byok/aiByok")>()),
  resolveAiByokClient: async () => (h.ownKey ? { client: wire(), channel: "openrouter", mapModel: (m: string) => m } : null),
}));

const alerts = () => h.alerts as RaiseAlertInput[];
const settled = () => new Promise((r) => setTimeout(r, 50));

describe.runIf(realDbAvailable)("the AI account runs out of credit (real DB)", () => {
  const tag = `aic${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let executive: typeof import("../../server/ai/executive");
  let org: import("../../shared/schema").Organization;

  beforeAll(async () => {
    process.env.FIELD_ENCRYPTION_KEY ||= "ab".repeat(32);
    process.env.AI_INTEGRATIONS_OPENROUTER_API_KEY = "sk-or-test";
    process.env.AI_PLATFORM_DAILY_CEILING_CENTS = "100000000";
    vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
      // A turn makes smaller calls round the reply (memory, a title), and those
      // report too. Only the reply carries tools: refuse that one for credit and
      // the rest for something else, so the page can only come from the reply.
      const other = h.replyOnly && !String(init?.body ?? "").includes('"tools":[');
      const { status, body } = other ? { status: 400, body: {} } : h.refusal;
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    });
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    executive = await import("../../server/ai/executive");
    [org] = await db.insert(schema.organizations).values({ name: tag, slug: tag, ownerId: tag, subscriptionTier: "pro", subscriptionStatus: "active" }).returning();
  }, 180_000);

  beforeEach(() => {
    h.alerts.length = 0;
    h.ownKey = false;
    h.replyOnly = false;
    h.refusal = { status: 402, body: { error: { code: 402, message: "This request requires more credits. You requested 2048 tokens, but can only afford 12." } } };
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    const { pool } = await import("../../server/db");
    for (const t of [schema.aiTelemetryEvents, schema.aiCallLog, schema.aiConversations, schema.usageRecords, schema.usageEvents]) {
      await db.delete(t).where(orm.eq(t.organizationId, org.id)).catch(() => undefined);
    }
    await db.delete(schema.organizations).where(orm.eq(schema.organizations.id, org.id)).catch(() => undefined);
    await pool.end();
  });

  const askStream = async () => {
    const said: string[] = [];
    for await (const e of executive.processChatStream("Hello", org, `${tag}-u`, {})) if (e.type === "error") said.push(e.content ?? "");
    await settled();
    return said.join("|");
  };
  const ask = async () => {
    const said = await executive.processChat("Hello", org, `${tag}-u`, {}).then(() => "answered", (e: unknown) =>
      e instanceof executive.ProviderCreditError ? executive.outOfCreditMessage(e.onOwnKey) : String(e));
    await settled();
    return said;
  };

  for (const [name, turn] of [["the stream", askStream], ["the plain chat", ask]] as const) {
    it(`${name}: our account is empty, so the founder is paged and the customer is told so`, async () => {
      h.replyOnly = true;
      expect(await turn()).toContain("We've been notified");
      expect(alerts().length).toBeGreaterThan(0);
      for (const a of alerts()) expect(a).toMatchObject({ severity: "critical", source: "ai_provider_credit", dedupeKey: "openrouter" });
    });

    it(`${name}: the customer's own key is empty, so they are told which key and nobody is paged`, async () => {
      h.ownKey = true;
      const said = await turn();
      expect(said).toContain("Your own AI key is out of credit");
      expect(said).not.toContain("notified");
      expect(alerts()).toEqual([]);
    });
  }

  it("the shared gateway and the router page too", async () => {
    const { meteredChatCompletion, meteredEmbeddingsCreate } = await import("../../server/services/aiSpendGuard");
    const { routeAITask, TaskComplexity } = await import("../../server/services/aiRouter");
    const params = { model: "openai/gpt-4o-mini", messages: [{ role: "user" as const, content: "hi" }] };
    await expect(meteredChatCompletion(wire(), params, { taskType: "t", orgId: org.id, origin: "customer" })).rejects.toThrow();
    await settled();
    expect(alerts().map((a) => a.dedupeKey)).toEqual(["openrouter"]);

    h.alerts.length = 0;
    h.refusal = { status: 429, body: { error: { code: "insufficient_quota", message: "You exceeded your current quota" } } };
    await expect(meteredEmbeddingsCreate(wire(), { model: "text-embedding-3-small", input: "hi" }, { taskType: "t", orgId: org.id, origin: "customer" })).rejects.toThrow();
    await settled();
    expect(alerts().map((a) => a.dedupeKey)).toEqual(["openai"]);

    h.alerts.length = 0;
    await routeAITask({ taskType: "t", complexity: TaskComplexity.SIMPLE, messages: [{ role: "user", content: "hi" }] }, { orgId: org.id, skipBudget: true }).catch(() => undefined);
    await settled();
    expect(alerts().length).toBeGreaterThan(0);
  });

  it("any other failure pages nobody through this path", async () => {
    h.refusal = { status: 429, body: { error: { code: "rate_limited", message: "slow down" } } };
    await askStream();
    expect(alerts()).toEqual([]);
  });
});

it("every file that calls a model reports a refusal for lack of credit", () => {
  // Each calls the provider itself; everything else goes through one of them.
  const CALLS = /\.(?:completions|messages|embeddings)\.create\(|\.images\.generate\(/;
  const FOUNDER_TOOLS = [
    "server/services/adCreativeService.ts", // the founder's own ad pictures: the founder reads the refusal
    "server/services/solene/chat/anthropicClient.ts", // the founder's own chat: likewise
  ];
  const callers = listServerSources()
    .map((f) => ({ file: rel(f), src: stripComments(fs.readFileSync(path.resolve(f), "utf8")) }))
    .filter(({ src }) => CALLS.test(src));
  expect(callers.map((c) => c.file)).toEqual(expect.arrayContaining(["server/ai/executive.ts", "server/services/aiRouter.ts", "server/services/aiSpendGuard.ts", ...FOUNDER_TOOLS]));
  const silent = callers.filter(({ file, src }) => !FOUNDER_TOOLS.includes(file) && !/\breportAiCreditRefusal\(/.test(src)).map((c) => c.file);
  expect(silent).toEqual([]);
});
