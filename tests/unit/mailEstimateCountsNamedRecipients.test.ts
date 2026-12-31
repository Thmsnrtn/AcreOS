/**
 * Rewritten 2026-12-31: the quote compared the org's whole credit balance to a
 * list price, whatever account the mail would go out on. It now asks the mail
 * lane, so the lane is stubbed here instead of the old estimator. What is
 * pinned is unchanged: only named recipients are ever quoted.
 *
 * DEFECT-0171 — the direct-mail estimate quotes only recipients the caller names.
 *
 * POST /api/direct-mail/estimate accepted a `campaignId` and quoted the
 * campaign as `storage.getLeads(org).length`: every live lead in the org, read
 * from the capped list, with the campaign's target criteria ignored ("simplified"
 * in the code). Past the cap it under-quoted; below it, it quoted leads the
 * campaign does not target. No client sent `campaignId` — the campaigns panel
 * quotes its selected recipients by count — so the branch was removed rather
 * than given an honest criteria resolver nothing would call.
 *
 * Mounts the real router with the mail service stubbed; asserts on responses
 * and on the lead reader never being touched.
 */
import { describe, it, expect, vi, beforeAll } from "vitest";
import express from "express";
import request from "supertest";

const h = vi.hoisted(() => ({
  getLeads: vi.fn(async () => []),
  getCampaign: vi.fn(async () => ({ id: 7, targetCriteria: { leadStatus: ["new"] } })),
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/services/mail/mailLane", () => ({
  resolveMailLane: async () => ({ lane: "house", creditsPerPiece: 100 }),
  purchasedCreditsAvailable: async () => 500,
  postcardSpec: (size: string) => ({ kind: "postcard", size }),
  letterSpec: () => ({ kind: "letter", pages: 1 }),
}));
vi.mock("../../server/storage", async (importOriginal) => {
  const real: any = await importOriginal();
  return {
    ...real,
    storage: new Proxy(real.storage, {
      get(target, prop) {
        if (prop === "getLeads") return h.getLeads;
        if (prop === "getCampaign") return h.getCampaign;
        return Reflect.get(target, prop);
      },
    }),
  };
});

let app: express.Express;

beforeAll(async () => {
  const { registerCampaignRoutes } = await import("../../server/routes-campaigns");
  app = express();
  app.use(express.json());
  app.use((req: any, _res, next) => {
    req.organization = { id: 41, name: "Estimate", settings: { mailMode: "live" }, creditBalance: "999999" };
    req.organizationId = 41;
    req.user = { id: "estimate-user" };
    next();
  });
  registerCampaignRoutes(app);
}, 60_000);

describe("POST /api/direct-mail/estimate", () => {
  it("quotes a named recipient count", async () => {
    const res = await request(app).post("/api/direct-mail/estimate").send({ pieceType: "postcard_4x6", recipientCount: 3 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ recipientCount: 3, totalCost: 300, purchasedCredits: 500, hasEnoughCredits: true });
  });

  it("quotes named recipient ids by their number", async () => {
    const res = await request(app).post("/api/direct-mail/estimate").send({ pieceType: "postcard_4x6", recipientIds: [1, 2, 3, 4, 5, 6] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ recipientCount: 6, totalCost: 600, hasEnoughCredits: false, creditsNeeded: 100 });
  });

  it("refuses to quote a campaign by id, and never reads the lead book for one", async () => {
    h.getLeads.mockClear();
    h.getCampaign.mockClear();
    const res = await request(app).post("/api/direct-mail/estimate").send({ pieceType: "postcard_4x6", campaignId: 7 });
    expect(res.status).toBe(400);
    expect(h.getLeads).not.toHaveBeenCalled();
    expect(h.getCampaign).not.toHaveBeenCalled();
  });
});
