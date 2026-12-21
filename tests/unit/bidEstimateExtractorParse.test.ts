/**
 * What extractBidEstimate keeps from the model's JSON, pinned field by field.
 *
 * The reply is untrusted. Every field is read, coerced and clamped here:
 * total rounded, unknown or negative categories dropped, warnings stringified
 * and capped at ten, a >10% gap between total and breakdown warned on,
 * confidence clamped to 0..1 (0.5 when absent), notes kept only when a
 * string and cut at 1000 characters. The `parsed` variable used to be `: any`;
 * it is now a shape of unknown fields, and this file checks that nothing the
 * function returns moved.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ reply: "" }));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/aiRouter", () => ({
  routeSimpleTask: async () => ({ content: h.reply }),
}));

import { extractBidEstimate } from "../../server/services/bidEstimateExtractor";

beforeEach(() => {
  h.reply = "";
});

describe("extractBidEstimate keeps only what it can read", () => {
  it("rounds the total, drops unknown and negative categories, clamps confidence and keeps string notes", async () => {
    h.reply = "```json\n" + JSON.stringify({
      totalCents: 1_000_000.4,
      categoryBreakdown: { roof: 600_000.6, framing: 400_000, hot_tub: 50_000, demolition: -10 },
      confidence: 3,
      notes: "Two-phase job",
      warnings: [7, "Contractor name missing"],
    }) + "\n```";
    expect(await extractBidEstimate("estimate text")).toEqual({
      totalCents: 1_000_000,
      categoryBreakdown: { roof: 600_001, framing: 400_000 },
      notes: "Two-phase job",
      confidence: 1,
      warnings: ["7", "Contractor name missing"],
    });
  });

  it("warns when the breakdown and the total are more than 10% apart, defaults confidence, drops non-string notes", async () => {
    h.reply = JSON.stringify({
      totalCents: 1_000_000,
      categoryBreakdown: { roof: 500_000 },
      notes: 42,
      warnings: "not an array",
    });
    expect(await extractBidEstimate("estimate text")).toEqual({
      totalCents: 1_000_000,
      categoryBreakdown: { roof: 500_000 },
      notes: undefined,
      confidence: 0.5,
      warnings: ["Server check: line-item sum $5000 vs stated total $10000 (>10% gap)"],
    });
  });

  it("caps warnings at ten and notes at 1000 characters; a missing total reads as zero", async () => {
    h.reply = JSON.stringify({
      warnings: Array.from({ length: 14 }, (_, i) => `w${i}`),
      notes: "n".repeat(1500),
      confidence: -2,
    });
    const out = await extractBidEstimate("estimate text");
    expect(out.totalCents).toBe(0);
    expect(out.categoryBreakdown).toEqual({});
    expect(out.warnings).toEqual(Array.from({ length: 10 }, (_, i) => `w${i}`));
    expect(out.notes).toHaveLength(1000);
    expect(out.confidence).toBe(0);
  });
});
