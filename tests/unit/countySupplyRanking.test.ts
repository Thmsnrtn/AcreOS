/**
 * County Supply Board — ranking order and basket math (pure logic).
 *
 * Board order is the scoring pass's own rule: tier ascending, then
 * score, then parcels at stake, then name. Basket quotes sum only
 * verified flat prices — a formula-priced or unpriced county is counted
 * as unpriced, never estimated.
 */
import { describe, it, expect, vi } from "vitest";

vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/services/decisionsInbox", () => ({
  decisionsInboxService: { createDirectDecisionCard: vi.fn() },
}));
import {
  compareCountySupply,
  quoteBasket,
  rankCounties,
} from "../../server/services/countySupply/countySupplyBoard";
import type { CountySupplyRecord } from "../../server/services/countySupply/countySupplyScores";

function rec(partial: Partial<CountySupplyRecord>): CountySupplyRecord {
  return {
    county: "Alpha",
    state: "CA",
    tier: 3,
    score: 50,
    classes: {
      internal: "unresolved",
      display: "unresolved",
      redistribution: "unresolved",
      resale: "unresolved",
      lookup: "unresolved",
    },
    priceUsd: null,
    priceKind: null,
    agreementRequired: false,
    vendor: "",
    dataForm: "unknown",
    determinationGrade: "DRAFT",
    friction: "unknown",
    parcels: null,
    scopeNote: "",
    sourcePack: "packs/CA/Alpha.md",
    ...partial,
  };
}

describe("compareCountySupply / rankCounties", () => {
  it("orders by tier first: a low-score Tier 1 beats a high-score Tier 2", () => {
    const t1 = rec({ county: "Beta", tier: 1, score: 61 });
    const t2 = rec({ county: "Alpha", tier: 2, score: 99 });
    expect(compareCountySupply(t1, t2)).toBeLessThan(0);
    const { rows } = rankCounties([t2, t1], {});
    expect(rows.map((r) => r.county)).toEqual(["Beta", "Alpha"]);
  });

  it("within a tier: score desc, then parcels desc, then name", () => {
    const rows = rankCounties(
      [
        rec({ county: "LowScore", tier: 2, score: 40, parcels: 900_000 }),
        rec({ county: "FewParcels", tier: 2, score: 80, parcels: 10 }),
        rec({ county: "ManyParcels", tier: 2, score: 80, parcels: 500 }),
        rec({ county: "Aardvark", tier: 2, score: 80, parcels: 500 }),
      ],
      {},
    ).rows;
    expect(rows.map((r) => r.county)).toEqual(["Aardvark", "ManyParcels", "FewParcels", "LowScore"]);
  });

  it("filters by state, tier, required class, and search; paginates after sorting", () => {
    const corpus = [
      rec({ county: "Sacramento", state: "CA", tier: 1, score: 97, classes: { internal: "permitted", display: "permitted", redistribution: "permitted", resale: "permitted", lookup: "permitted" } }),
      rec({ county: "Orange", state: "CA", tier: 2, score: 70 }),
      rec({ county: "Travis", state: "TX", tier: 1, score: 90 }),
    ];
    expect(rankCounties(corpus, { state: "CA" }).rows.map((r) => r.county)).toEqual(["Sacramento", "Orange"]);
    expect(rankCounties(corpus, { tier: 1 }).total).toBe(2);
    expect(rankCounties(corpus, { classCoverage: "lookup" }).rows.map((r) => r.county)).toEqual(["Sacramento"]);
    expect(rankCounties(corpus, { search: "sacra" }).total).toBe(1);
    const page = rankCounties(corpus, { limit: 1, offset: 1 });
    expect(page.total).toBe(3);
    expect(page.rows.map((r) => r.county)).toEqual(["Travis"]);
  });

  it("tier counts describe the whole corpus, not the filtered page", () => {
    const { tierCounts } = rankCounties([rec({ tier: 1 }), rec({ tier: 1 }), rec({ tier: 5 })], { tier: 1 });
    expect(tierCounts["1"]).toBe(2);
    expect(tierCounts["5"]).toBe(1);
  });
});

describe("quoteBasket", () => {
  const corpus = [
    rec({ county: "Flat", state: "CA", priceUsd: 100, priceKind: "one-time", parcels: 1000 }),
    rec({ county: "Yearly", state: "CA", priceUsd: 50, priceKind: "per-year", agreementRequired: true }),
    rec({ county: "Formula", state: "CA", priceUsd: 999, priceKind: "formula" }),
    rec({ county: "Free", state: "CA", priceUsd: 0, priceKind: "none", parcels: 5 }),
    rec({ county: "Silent", state: "CA" }),
  ];

  it("sums verified flat prices only; formula and unpriced are counted, never estimated", () => {
    const q = quoteBasket(corpus, ["CA:Flat", "CA:Yearly", "CA:Formula", "CA:Free", "CA:Silent"]);
    expect(q.totalUsd).toBe(150);
    expect(q.unpricedCount).toBe(2);
    expect(q.agreementsRequired).toBe(1);
    expect(q.parcelsKnown).toBe(1005);
    expect(q.parcelsUnknownCount).toBe(3);
    expect(q.missingKeys).toEqual([]);
  });

  it("reports keys that are not in the corpus instead of dropping them silently", () => {
    const q = quoteBasket(corpus, ["CA:Flat", "ZZ:Nowhere"]);
    expect(q.totalUsd).toBe(100);
    expect(q.missingKeys).toEqual(["ZZ:Nowhere"]);
  });
});
