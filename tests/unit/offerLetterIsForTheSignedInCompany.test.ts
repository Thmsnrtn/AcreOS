/** An AI offer letter is written for the signed-in company, whatever the request names (2026-12-31). */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const { letter } = vi.hoisted(() => ({ letter: vi.fn(async () => ({ success: true, letter: "Dear", subject: "Offer" })) }));
vi.mock("../../server/services/aiOfferService", () => ({ generateOfferLetter: letter, generateOfferSuggestions: vi.fn(), predictAcceptanceProbability: vi.fn() }));
vi.mock("../../server/storage", () => ({ db: {}, storage: { getProperty: vi.fn(async () => null) } }));
vi.mock("../../server/db", () => ({ db: {}, pool: {} }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown }, _res: unknown, next: () => void) => { req.organization = { id: 7 }; next(); },
}));
vi.mock("../../server/utils/landStatus", () => ({ assertFeeSimpleOrThrow: vi.fn(), handleLandStatusError: () => false }));

let app: express.Express;
beforeEach(async () => {
  letter.mockClear();
  app = express();
  app.use(express.json());
  (await import("../../server/routes-crm-extras")).registerCRMExtrasRoutes(app);
});

describe("POST /api/ai/generate-letter", () => {
  it("writes for the company signed in, with the price and terms it was sent", async () => {
    const body = { property: { county: "Travis", state: "TX" }, offerAmount: 12000, buyerName: "Ada", tone: "friendly", terms: { closingDays: 21 }, sellerName: "Jane" };
    const res = await request(app).post("/api/ai/generate-letter").send({ ...body, organizationId: 999 });
    expect(res.status).toBe(200);
    expect(letter).toHaveBeenCalledWith(expect.objectContaining({ ...body, organizationId: 7 }));
  });
});
