/**
 * What the model is actually handed for one Pax turn: attached files and
 * @-mentioned records. The real body parsers, route, chat engine and database;
 * only the network is stubbed, and the assertions read the request the
 * provider would have received.
 *
 * Before: the side rail's files were refused (no mimeType → 422), the Pax
 * page's pictures were dropped, a PDF went out as raw bytes, and a mention
 * reached the model as "[LEAD] Ana: " with no id.
 *
 * Skips without ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import PDFDocument from "pdfkit";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("paxChatTurnInputs");

const h = vi.hoisted(() => ({
  orgId: 0,
  sent: [] as Array<{ messages: Array<{ role: string; content: unknown }> }>,
  reply: "Got it.",
  reserved: 0,
  providerFails: false,
}));

vi.hoisted(() => {
  process.env.AI_INTEGRATIONS_OPENROUTER_API_KEY = "test-key";
});

const pass = (_q: unknown, _s: unknown, n: () => void) => n();
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => {
    req.user = { id: "pax-inputs-user" };
    n();
  },
  requireFounder: pass,
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown }, _s: unknown, n: () => void) => {
    req.organization = { id: h.orgId, subscriptionTier: "pro" };
    n();
  },
}));
vi.mock("../../server/middleware/rateLimit", () => ({ aiLimiter: pass }));
vi.mock("../../server/middleware/expensiveEndpointGuard", () => ({ paxChatGuard: pass }));
vi.mock("../../server/middleware/requirePaxDisclosure", () => ({ requirePaxDisclosure: pass }));
vi.mock("../../server/middleware/usageLimitGate", () => ({ usageLimitGate: () => pass, aiByokThresholdGate: () => pass }));
vi.mock("../../server/services/solene/preCallConstitutionalChecker", () => ({
  checkPromptAgainstConstitution: async () => ({ allowed: true }),
}));
vi.mock("../../server/services/paxTurnFunding", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  paxTurnFunding: async () => "included",
  reservePaxTurn: async () => {
    h.reserved++;
    return { ok: true, charge: null };
  },
}));

/** The provider: records what it was sent and streams `h.reply` back. */
const providerFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
  if (!String(url instanceof Request ? url.url : url).includes("/chat/completions")) throw new Error("network is stubbed");
  const body = JSON.parse(String(init?.body));
  h.sent.push(body);
  if (h.providerFails) return new Response("{}", { status: 400 });
  if (!body.stream) {
    return Response.json({ id: "x", choices: [{ index: 0, message: { role: "assistant", content: h.reply }, finish_reason: "stop" }] });
  }
  const chunk = { id: "x", choices: [{ index: 0, delta: { content: h.reply }, finish_reason: "stop" }] };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
});

