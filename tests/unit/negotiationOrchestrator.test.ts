/**
 * The negotiation helper: what it offers, what it says, and the bookkeeping.
 *
 * Rewritten 2026-12-23 (founder decision). The first three blocks here used to
 * test COPIES of three private methods, and pinned the behaviour the founder
 * ended: "uses 60% for distressed seller with urgency > 70", a "risks of
 * waiting" tactic, "appeal to emotions and legacy". They now drive the real
 * service: the offer is arithmetic on the land, and the seller can't move it.
 */

import { beforeEach, describe, it, expect, vi } from "vitest";

const h = vi.hoisted(() => ({ prompts: [] as string[], answer: "" }));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/utils/openaiClient", () => ({ requireOpenAIClient: () => ({}), getOpenAIClient: () => null }));
vi.mock("../../server/services/aiSpendGuard", () => ({
  meteredChatCompletion: async (_client: unknown, body: { messages: Array<{ content: string }> }) => {
    h.prompts.push(body.messages.map((m) => m.content).join("\n"));
    return { choices: [{ message: { content: h.answer } }] };
  },
}));

import { negotiationOrchestrator } from "../../server/services/negotiationOrchestrator";

type Profile = Parameters<typeof negotiationOrchestrator.recommendOffer>[1];
const seller = (over: Partial<Profile> = {}): Profile => ({
  communicationStyle: "analytical", questions: [], mayBeInAHardSpot: false, ...over,
});

beforeEach(() => { h.prompts = []; h.answer = ""; });

describe("the offer", () => {
  it("leaves the target profit after every cost, and says how", () => {
    const r = negotiationOrchestrator.recommendOffer({ landValue: 100_000 }, seller());
    if (!r.ok) throw new Error(r.reason);
    // 100,000 − 8,000 resale − 1,000 holding − 25,000 profit = 66,000; ÷ 1.02.
    expect(r.offer.amount).toBe(64_705);
    expect(r.offer.howItWasWorkedOut).toContain("$25,000 profit (25% of the value, a starting figure until you set your own in Settings)");
    const { amount, closingCosts, resaleCosts, holdingCosts, workNeeded } = r.offer;
    expect(100_000 - amount - closingCosts - resaleCosts - holdingCosts - workNeeded).toBeGreaterThanOrEqual(24_999);
  });

  it("follows the land's condition and the customer's own rules", () => {
    const at = (over: object) => {
      const r = negotiationOrchestrator.recommendOffer({ landValue: 100_000, ...over }, seller());
      if (!r.ok) throw new Error(r.reason);
      return r.offer;
    };
    expect(at({ workNeeded: 10_200 }).amount).toBe(at({}).amount - 10_000);
    expect(at({ rules: { targetProfitPct: 15 } }).amount).toBeGreaterThan(at({}).amount);
    expect(at({ rules: { targetProfitPct: 15 } }).targetProfitSource).toBe("org_rule");
    expect(at({ askingPrice: 40_000 })).toMatchObject({ amount: 40_000, heldAtAskingPrice: true });
  });

  it("gives a reason instead of a number when it can't work one out", () => {
    expect(negotiationOrchestrator.recommendOffer({ landValue: 0 }, seller())).toEqual({ ok: false, reason: "Add what the land is worth to work out an offer." });
    expect(negotiationOrchestrator.recommendOffer({ landValue: 5_000, workNeeded: 5_000 }, seller())).toEqual({ ok: false, reason: "At this value, the costs and your target profit leave nothing to offer." });
  });

  it("is the same for a seller in a hard spot, who gets patience added", () => {
    const [calm, struggling] = [false, true].map((mayBeInAHardSpot) => {
      const r = negotiationOrchestrator.recommendOffer({ landValue: 80_000 }, seller({ mayBeInAHardSpot }));
      if (!r.ok) throw new Error(r.reason);
      return r;
    });
    expect(struggling.offer).toEqual(calm.offer);
    expect(calm.advice).toBeNull();
    expect(struggling.advice).toContain("give them time to get advice");
  });
});

describe("the talking points", () => {
  it.each(["analytical", "amiable", "driver", "expressive"] as const)("are honest ones for a seller who is %s", (communicationStyle) => {
    const r = negotiationOrchestrator.recommendOffer({ landValue: 80_000 }, seller({ communicationStyle }));
    if (!r.ok) throw new Error(r.reason);
    const said = r.talkingPoints.join("\n");
    expect(said).toContain("no commission");
    expect(said).toContain("how you worked the offer out");
    expect(said).toContain("no rush");
    expect(said).not.toMatch(/risks? of waiting|emotion|legacy|vision|market time/i);
  });
});

describe("the script", () => {
  it("is written around the customer's own offer, and the model isn't told what trouble the seller is in", async () => {
    h.answer = "Hello, I'd like to buy your land.";
    const script = await negotiationOrchestrator.generateNegotiationScript("7", 41_500, seller({ mayBeInAHardSpot: true, questions: ["my late husband's medical bills"] }));
    expect(script).toBe("Hello, I'd like to buy your land.");
    expect(h.prompts[0]).toContain("The buyer's offer: $41,500");
    expect(h.prompts[0]).toContain("Be especially patient.");
    expect(h.prompts[0]).toContain("get advice from a lawyer or someone they trust");
    expect(h.prompts[0]).not.toContain("medical bills");
  });

  it("fails when the model returns nothing", async () => {
    await expect(negotiationOrchestrator.generateNegotiationScript("7", 41_500, seller())).rejects.toThrow("no negotiation script");
  });
});

