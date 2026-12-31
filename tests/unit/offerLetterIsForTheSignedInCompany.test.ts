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
vi.mock("../../server/middleware/roleScope", async (importOriginal) => ({ ...(await importOriginal<object>()), userHasScope: vi.fn(async () => true) }));
vi.mock("../../server/services/paxReceipts", async (importOriginal) => ({ ...(await importOriginal<object>()), recordPaxEffect: vi.fn(async () => ({ written: true })) }));
vi.mock("../../server/services/paxPause", async (importOriginal) => ({ ...(await importOriginal<object>()), getPaxPauseState: vi.fn(async () => ({ paused: false })) }));
vi.mock("../../server/services/paxControls", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getPaxControls: vi.fn(async () => ({
    stance: "act_and_report", leadScoring: true, borrowerReminders: true, inboxDrafts: true,
    rails: { records: { leads: "act_and_report", properties: "act_and_report", deals: "act_and_report", tasks: "act_and_report", follow_ups: "act_and_report", account: "act_and_report" }, sends: "ask" },
    limits: { asksPerDay: null, creditSpendPerDay: null, browseCallsPerDay: null, batchRowsPerDay: null },
    members: {}, mySites: [], paused: false, pausedUntil: null, pausedBy: null, checkFailed: false, timezone: "America/Chicago",
  })),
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

// The audit of 2026-12-31: no test noticed when Pax wrote the letter for no company.
describe("Pax writing an offer letter", () => {
  it("writes it for the company in the chat", async () => {
    const { storage } = await import("../../server/storage");
    vi.mocked(storage.getProperty).mockResolvedValueOnce({ id: 3, county: "Travis", state: "TX", sizeAcres: "5" } as never);
    letter.mockResolvedValueOnce({ success: false } as never);
    const { executeTool } = await import("../../server/ai/tools");
    const answer = await executeTool("generate_offer_letter", { property_id: 3, offer_amount: 12000, buyer_name: "Ada" }, { id: 7 } as never);
    expect(letter, JSON.stringify(answer)).toHaveBeenCalledWith(expect.objectContaining({ organizationId: 7, offerAmount: 12000, buyerName: "Ada" }));
  }, 60_000);
});
