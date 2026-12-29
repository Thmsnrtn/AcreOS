/**
 * Document analysis: a failed or missing AI read is an error, never an empty
 * list. The page renders an empty list as "No significant risks detected".
 *
 * The real router and the real service run; the database and the model call are
 * faked.
 */
import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  doc: {} as Record<string, unknown>,
  writes: [] as Record<string, unknown>[],
  client: true,
  asked: 0,
  counted: 0,
  allowance: true,
  reply: (() => "") as () => string,
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/middleware/usageLimitGate", () => ({
  usageLimitGate: () => (_q: unknown, res: { status: (n: number) => { json: (b: unknown) => void } }, n: () => void) => {
    h.counted += 1;
    if (h.allowance) n();
    else res.status(429).json({ error: "LIMIT" });
  },
  aiByokThresholdGate: () => (_q: unknown, _s: unknown, n: () => void) => n(),
}));
vi.mock("../../server/storage", () => ({ storage: { trackUsage: vi.fn() } }));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: () => (h.client ? {} : null) }));
vi.mock("../../server/services/aiSpendGuard", () => ({
  meteredChatCompletion: async () => {
    h.asked += 1;
    return { choices: [{ message: { content: h.reply() } }] };
  },
}));
vi.mock("../../server/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [h.doc] }) }) }),
    update: () => ({
      set: (values: Record<string, unknown>) => {
        h.writes.push(values);
        Object.assign(h.doc, values);
        const done = Promise.resolve([h.doc]);
        return { where: () => Object.assign(done, { returning: async () => [h.doc] }) };
      },
    }),
    insert: () => ({ values: async () => undefined }),
  },
}));

import router from "../../server/routes-document-intelligence";

const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  Object.assign(req, { organization: { id: 7 }, organizationId: 7 });
  next();
});
app.use("/d", router);

beforeEach(() => {
  h.doc = { id: 1, organizationId: 7, documentType: "contract", documentName: "PSA", fileUrl: "https://files.test/psa.png", rawText: "Buyer pays $5,000." };
  h.writes = [];
  h.client = true;
  h.asked = 0;
  h.counted = 0;
  h.allowance = true;
  h.reply = () => JSON.stringify({ riskFlags: [], keyTerms: [] });
});

const READS = ["risks", "key-terms", "summary"] as const;

describe("the three result reads", () => {
  for (const read of READS) {
    it(`${read}: a failed AI call is an error`, async () => {
      h.reply = () => { throw new Error("provider down"); };
      const res = await request(app).get(`/d/documents/1/${read}`);
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(res.body.risks ?? res.body.terms ?? res.body.summary).toBeUndefined();
    });

    it(`${read}: no AI connected is a 503`, async () => {
      h.client = false;
      expect((await request(app).get(`/d/documents/1/${read}`)).status).toBe(503);
    });

    it.each([["never read", null], ["an old unread placeholder", "[Placeholder: Text extraction from x pending. OpenAI Vision can be used for OCR.]"]])(
      `${read}: %s says to run the analysis`, async (_name, rawText) => {
        h.doc.rawText = rawText;
        const res = await request(app).get(`/d/documents/1/${read}`);
        expect(res.status).toBe(422);
        expect(res.body.details).toEqual({ code: "document_not_read" });
      });
  }

  it.each(["", "not json", "{}", "null", '{"riskFlags":"none"}'])("risks: the reply %j is a failed reply, not \"none found\"", async (reply) => {
    h.reply = () => reply;
    const res = await request(app).get("/d/documents/1/risks");
    expect(res.status).toBe(502);
    expect(res.body.message).toMatch(/didn't finish/);
  });

  it("an empty list the AI really returned is still an empty list", async () => {
    const res = await request(app).get("/d/documents/1/risks");
    expect([res.status, res.body.risks]).toEqual([200, []]);
  });
});

describe("running the analysis", () => {
  it("text that could not be read fails the run and stores no text", async () => {
    h.doc.rawText = null;
    h.reply = () => { throw new Error("provider down"); };
    const res = await request(app).post("/d/documents/1/process");
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(h.doc.status).toBe("failed");
    expect(h.writes.some((w) => "rawText" in w || w.status === "completed")).toBe(false);
  });

  it("a page with no text in it says so", async () => {
    h.reply = () => " ";
    const res = await request(app).post("/d/documents/1/process");
    expect(res.status).toBe(502);
    expect(res.body.message).toMatch(/couldn't find any text/);
  });

  it("a run that works completes", async () => {
    const res = await request(app).post("/d/documents/1/process");
    expect(res.status, res.text).toBe(200);
    expect(h.doc.status).toBe("completed");
  });
});

/**
 * An analysis saves its risks, terms and summary. Opening the document again
 * used to ask the AI for all three, up to three messages a visit.
 */
describe("opening an analyzed document again", () => {
  const RISK = { issue: "No survey", severity: "high", recommendation: "Order one" };
  const TERM = { term: "Purchase Price", value: "$5,000", importance: "high" };
  const FIELD = { risks: "risks", "key-terms": "terms", summary: "summary" } as const;
  const openAll = async () => {
    const answers: Record<string, unknown> = {};
    for (const read of READS) {
      const res = await request(app).get(`/d/documents/1/${read}`);
      expect(res.status, res.text).toBe(200);
      answers[read] = res.body[FIELD[read]];
    }
    return answers;
  };

  it("reads back what the analysis saved, asks no AI and uses no message", async () => {
    h.reply = () => JSON.stringify({ riskFlags: [RISK], keyTerms: [TERM] });
    expect((await request(app).post("/d/documents/1/process")).status).toBe(200);
    h.asked = 0;
    h.counted = 0;
    const first = await openAll();
    expect(first).toEqual({ risks: [RISK], "key-terms": [TERM], summary: h.reply() });
    expect([h.asked, h.counted]).toEqual([0, 0]);
  });

  it("still opens when the messages are used up or no AI is connected", async () => {
    Object.assign(h.doc, { riskFlags: [RISK], keyTerms: [TERM], summary: "A sale for $5,000." });
    h.allowance = false;
    h.client = false;
    expect(await openAll()).toEqual({ risks: [RISK], "key-terms": [TERM], summary: "A sale for $5,000." });
  });

  it("an answer nobody saved is asked for once, then kept", async () => {
    h.reply = () => JSON.stringify({ riskFlags: [], keyTerms: [] });
    await openAll();
    expect([h.asked, h.counted]).toEqual([3, 3]);
    await openAll();
    expect([h.asked, h.counted]).toEqual([3, 3]);
  });

  it("an empty list from a run before failures were told apart is asked for again", async () => {
    Object.assign(h.doc, { riskFlags: [], processedAt: new Date("2026-12-01T00:00:00Z") });
    h.reply = () => JSON.stringify({ riskFlags: [RISK] });
    expect((await request(app).get("/d/documents/1/risks")).body.risks).toEqual([RISK]);
    expect(h.asked).toBe(1);
  });

  it("a saved list for a document nobody could read is not an answer", async () => {
    Object.assign(h.doc, { riskFlags: [RISK], rawText: null });
    expect((await request(app).get("/d/documents/1/risks")).status).toBe(422);
  });

  it("a summary that fails does not lose the analysis", async () => {
    h.reply = () => (h.asked === 5 ? "" : JSON.stringify({ riskFlags: [RISK], keyTerms: [TERM] }));
    expect((await request(app).post("/d/documents/1/process")).status).toBe(200);
    expect(h.doc).toMatchObject({ status: "completed", riskFlags: [RISK], keyTerms: [TERM], summary: null });
  });
});
