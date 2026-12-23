/**
 * A contractor's PDF bid is read with the installed PDF library. The route
 * called a function the library no longer has, so every PDF was answered
 * "couldn't read this PDF". Real PDFs, real parser; only the model is faked.
 */
import express from "express";
import request from "supertest";
import PDFDocument from "pdfkit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makePdf } from "../helpers/pdfFixture";

const h = vi.hoisted(() => ({ asked: "" }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => { req.user = { id: "u1" }; n(); } }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown }, _s: unknown, n: () => void) => { req.organization = { id: 7 }; n(); },
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/services/aiRouter", () => ({
  routeSimpleTask: async (...args: unknown[]) => {
    h.asked = JSON.stringify(args);
    return { content: JSON.stringify({ totalCents: 1_900_000, categoryBreakdown: {}, confidence: 0.8, warnings: [] }) };
  },
}));

import { registerBidEstimateRoutes } from "../../server/routes-bid-estimates";

const app = express();
registerBidEstimateRoutes(app);
const send = (pdf: Buffer) => request(app).post("/api/rehabs/r1/bids/extract-pdf").attach("pdf", pdf, { filename: "bid.pdf", contentType: "application/pdf" });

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

beforeEach(() => { h.asked = ""; });

describe("POST /api/rehabs/:id/bids/extract-pdf", () => {
  it("reads the bid's own words and passes them on", async () => {
    const res = await send(await pdfSaying("Roof replace, 28 squares: $14,200. Interior paint: $4,800."));
    expect(res.status, res.text).toBe(200);
    expect(res.body.extracted.totalCents).toBe(1_900_000);
    expect(res.body.sourceText).toContain("28 squares: $14,200");
    expect(h.asked).toContain("28 squares: $14,200");
    expect(res.body.extracted.warnings.join()).not.toMatch(/Long PDF/);
  });

  it("a long bid says only its first pages were read", async () => {
    const res = await send(await makePdf(35));
    expect(res.status, res.text).toBe(200);
    expect(res.body.extracted.warnings).toContain("Long PDF: only the first 30 of 35 pages were read. Check the total against the rest.");
  });

  it("a file that is not a readable PDF is still refused in words", async () => {
    const res = await send(Buffer.from("%PDF-1.7 nothing here"));
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/PDF/);
  });
});
