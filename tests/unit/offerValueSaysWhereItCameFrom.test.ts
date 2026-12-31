/**
 * The AI Offer's "Est. Market Value" says what it rests on. With no comparable
 * sales it was the value saved on the property, or the county's assessed value
 * plus 10%, under the same label. And with none of the three, the AI was asked
 * for three prices around a value of $0.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ comps: [] as unknown[], estimate: 0, prompts: [] as string[] }));
vi.mock("../../server/services/comps", () => ({
  getComparableProperties: async () => ({ success: true, comps: h.comps }),
  calculateMarketValue: () => (h.estimate ? { estimatedValue: h.estimate, averagePricePerAcre: 5000, medianPricePerAcre: 5000 } : null),
  calculateDesirabilityScore: () => ({ totalScore: 50, grade: "C", factors: [] }),
  calculateOfferPrices: (v: number) => ({
    conservative: { min: v * 0.4, max: v * 0.5 }, standard: { min: v * 0.5, max: v * 0.65 }, aggressive: { min: v * 0.65, max: v * 0.8 },
  }),
}));
vi.mock("../../server/services/aiRouter", async (original) => ({
  ...(await original<object>()),
  routeAITask: async (t: { messages: Array<{ content: string }> }) => {
    h.prompts.push(t.messages[0].content);
    return { model: "m", content: JSON.stringify({ suggestions: [{ strategyName: "Cash", offerAmount: 20000, confidence: 70, reasoning: "Half of the value", marketValuePercent: 50 }] }) };
  },
}));
vi.mock("../../server/services/agentTraceLogger", () => ({ logAgentTrace: async () => undefined }));

import { generateOfferSuggestions } from "../../server/services/aiOfferService";
const LAND = { sizeAcres: 10, latitude: 34, longitude: -109, county: "Navajo", state: "AZ" } as Parameters<typeof generateOfferSuggestions>[0];

describe("the offer's estimated value says where it came from", () => {
  beforeEach(() => { h.comps = []; h.estimate = 0; h.prompts = []; });

  it("comparable sales", async () => {
    h.estimate = 50000;
    expect(await generateOfferSuggestions({ ...LAND, marketValue: 1, assessedValue: 1 })).toMatchObject({ success: true, estimatedMarketValue: 50000, marketValueSource: "comparable_sales" });
    expect(h.prompts[0]).toContain("$50,000 (from comparable sales)");
  });
  it("the value saved on the property", async () => {
    expect(await generateOfferSuggestions({ ...LAND, marketValue: 42000, assessedValue: 1 })).toMatchObject({ estimatedMarketValue: 42000, marketValueSource: "saved_market_value" });
    expect(h.prompts[0]).toContain("not from sales");
  });
  it("the county's assessed value plus 10%", async () => {
    const r = await generateOfferSuggestions({ ...LAND, assessedValue: 40000 });
    expect(r.estimatedMarketValue).toBeCloseTo(44000);
    expect(r.marketValueSource).toBe("county_assessment");
    expect(h.prompts[0]).toContain("assessed value plus 10%");
  });
  it("with none of them, says what to add and asks the AI nothing", async () => {
    const r = await generateOfferSuggestions(LAND);
    expect(r).toMatchObject({ success: false, suggestions: [] });
    expect(r.error).toMatch(/no comparable sales were found.*Add one on the property/);
    expect(h.prompts).toEqual([]);
  });
});