describe("reading a seller's messages", () => {
  it("keeps style, questions and the hard-spot flag, and drops anything else the model adds", async () => {
    h.answer = JSON.stringify({ communicationStyle: "driver", questions: ["When can you close?", 7], mayBeInAHardSpot: true, motivation: "distressed", priceFlexibility: 90 });
    expect(await negotiationOrchestrator.analyzeSellerPsychology("7", ["When can you close?"])).toEqual({
      communicationStyle: "driver", questions: ["When can you close?"], mayBeInAHardSpot: true,
    });
    expect(h.prompts[0]).toContain("Do not rate how badly they need to sell or how low they might go.");
  });

  it("answers neutrally when the model's reply can't be read", async () => {
    h.answer = "not json";
    expect(await negotiationOrchestrator.analyzeSellerPsychology("7", ["hi"])).toEqual(seller());
  });
});

// ── Auto-negotiation thresholds and performance (unchanged) ───────────────────

function autoNegotiateDecision(
  counterOffer: number,
  currentOffer: number,
  maxPrice: number,
  autoApproveUnder: number
): { action: "accept" | "counter" | "walkaway"; newOffer?: number } {
  if (counterOffer <= autoApproveUnder) {
    return { action: "accept" };
  }
  if (counterOffer > maxPrice) {
    return { action: "walkaway" };
  }
  const gap = counterOffer - currentOffer;
  const newOffer = currentOffer + Math.round(gap * 0.4);
  return { action: "counter", newOffer };
}

function computeStrategyPerformance(
  outcomes: { outcome: string; discountPercentage: number | null; daysToClose: number }[]
): { successRate: number; avgDiscount: number; avgDaysToClose: number; timesUsed: number } {
  const successful = outcomes.filter(o => o.outcome === "accepted");
  return {
    timesUsed: outcomes.length,
    successRate: outcomes.length > 0 ? (successful.length / outcomes.length) * 100 : 0,
    avgDiscount:
      successful.length > 0
        ? successful.reduce((s, o) => s + (o.discountPercentage ?? 0), 0) / successful.length
        : 0,
    avgDaysToClose:
      successful.length > 0
        ? successful.reduce((s, o) => s + o.daysToClose, 0) / successful.length
        : 0,
  };
}

describe("Auto-Negotiation Decisions", () => {
  it("accepts when seller counter is at or below auto-approve threshold", () => {
    const result = autoNegotiateDecision(190_000, 175_000, 220_000, 195_000);
    expect(result.action).toBe("accept");
  });

  it("walks away when seller counter exceeds max price", () => {
    const result = autoNegotiateDecision(250_000, 175_000, 220_000, 195_000);
    expect(result.action).toBe("walkaway");
  });

  it("counters by bridging 40% of gap", () => {
    // current=175k, counter=230k, gap=55k, 40%=22k → new=197k
    const result = autoNegotiateDecision(230_000, 175_000, 240_000, 195_000);
    expect(result.action).toBe("counter");
    expect(result.newOffer).toBe(175_000 + Math.round(55_000 * 0.4));
  });

  it("counter never exceeds max price in normal operation", () => {
    const result = autoNegotiateDecision(215_000, 195_000, 220_000, 190_000);
    if (result.action === "counter" && result.newOffer !== undefined) {
      expect(result.newOffer).toBeLessThanOrEqual(220_000);
    }
  });
});

describe("Strategy Performance Metrics", () => {
  it("computes 100% success rate when all outcomes accepted", () => {
    const outcomes = [
      { outcome: "accepted", discountPercentage: 10, daysToClose: 20 },
      { outcome: "accepted", discountPercentage: 15, daysToClose: 25 },
    ];
    const perf = computeStrategyPerformance(outcomes);
    expect(perf.successRate).toBe(100);
    expect(perf.timesUsed).toBe(2);
  });

  it("computes 0% success rate when all outcomes rejected", () => {
    const outcomes = [
      { outcome: "rejected", discountPercentage: null, daysToClose: 0 },
      { outcome: "expired", discountPercentage: null, daysToClose: 0 },
    ];
    const perf = computeStrategyPerformance(outcomes);
    expect(perf.successRate).toBe(0);
    expect(perf.avgDiscount).toBe(0);
    expect(perf.avgDaysToClose).toBe(0);
  });

  it("computes correct avg discount across accepted outcomes", () => {
    const outcomes = [
      { outcome: "accepted", discountPercentage: 10, daysToClose: 20 },
      { outcome: "accepted", discountPercentage: 20, daysToClose: 30 },
      { outcome: "rejected", discountPercentage: null, daysToClose: 0 },
    ];
    const perf = computeStrategyPerformance(outcomes);
    expect(perf.avgDiscount).toBeCloseTo(15);
    expect(perf.successRate).toBeCloseTo(66.67, 1);
  });

  it("returns zero metrics for empty outcomes array", () => {
    const perf = computeStrategyPerformance([]);
    expect(perf.timesUsed).toBe(0);
    expect(perf.successRate).toBe(0);
  });

  it("correctly averages daysToClose for accepted outcomes only", () => {
    const outcomes = [
      { outcome: "accepted", discountPercentage: 12, daysToClose: 10 },
      { outcome: "accepted", discountPercentage: 8, daysToClose: 30 },
    ];
    const perf = computeStrategyPerformance(outcomes);
    expect(perf.avgDaysToClose).toBe(20);
  });
});
