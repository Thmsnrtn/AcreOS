/**
 * County Supply Board — scored-corpus integrity.
 *
 * Pins the generated data module to the 2026-12 scoring pass record
 * (hidden_files/county-supply-scoring-2026-12.md): 1,982 packs, the
 * five tier populations, and the Tier-2 priced basket total. If a
 * future scoring pass supersedes this one, these numbers change WITH
 * the record — never silently.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/services/decisionsInbox", () => ({
  decisionsInboxService: { createDirectDecisionCard: vi.fn() },
}));
import { COUNTY_SUPPLY_SCORES } from "../../server/services/countySupply/countySupplyScores";
import { countySupplyKey, quoteBasket } from "../../server/services/countySupply/countySupplyBoard";

describe("county supply scored corpus", () => {
  it("holds all 1,982 scored packs", () => {
    expect(COUNTY_SUPPLY_SCORES.length).toBe(1982);
  });

  it("tier populations match the scoring record (21 / 36 / 117 / 24 / 1784)", () => {
    const counts = new Map<number, number>();
    for (const r of COUNTY_SUPPLY_SCORES) counts.set(r.tier, (counts.get(r.tier) ?? 0) + 1);
    expect(counts.get(1)).toBe(21);
    expect(counts.get(2)).toBe(36);
    expect(counts.get(3)).toBe(117);
    expect(counts.get(4)).toBe(24);
    expect(counts.get(5)).toBe(1784);
  });

  it("county keys are unique", () => {
    const keys = new Set(COUNTY_SUPPLY_SCORES.map((r) => countySupplyKey(r.state, r.county)));
    expect(keys.size).toBe(COUNTY_SUPPLY_SCORES.length);
  });

  it("the Tier-2 priced basket totals $41,361.90 (the scoring record's basket)", () => {
    const tier2Keys = COUNTY_SUPPLY_SCORES.filter((r) => r.tier === 2).map((r) =>
      countySupplyKey(r.state, r.county),
    );
    const quote = quoteBasket(COUNTY_SUPPLY_SCORES, tier2Keys);
    expect(quote.totalUsd).toBe(41361.9);
    expect(quote.missingKeys).toEqual([]);
  });

  it("Tier 1 is all $0 with no agreement required", () => {
    for (const r of COUNTY_SUPPLY_SCORES.filter((r) => r.tier === 1)) {
      expect(r.priceUsd ?? 0).toBe(0);
      expect(r.agreementRequired).toBe(false);
    }
  });
});
