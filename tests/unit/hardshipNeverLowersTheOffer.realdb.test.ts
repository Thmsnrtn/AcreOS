/**
 * The same parcel, two sellers: one at ease, one with every sign of trouble on
 * file. Every price that reads its facts from the database must be identical
 * (founder decision, 2026-12-23; the pure half is in the sibling file).
 *
 * Until then the seller-intent range, the acquisition suggestion (up to 8% off)
 * and the counter-offer suggestion (up to 10% off) all fell for the second one.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { rateLimit } from "express-rate-limit";
import { eq, inArray } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

const h = vi.hoisted(() => ({ tool: null as null | { name: string; args: object }, org: null as unknown }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: () => null, requireOpenAIClient: () => ({}) }));
vi.mock("../../server/services/comps", () => ({ getComparableProperties: async () => ({ success: false, comps: [] }), calculateMarketValue: async () => null }));
vi.mock("../../server/services/aiSpendGuard", () => ({
  // First the model calls the one tool under test, then it stops.
  meteredChatCompletion: async () => {
    const t = h.tool;
    h.tool = null;
    return {
      choices: [t
        ? { finish_reason: "tool_calls", message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: t.name, arguments: JSON.stringify(t.args) } }] } }
        : { finish_reason: "stop", message: { role: "assistant", content: "Done." } }],
    };
  },
}));

useRealDb("hardshipNeverLowersTheOffer");
const describeReal = realDbAvailable ? describe : describe.skip;
const tag = `fair_offer_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

describeReal("two sellers, one price (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let org = 0;
  const at: Record<"calm" | "struggling", { lead: number; property: number }> = { calm: { lead: 0, property: 0 }, struggling: { lead: 0, property: 0 } };

  const app = async () => {
    const { registerUnderwritingDefaultsRoutes } = await import("../../server/routes-underwriting-defaults");
    const a = express();
    a.use(rateLimit({ windowMs: 60_000, limit: 10_000 }));
    a.use(express.json());
    a.use(async (req, _res, next) => {
      const [row] = await db.select().from(s.organizations).where(eq(s.organizations.id, org));
      Object.assign(req, { organization: row, organizationId: org, user: { id: tag } });
      next();
    });
    registerUnderwritingDefaultsRoutes(a);
    return a;
  };

  beforeAll(async () => {
    s = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    [{ id: org }] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: tag }).returning();
    for (const who of ["calm", "struggling"] as const) {
      const [lead] = await db.insert(s.leads).values({
        organizationId: org, firstName: who, lastName: "Owner", type: "seller", status: "new",
        ...(who === "struggling" && { notes: "Going through foreclosure and a divorce, behind on taxes, need cash, inherited it" }),
      }).returning();
      const [property] = await db.insert(s.properties).values({
        organizationId: org, apn: `${tag}-${who}`, county: "Fairoffer", state: "AZ", sizeAcres: "10",
        marketValue: "50000", listPrice: "48000", sellerId: lead.id,
        // Seller Intent reads this flag; the column's type does not list it.
        ...(who === "struggling" && { dueDiligenceData: { taxDelinquent: true } as object }),
      }).returning();
      at[who] = { lead: lead.id, property: property.id };
    }
    await db.insert(s.sellerIntentPredictions).values([
      { organizationId: org, leadId: at.calm.lead, intentScore: 20, intentLevel: "low", confidence: "0.7" },
      { organizationId: org, leadId: at.struggling.lead, intentScore: 97, intentLevel: "very_high", confidence: "0.7",
        signals: { urgency: { score: 95, indicators: [] }, emotional: { score: 90, indicators: [], lifeEvent: "financial_distress" }, priceFlexibility: { score: 95, indicators: [] } } },
    ] as Array<typeof s.sellerIntentPredictions.$inferInsert>);
  }, 60_000);

  afterAll(async () => {
    if (!db || !org) return;
    await db.delete(s.priceRecommendations).where(eq(s.priceRecommendations.organizationId, org));
    await db.delete(s.sellerIntentPredictions).where(eq(s.sellerIntentPredictions.organizationId, org));
    await db.delete(s.agentEvents).where(eq(s.agentEvents.organizationId, org));
    await db.delete(s.properties).where(inArray(s.properties.id, [at.calm.property, at.struggling.property]));
    await db.delete(s.leads).where(eq(s.leads.organizationId, org));
    await db.delete(s.organizations).where(eq(s.organizations.id, org));
  }, 60_000);

  const both = async <T>(ask: (who: { lead: number; property: number }) => Promise<T>) => [await ask(at.calm), await ask(at.struggling)] as const;

  it("the lead page's offer", async () => {
    const { offerForLeadsLand } = await import("../../server/services/sellerPsychologyStrategy");
    const [calm, struggling] = await both((w) => offerForLeadsLand(org, w.lead, null));
    expect(calm.ok && calm.offer.amount).toBe(32_352); // 50,000 − 4,000 − 500 − 12,500 = 33,000 ÷ 1.02
    expect(struggling).toEqual(calm);
  });

  it("the seller-intent range, from a fresh reading of each seller", async () => {
    const { sellerIntentPredictorService } = await import("../../server/services/sellerIntentPredictor");
    const [calm, struggling] = await both((w) => sellerIntentPredictorService.predictIntent(org, w.lead, w.property));
    expect(struggling.intentScore).toBeGreaterThan(calm.intentScore);
    expect(calm.suggestedOfferRange).toMatchObject({ optimal: 32_352, basis: "land" });
    expect(struggling.suggestedOfferRange).toEqual(calm.suggestedOfferRange);
    expect(struggling.recommendedApproach).toBe("patient");
    expect(struggling.approachReasoning).toContain("Be patient");
  });

  it("the acquisition and counter-offer suggestions", async () => {
    const { priceOptimizerService } = await import("../../server/services/priceOptimizer");
    const price = (r: { recommendedPrice: string }) => Number(r.recommendedPrice);
    const [a, b] = await both((w) => priceOptimizerService.recommendAcquisitionPrice(org, w.property));
    expect(price(a)).toBeGreaterThan(0);
    expect(price(b)).toBe(price(a));
    const [c, d] = await both((w) => priceOptimizerService.recommendCounterOffer(org, w.property, 20_000, 60_000));
    expect(price(c)).toBeGreaterThan(20_000);
    expect(price(d)).toBe(price(c));
  });

  it("the helper's plan, priced from the record and the target the customer saved", async () => {
    const { negotiationOrchestrator } = await import("../../server/services/negotiationOrchestrator");
    const plan = (w: { property: number }) => {
      h.tool = { name: "build_negotiation_plan", args: { property_id: String(w.property), seller_motivation: "distressed", market_value: 1 } };
      return negotiationOrchestrator.runNegotiationAssistant(String(org), "0", "What should I offer?").then((r) => r.structuredPlan);
    };
    const [calm, struggling] = await both(plan);
    expect(calm?.recommendedOffer).toBe(32_352);
    expect(struggling).toEqual(calm);

    const web = await app();
    const before = await request(web).get("/api/me/underwriting-defaults");
    expect(before.body.targetProfit).toEqual({ pct: 25, source: "platform_default" });
    expect((await request(web).patch("/api/me/underwriting-defaults").send({})).status).toBe(422);
    expect((await request(web).patch("/api/me/underwriting-defaults").send({ targetProfitPct: 95 })).status).toBe(422);
    const terms = { apr: 11, termMonths: 60, downPaymentPct: 10, balloon: false };
    expect((await request(web).patch("/api/me/underwriting-defaults").send({ ownerFinance: terms })).status).toBe(200);
    expect((await request(web).patch("/api/me/underwriting-defaults").send({ targetProfitPct: 15 })).status).toBe(200);
    // Each save leaves the other setting alone.
    const after = await request(web).get("/api/me/underwriting-defaults");
    expect(after.body).toMatchObject({ targetProfit: { pct: 15, source: "org_rule" }, ownerFinance: terms });
    expect((await plan(at.calm))?.recommendedOffer).toBe(37_254); // 38,000 ÷ 1.02
  });

  it("saving a target profit keeps every other underwriting rule the customer saved", async () => {
    const read = async () => (await db.select().from(s.organizations).where(eq(s.organizations.id, org)))[0].underwritingDefaults;
    const before = await read();
    // Rules this screen doesn't send.
    const others = { ...before, flip: { maoRulePct: 65 }, landDeal: { ...before?.landDeal, closingAtBuyPct: 3, holdMonths: 9 } };
    await db.update(s.organizations).set({ underwritingDefaults: others }).where(eq(s.organizations.id, org));
    expect((await request(await app()).patch("/api/me/underwriting-defaults").send({ targetProfitPct: 30 })).status).toBe(200);
    expect(await read()).toEqual({ ...others, landDeal: { ...others.landDeal, targetProfitPct: 30 } });
  });

  it("no value on file is a refusal, not a plan with a blank price", async () => {
    const { negotiationOrchestrator } = await import("../../server/services/negotiationOrchestrator");
    h.tool = { name: "build_negotiation_plan", args: { property_id: "0" } };
    const r = await negotiationOrchestrator.runNegotiationAssistant(String(org), "0", "What should I offer?");
    expect(r.structuredPlan).toBeUndefined();
  });
});
