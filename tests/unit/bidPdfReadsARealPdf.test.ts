/**
 * The bid PDF upload (POST /api/rehabs/:id/bids/extract-pdf, fix_and_flip
 * FF-5 / FW-6) reads a real PDF with the installed pdf-parse.
 *
 * Measured on main 8766a38 before the change: the route called
 * `(await import("pdf-parse")).default ?? module` as a function. pdf-parse
 * 2.4.5 has no default export (its module lists PDFParse and its exception
 * classes only), so the "function" was the module object, the call threw
 * inside the parse's try, and EVERY PDF, readable or not, was answered as
 * the fixed-copy 400 `pdf_unreadable`. The other bid extraction test mocks
 * pdf-parse with a default function, which is why nothing caught it.
 *
 * Here pdf-parse is NOT mocked: the PDFs are rendered with jsPDF and parsed
 * by the real library. The model call, auth, the org middleware and the
 * upload middleware are faked; the upload hands the route the bytes below.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { jsPDF } from "jspdf";
import { PDFParse } from "pdf-parse";

const ESTIMATE_LINES = [
  "Roof tear-off and replace, 28 squares: $14,200.",
  "Interior paint, 1,600 sq ft: $4,800.",
  "Total $19,000.",
];

const h = vi.hoisted(() => ({
  upload: Buffer.alloc(0) as Buffer,
  modelInputs: [] as string[],
}));

vi.mock("../../server/middleware/fileUploadSecurity", () => {
  const withFile = (req: { file?: unknown }, _res: unknown, next: () => void) => {
    req.file = { buffer: h.upload, mimetype: "application/pdf", originalname: "bid.pdf", size: h.upload.length };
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
  routeSimpleTask: async (_system: string, userPrompt: string) => {
    h.modelInputs.push(userPrompt);
    return { content: JSON.stringify({ totalCents: 1_900_000, categoryBreakdown: {}, confidence: 0.8, warnings: [] }) };
  },
}));

import { registerBidEstimateRoutes } from "../../server/routes-bid-estimates";

function app() {
  const a = express();
  a.use(express.json());
  registerBidEstimateRoutes(a);
  return a;
}

function renderPdf(pages: string[][]): Buffer {
  const doc = new jsPDF();
  pages.forEach((lines, i) => {
    if (i > 0) doc.addPage();
    lines.forEach((line, j) => doc.text(line, 10, 20 + j * 10));
  });
  return Buffer.from(doc.output("arraybuffer"));
}

const post = () => request(app()).post("/api/rehabs/r1/bids/extract-pdf");

beforeEach(() => {
  h.modelInputs = [];
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("a bid PDF with text is read by the real parser", () => {
  it("extracts, previews the PDF's own text, and hands that text to the model", async () => {
    h.upload = renderPdf([ESTIMATE_LINES]);
    const res = await post();
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.extracted.totalCents).toBe(1_900_000);
    expect(res.body.sourceText).toContain("Roof tear-off and replace, 28 squares: $14,200.");
    expect(res.body.sourceText).toContain("Total $19,000.");
    expect(h.modelInputs).toHaveLength(1);
    expect(h.modelInputs[0]).toContain("Interior paint, 1,600 sq ft: $4,800.");
  });

  it("keeps the parser's page markers out of the text", async () => {
    h.upload = renderPdf([ESTIMATE_LINES, ["Change order: dumpster $650."]]);
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.body.sourceText).toContain("Change order: dumpster $650.");
    expect(res.body.sourceText).not.toMatch(/--\s*\d+\s+of\s+\d+\s*--/);
  });

  it("releases the parser after reading", async () => {
    const destroy = vi.spyOn(PDFParse.prototype, "destroy");
    h.upload = renderPdf([ESTIMATE_LINES]);
    expect((await post()).status).toBe(200);
    expect(destroy).toHaveBeenCalledTimes(1);
  });
});

describe("a PDF with no text is answered as a scan, not sent to the model", () => {
  it("three blank pages are too short to extract, even counting pages", async () => {
    h.upload = renderPdf([[], [], []]);
    const res = await post();
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Couldn't extract usable text from the PDF \(got 0 chars\)/);
    expect(res.body.details?.code).not.toBe("pdf_unreadable");
    expect(h.modelInputs).toHaveLength(0);
  });
});

describe("bytes that are not a readable PDF stay a fixed-copy 400", () => {
  it("a broken PDF is pdf_unreadable and reaches no model", async () => {
    const destroy = vi.spyOn(PDFParse.prototype, "destroy");
    h.upload = Buffer.from("%PDF-1.4 this is not a real document");
    const res = await post();
    expect(res.status).toBe(400);
    expect(res.body.details).toEqual({ code: "pdf_unreadable" });
    expect(h.modelInputs).toHaveLength(0);
    expect(destroy).toHaveBeenCalledTimes(1);
  });
});
