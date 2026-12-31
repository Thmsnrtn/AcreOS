/**
 * What extractBidEstimate keeps from the model's JSON, pinned field by field.
 *
 * The reply is untrusted. Every field is read, coerced and clamped here:
 * total rounded, unknown or negative categories left out and named, the
 * model's warnings stringified and capped at ten, a cut estimate warned on,
 * confidence clamped to 0..1 (0.5 when absent), notes kept only when a
 * string and cut at 1000 characters. The `parsed` variable used to be `: any`;
 * it is now a shape of unknown fields, and this file checks that nothing the
 * function returns moved.
 *
 * Rewritten 2026-12-31 (hunt 6, finding 7): amounts were left out silently, a
 * missing total read as $0, and only a gap above 10% was warned on. The form
 * now says any gap itself (bidTotalIsTheContractors.test.tsx).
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
  it("rounds the total, leaves out and names unknown and negative categories, clamps confidence and keeps string notes", async () => {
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
      warnings: [
        "7",
        "Contractor name missing",
        "Not included in the categories below: hot tub ($500.00), demolition (−$0.10). Add it to one if it belongs there.",
      ],
    });
  });

  it("returns the stated total beside a breakdown that falls short of it, defaults confidence, drops non-string notes", async () => {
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
      warnings: [],
    });
  });

  it("caps warnings at ten and notes at 1000 characters; a missing total is null, not $0", async () => {
    h.reply = JSON.stringify({
      warnings: Array.from({ length: 14 }, (_, i) => `w${i}`),
      notes: "n".repeat(1500),
      confidence: -2,
    });
    const out = await extractBidEstimate("estimate text");
    expect(out.totalCents).toBeNull();
    expect(out.categoryBreakdown).toEqual({});
    expect(out.warnings).toEqual(Array.from({ length: 10 }, (_, i) => `w${i}`));
    expect(out.notes).toHaveLength(1000);
    expect(out.confidence).toBe(0);
  });

  it("a $0 total means none was found", async () => {
    h.reply = JSON.stringify({ totalCents: 0, categoryBreakdown: { roof: 5 } });
    expect((await extractBidEstimate("estimate text")).totalCents).toBeNull();
  });

  it("says when the estimate was too long to read whole, and only then", async () => {
    h.reply = JSON.stringify({ totalCents: 100, categoryBreakdown: { roof: 100 }, warnings: Array.from({ length: 12 }, () => "w") });
    const cut = await extractBidEstimate("x".repeat(15_300));
    expect(cut.warnings.at(-1)).toBe(
      "Long estimate: only the first 12,000 of 15,300 characters were read. Check the total and the amounts against the rest.",
    );
    expect((await extractBidEstimate("x".repeat(12_000))).warnings.join()).not.toMatch(/Long estimate/);
  });
});