const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const dataUrl = (b: Buffer | string, mime: string) => `data:${mime};base64,${Buffer.from(b).toString("base64")}`;
const tag = `pti_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

function pdfSaying(text: string): Promise<Buffer> {
  return new Promise((resolve) => {
    const doc = new PDFDocument();
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.text(text);
    doc.end();
  });
}

describeReal("one Pax turn, as the model receives it (real DB)", () => {
  let db: typeof import("../../server/db")["db"];
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let app: express.Express;
  const orgIds: number[] = [];
  let mine: { lead: number; property: number; deal: number };
  let theirs: { lead: number; property: number; deal: number };

  const records = async (organizationId: number) => {
    const [lead] = await db.insert(schema.leads).values({ organizationId, firstName: "Ana", lastName: "Ruiz" }).returning();
    const [property] = await db
      .insert(schema.properties)
      .values({ organizationId, apn: `${tag}-${organizationId}`, county: "Travis", state: "TX", sizeAcres: "5" })
      .returning();
    const [deal] = await db.insert(schema.deals).values({ organizationId, propertyId: property.id, type: "acquisition" }).returning();
    return { lead: lead.id, property: property.id, deal: deal.id };
  };

  beforeAll(async () => {
    vi.stubGlobal("fetch", providerFetch);
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    drizzle = await import("drizzle-orm");
    for (const side of ["mine", "theirs"]) {
      const [org] = await db
        .insert(schema.organizations)
        .values({ name: `Inputs ${side} ${tag}`, slug: `inputs-${side}-${tag}`, ownerId: `inputs-${side}-${tag}` })
        .returning();
      orgIds.push(org.id);
    }
    h.orgId = orgIds[0];
    mine = await records(orgIds[0]);
    theirs = await records(orgIds[1]);

    const { installBodyParsers } = await import("../../server/middleware/bodyParsing");
    const { registerAIRoutes } = await import("../../server/routes-ai");
    app = express();
    installBodyParsers(app);
    registerAIRoutes(app);
  }, 120_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    const { inArray, eq } = drizzle;
    const convs = await db.select({ id: schema.aiConversations.id }).from(schema.aiConversations).where(inArray(schema.aiConversations.organizationId, orgIds));
    for (const c of convs) await db.delete(schema.aiMessages).where(eq(schema.aiMessages.conversationId, c.id));
    await db.delete(schema.aiConversations).where(inArray(schema.aiConversations.organizationId, orgIds));
    await db.delete(schema.usageEvents).where(inArray(schema.usageEvents.organizationId, orgIds));
    await db.delete(schema.aiTelemetryEvents).where(inArray(schema.aiTelemetryEvents.organizationId, orgIds));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgIds));
  });

  beforeEach(() => {
    h.sent = [];
    h.reply = "Got it.";
    h.reserved = 0;
    h.providerFails = false;
  });

  const turn = (body: Record<string, unknown>) => request(app).post("/api/ai/chat/stream").send({ message: "What is in this?", ...body });
  const events = (text: string) =>
    text.split("\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>);
  /** The last streamed request is the turn itself (a thinking pass may come first). */
  const sentTurn = () => h.sent[h.sent.length - 1].messages;

  it("a CSV from the side rail's old payload (no type) and a PDF arrive as text, marked as data", async () => {
    const res = await turn({
      files: [
        { name: "leads.csv", content: dataUrl("name,county\nAna,Travis", "") },
        { name: "deed.pdf", content: dataUrl(await pdfSaying("Grantor conveys lot 9"), "application/pdf"), mimeType: "application/pdf" },
      ],
    });
    expect(res.status).toBe(200);
    const user = String(sentTurn().at(-1)?.content);
    expect(user).toContain("What is in this?");
    expect(user).toContain("county: Travis");
    expect(user).toContain("Grantor conveys lot 9");
    expect(user).not.toContain("%PDF");
    expect(user).toContain("<<USER_DATA>>");
    expect(events(res.text).at(-1)?.type).toBe("done");
  });

  it("a picture arrives as a picture", async () => {
    const res = await turn({ files: [{ name: "plat.png", content: `data:image/png;base64,${PNG_BASE64}`, mimeType: "image/png" }] });
    expect(res.status).toBe(200);
    expect(sentTurn().at(-1)?.content).toEqual(
      expect.arrayContaining([{ type: "image_url", image_url: { url: `data:image/png;base64,${PNG_BASE64}` } }]),
    );
  });

  it("an answer about the file is not withheld as unsupported", async () => {
    h.reply = "Your file has 2 leads: lead 812 and lead 813.";
    const res = await turn({ files: [{ name: "leads.csv", content: dataUrl("lead\n812\n813", "text/csv"), mimeType: "text/csv" }] });
    const types = events(res.text).map((e) => e.type);
    expect(types).toContain("done");
    expect(types).not.toContain("correction");
  });

  it("a file Pax cannot read is refused in words, before the turn is counted or charged", async () => {
    const res = await turn({ files: [{ name: "book.xlsx", content: dataUrl("PK", ""), mimeType: "" }] });
    expect(res.status).toBe(422);
    expect(res.body.message).toBe("Pax can't read book.xlsx. Save it as a CSV and attach that.");
    expect(h.reserved).toBe(0);
    expect(h.sent).toEqual([]);
  });

  it("knowledge and project uploads store a PDF's text and refuse what they cannot read", async () => {
    const pdf = dataUrl(await pdfSaying("Buy box: 5 to 20 acres"), "application/pdf");
    const saved = await request(app).post("/api/ai/knowledge").send({ name: "criteria.pdf", content: pdf, mimeType: "application/pdf" });
    expect(saved.status).toBe(200);
    expect(saved.body.extractedContent).toContain("Buy box: 5 to 20 acres");
    expect(saved.body.extractedContent).not.toContain("%PDF");

    const project = await request(app).post("/api/ai/projects").send({ name: "P" });
    const files = `/api/ai/projects/${project.body.id}/files`;
    const inProject = await request(app).post(files).send({ fileName: "criteria.pdf", content: pdf, mimeType: "application/pdf" });
    expect(inProject.body.extractedContent).toContain("Buy box: 5 to 20 acres");

    const picture = `data:image/png;base64,${PNG_BASE64}`;
    for (const res of [
      await request(app).post("/api/ai/knowledge").send({ name: "plat.png", content: picture, mimeType: "image/png" }),
      await request(app).post(files).send({ fileName: "plat.png", content: picture, mimeType: "image/png" }),
      await request(app).post("/api/ai/knowledge").send({ name: "book.xlsx", content: dataUrl("PK", ""), mimeType: "application/zip" }),
    ]) {
      expect(res.status).toBe(422);
      expect(res.body.message).toMatch(/^Pax can't/);
    }
    expect((await request(app).get("/api/ai/knowledge")).body).toHaveLength(1);
    expect((await request(app).get(files)).body).toHaveLength(1);
  });

  it("a mentioned record reaches the model with its id; another organization's is dropped", async () => {
    const res = await turn({
      message: "Summarise these",
      mentionedEntities: [
        { type: "lead", id: mine.lead, name: "Ana Ruiz" },
        { type: "property", id: String(mine.property), name: "Travis lot" },
        { type: "deal", id: mine.deal, name: "The deal" },
        { type: "lead", id: theirs.lead, name: "Foreign lead" },
        { type: "property", id: theirs.property, name: "Foreign lot" },
        { type: "deal", id: theirs.deal, name: "Foreign deal" },
        { type: "constructor", id: 1, name: "Not a record" },
        { type: "lead", id: 99_999_999_999, name: "Too big" },
      ],
    });
    expect(res.status).toBe(200);
    const block = String(sentTurn()[0].content).match(/=== MENTIONED ENTITIES ===\n([\s\S]*?)\n=== END/)?.[1];
    expect(block?.split("\n")).toEqual([
      `[LEAD id ${mine.lead}] Ana Ruiz`,
      `[PROPERTY id ${mine.property}] Travis lot`,
      `[DEAL id ${mine.deal}] The deal`,
    ]);
  });

  it("a provider failure ends the stream with a reason", async () => {
    h.providerFails = true;
    const res = await turn({ message: "hi" });
    expect(events(res.text).at(-1)).toMatchObject({ type: "error", content: "AI request failed. Please try again." });
  });
});
