/**
 * Washington and Rhode Island moved their transfer-tax thresholds on January 1, 2027, and the table stopped at
 * December 31, 2026, so every 2027 closing in either state was told "no estimate". These pin the published figures
 * (dor.wa.gov, Real Estate Excise Tax; tax.ri.gov, ADV 2026-25), and that the day of the closing picks the year's own.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { describeTransferTax, estimateTransferTax, transferTaxRuleFor, type PropertyClass } from "../../shared/regulatory/transferTax";
import { estimateClosingCosts, getRecordingFees } from "../../server/services/countyRecordingFees";
import { estimateClosingCosts as estimateAllIn } from "../../server/services/closingCostEstimator";

const cents = (state: string, price: number, asOfIsoDate: string, propertyClass: PropertyClass = "single_family_residence") => {
  const est = estimateTransferTax(state, price, { asOfIsoDate, propertyClass });
  return est.kind === "estimate" ? est.amountCents : est.kind;
};

afterEach(() => { vi.useRealTimers(); });

describe("Washington", () => {
  it.each([
    // $551,000 at 1.1%.
    [551_000, 606_100],
    // + $49,000 at 1.28%.
    [600_000, 668_820],
    // $6,061 + $1,000,000 at 1.28% + $449,000 at 2.75%.
    [2_000_000, 3_120_850],
    // $6,061 + $12,800 + $1,500,000 at 2.75% + $949,000 at 3%.
    [4_000_000, 8_858_100],
  ])("a $%d sale closing in 2027 owes %d cents", (price, owed) => {
    expect([cents("WA", price, "2027-01-01"), cents("WA", price, "2030-12-31")]).toEqual([owed, owed]);
  });

  it("a sale that closed in 2026 is still worked out on 2026's thresholds", () => {
    // $525,000 at 1.1% + $75,000 at 1.28%.
    expect(cents("WA", 600_000, "2026-12-31")).toBe(673_500);
  });
});

describe("Rhode Island", () => {
  it.each([
    // At the threshold: 1,709 units of $500 (or fraction), once.
    [854_490, 640_875],
    // $10 above it: the same 1,709 units, and one unit on the part above.
    [854_500, 641_250],
    // 2,000 units on the whole price, and 292 on the $145,510 above.
    [1_000_000, 859_500],
  ])("a $%d home closing in 2027 owes %d cents", (price, owed) => {
    expect([cents("RI", price, "2027-01-01"), cents("RI", price, "2027-12-31", "other_residential")]).toEqual([owed, owed]);
  });

  it("land pays the one rate at any price", () => {
    expect(cents("RI", 1_000_000, "2027-06-01", "vacant_land")).toBe(750_000);
  });

  it("a home that closed in 2026 is still worked out on 2026's threshold, and one before October 2025 is refused", () => {
    // 2,000 units on the whole price, and 352 on the $176,000 above $824,000.
    expect(cents("RI", 1_000_000, "2026-12-31")).toBe(882_000);
    expect(cents("RI", 1_000_000, "2025-09-30")).toBe("refused");
  });

  it("the threshold moves every January, so 2028 is refused until its own is entered", () => {
    expect(cents("RI", 1_000_000, "2028-01-01")).toBe("refused");
  });
});

describe("the sentence beside the figure is the same year's", () => {
  it("names the threshold in force on the day asked about", () => {
    expect(describeTransferTax("RI", null, "2027-03-01")).toContain("$854,490");
    expect(describeTransferTax("RI", null, "2026-03-01")).toContain("$824,000");
    expect(transferTaxRuleFor("WA", "King", "2027-03-01")?.citation).toContain("January 1, 2027");
    expect(transferTaxRuleFor("WA", "King", "2026-03-01")?.citation).toBe("RCW 82.45.060");
  });

  it("with no day given, both read today", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2027-01-01T12:00:00Z"));
    expect(describeTransferTax("RI")).toContain("$854,490");
    expect(getRecordingFees("RI", "Kent").transferTaxRule).toContain("$854,490");
    vi.setSystemTime(new Date("2026-12-31T12:00:00Z"));
    expect(describeTransferTax("RI")).toContain("$824,000");
    expect(getRecordingFees("RI", "Kent").transferTaxRule).toContain("$824,000");
  });

  it("closing costs state the rule of the closing day, not of the day they are read", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
    const costs = estimateClosingCosts(1_000_000, "RI", "Kent", { propertyClass: "single_family_residence", asOfIsoDate: "2027-02-01" });
    expect([costs.transferTaxTotal, costs.transferTaxRefusal]).toEqual([8595, null]);
    expect(costs.breakdown.transferTaxRule).toContain("$854,490");
  });

  it("so does the all-in estimate", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T12:00:00Z"));
    const allIn = estimateAllIn("RI", "Kent", 1_000_000, undefined, new Date("2027-02-01T12:00:00Z"), "single_family_residence");
    expect(allIn.transferTax).toBe(8595);
    expect(allIn.breakdown.find((b) => b.item === "Transfer tax")?.source).toContain("$854,490");
  });
});
