/**
 * The AI Offer's "Est. Market Value" says what it rests on. With no comparable
 * sales it was the value saved on the property, or the county's assessed value
 * plus 10%, under the same label. And with none of the three, the AI was asked
 * for three prices around a value of $0.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ searched: true, comps: [] as unknown[], estimate: 0, prompts: [] as string[] }));
vi.mock("../../server/services/comps", () => ({
  getComparableProperties: async () => ({ success: h.searched, comps: h.comps }),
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

vi.mock("../../server/middleware/roleScope", async (original) => ({ ...(await original<object>()), userHasScope: async () => true }));

import { generateOfferSuggestions } from "../../server/services/aiOfferService";
import { executeTool } from "../../server/ai/tools";
import { storage } from "../../server/storage";
import { judgeRefusal } from "../../shared/refusal/plainRefusal";
const LAND = { sizeAcres: 10, latitude: 34, longitude: -109, county: "Navajo", state: "AZ" } as Parameters<typeof generateOfferSuggestions>[0];

describe("the offer's estimated value says where it came from", () => {
  beforeEach(() => { h.searched = true; h.comps = []; h.estimate = 0; h.prompts = []; });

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
  it("a search that didn't finish is not \"no sales were found\"", async () => {
    h.searched = false;
    const r = await generateOfferSuggestions(LAND);
    expect(r.error).toBe("No offer was worked out. There is no price to work from: the search for comparable sales didn't finish, and this property has no market value or assessed value saved. Add one on the property, then try again.");
  });
  it("a property with no location says that, and what to add", async () => {
    const r = await generateOfferSuggestions({ ...LAND, latitude: undefined });
    expect(r.error).toBe("No offer was worked out. This property has no location on file, and comparable sales are looked for around it. Add its latitude and longitude on the property, then try again.");
  });
});

describe("Pax passes the reason on", () => {
  const org = { id: 1 } as Parameters<typeof executeTool>[2];
  const row = { id: 7, county: "Navajo", state: "AZ", sizeAcres: "10", latitude: "34", longitude: "-109" };
  const ask = async (property: object) => {
    vi.spyOn(storage, "getProperty").mockResolvedValue(property as Awaited<ReturnType<typeof storage.getProperty>>);
    return (await executeTool("generate_offer", { property_id: 7 }, org)) as { success: boolean; error?: string };
  };
  beforeEach(() => { h.searched = true; h.comps = []; h.estimate = 0; });

  it("no price to work from", async () => {
    const r = await ask(row);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/^No offer was worked out.*no comparable sales were found.*Add one on the property/);
    expect(judgeRefusal(r.error!)).toEqual({ plain: true, problems: [] });
  });
  it("no location", async () => {
    const r = await ask({ ...row, latitude: null });
    expect(r.error).toMatch(/no location on file.*Add its latitude and longitude/);
    expect(judgeRefusal(r.error!)).toEqual({ plain: true, problems: [] });
  });
});
