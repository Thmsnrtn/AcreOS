/**
 * Census slice 22 — the rehab bid extraction routes answer an estimate they
 * could not read as a 422 with fixed copy, an unreadable PDF as a fixed-copy
 * 400, and everything else through Errors.internal.
 *
 * Measured on main 28b853b3f before the change:
 *   - POST /api/rehabs/:id/bids/extract and /extract-pdf answered EVERY throw
 *     from the extractor as a 400 carrying its text. That included the model
 *     provider's own failure text, and the AI operational states
 *     (no provider, spend/concurrency guards) that Errors.internal already
 *     maps to their designed 503/429 — so those became a generic 400.
 *   - /extract-pdf answered a parse failure as `PDF parse failed: <parser's
 *     text>`, and a failure to LOAD the parser the same way, as if the
 *     operator's file were at fault.
 *
 * The router and the real extractor run; the model call, the PDF parser,
 * auth, the org middleware and the upload middleware are faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { readFileSync } from "node:fs";
import { BID_ESTIMATE_UNREADABLE_COPY } from "../../server/services/bidEstimateRefusal";

const SENTINEL = "SENTINEL-b22e";
const LEAK = new RegExp(`${SENTINEL}|non-JSON|not a valid non-negative|PDF parse failed|provider said`, "i");
const ESTIMATE = "Roof tear-off and replace, 28 squares: $14,200. Interior paint, 1,600 sq ft: $4,800. Total $19,000.";

const h = vi.hoisted(() => ({
  modelReply: null as null | string,
  modelFault: null as unknown,
  pdfText: "",
  pdfFault: null as unknown,
}));

vi.mock("../../server/middleware/fileUploadSecurity", () => {
  const withFile = (req: { file?: unknown }, _res: unknown, next: () => void) => {
    req.file = { buffer: Buffer.from("%PDF-1.4"), mimetype: "application/pdf", originalname: "bid.pdf", size: 8 };
    next();
  };
  return {
    createUploadMiddleware: () => ({ array: () => withFile, single: () => withFile }),
    validateFileMiddleware: () => (_req: unknown, _res: unknown, next: () => void) => next(),
  };
});
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => {
    req.user = { id: "u1" };
    n();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown }, _s: unknown, n: () => void) => {
    req.organization = { id: 7 };
    n();
  },
}));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/services/aiRouter", () => ({
  routeSimpleTask: async () => {
    if (h.modelFault) throw h.modelFault;
    return { content: h.modelReply ?? "" };
  },
}));
// Rewritten 2026-12-21: this mocked pdf-parse as a callable default, which the
// installed 2.x does not have, so the suite passed while every real PDF was
// refused. The fake has the 2.x shape now; bidPdfIsRead.test.ts uses the real one.
vi.mock("pdf-parse", () => ({
  PDFParse: class {
    async getText() {
      if (h.pdfFault) throw h.pdfFault;
      return { pages: [{ num: 1, text: h.pdfText }], total: 1 };
    }
    async destroy() {}
  },
}));

import { registerBidEstimateRoutes } from "../../server/routes-bid-estimates";

function app() {
  const a = express();
  a.use(express.json());
  registerBidEstimateRoutes(a);
  return a;
}

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.modelReply = JSON.stringify({ totalCents: 1_900_000, categoryBreakdown: {}, confidence: 0.8, warnings: [] });
  h.modelFault = null;
  h.pdfText = ESTIMATE;
  h.pdfFault = null;
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

const ROUTES = [
  { name: "extract", send: (a: ReturnType<typeof app>) => request(a).post("/api/rehabs/r1/bids/extract").send({ text: ESTIMATE }) },
  { name: "extract-pdf", send: (a: ReturnType<typeof app>) => request(a).post("/api/rehabs/r1/bids/extract-pdf") },
] as const;

describe("an estimate the model could not read is a 422 with fixed copy", () => {
  for (const r of ROUTES) {
    it(`${r.name}: a non-JSON reply → 422 not_json`, async () => {
      h.modelReply = `Sorry, I can't help ${SENTINEL}`;
      const res = await r.send(app());
      expect(res.status).toBe(422);
      expect(res.body.message).toBe(BID_ESTIMATE_UNREADABLE_COPY.not_json);
      expect(res.body.details).toEqual({ code: "not_json" });
      expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    });

    it(`${r.name}: a negative total → 422 invalid_total`, async () => {
      h.modelReply = JSON.stringify({ totalCents: -5 });
      const res = await r.send(app());
      expect(res.status).toBe(422);
      expect(res.body.message).toBe(BID_ESTIMATE_UNREADABLE_COPY.invalid_total);
      expect(res.body.details).toEqual({ code: "invalid_total" });
    });

    it(`${r.name}: a provider failure is a 500 with none of its text`, async () => {
      h.modelFault = new Error(`provider said 401: key sk-${SENTINEL}`);
      const res = await r.send(app());
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    });

    it(`${r.name}: no AI provider keeps its designed 503`, async () => {
      h.modelFault = Object.assign(new Error(`No AI providers available ${SENTINEL}`), {
        name: "NoAIProviderError",
        code: "NO_AI_PROVIDER",
      });
      const res = await r.send(app());
      expect(res.status).toBe(503);
      expect(JSON.stringify(res.body)).not.toMatch(LEAK);
    });

    it(`${r.name}: a readable estimate still extracts`, async () => {
      const res = await r.send(app());
      expect(res.status).toBe(200);
      expect(res.body.extracted.totalCents).toBe(1_900_000);
    });
  }
});

describe("an unreadable PDF", () => {
  it("is a 400 with fixed copy and its code, never the parser's text", async () => {
    h.pdfFault = new Error(`Invalid PDF structure ${SENTINEL}`);
    const res = await request(app()).post("/api/rehabs/r1/bids/extract-pdf");
    expect(res.status).toBe(400);
    expect(res.body.details).toEqual({ code: "pdf_unreadable" });
    expect(res.body.message).toMatch(/couldn't read this PDF/);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});

describe("the extractor refuses by class", () => {
  it("each refusal carries its code", async () => {
    const { extractBidEstimate } = await import("../../server/services/bidEstimateExtractor");
    const { BidEstimateUnreadableError } = await import("../../server/services/bidEstimateRefusal");
    const empty = await extractBidEstimate("  ").catch((e) => e);
    h.modelReply = "nope";
    const notJson = await extractBidEstimate(ESTIMATE).catch((e) => e);
    h.modelReply = JSON.stringify({ totalCents: "lots" });
    const badTotal = await extractBidEstimate(ESTIMATE).catch((e) => e);
    expect([empty, notJson, badTotal].map((e) => e instanceof BidEstimateUnreadableError && e.code)).toEqual([
      "empty",
      "not_json",
      "invalid_total",
    ]);
  });
});

describe("the parser is loaded outside the parse's try", () => {
  it("a failure to load pdf-parse is not answered as the operator's file", async () => {
    const { stripComments } = await import("../helpers/stripComments");
    const src = stripComments(readFileSync("server/routes-bid-estimates.ts", "utf8"));
    const load = src.indexOf('await import("pdf-parse")');
    const tryAt = src.indexOf("try {", load);
    const parseAt = src.indexOf("await readPdf(file.buffer)");
    expect(load).toBeGreaterThan(-1);
    expect(tryAt).toBeGreaterThan(load);
    expect(parseAt).toBeGreaterThan(tryAt);
    expect(src).not.toMatch(/PDF parse failed: \$\{/);
  });
});
