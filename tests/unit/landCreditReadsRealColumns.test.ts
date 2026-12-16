/**
 * The Land Credit Score reads only what a property row actually records.
 *
 * The six dimension scorers in server/services/landCredit.ts took
 * `property: any`. Behind that annotation they read fifteen fields that are
 * not columns of the properties table — `acres`, `estimatedValue`,
 * `monthlyIncome`, `annualPropertyTax`, `topography`, `waterRights`,
 * `waterFrontage`, `wellDepth`, four `*Available` flags, `mineralRights`,
 * `hoaFees`, `daysOnMarket` — so on every real row those branches never
 * fired. One of them did harm: acreage came from `acres`, so it was 0, price
 * per acre was 0, the first liquidity rule always matched, and every
 * property scored liquidity 85, labelled "measured" whenever it had a
 * purchase price — a 160-acre parcel exactly like a 2-acre one.
 *
 * This file pins three things:
 *   1. SOURCE: every field a scorer reads off `property` is a real column,
 *      and no scorer can take `any` or cast `property` to reach one that is
 *      not (that is how the reads went unseen; the type checker now refuses
 *      them, and this keeps the checker in the loop).
 *   2. LIQUIDITY: acreage comes from `sizeAcres`; the factor is measured only
 *      when the row records both acreage and a purchase price.
 *   3. BEHAVIOUR: fields that are not columns cannot move the score.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { getTableColumns } from "drizzle-orm";
import { properties } from "../../shared/schema";
import { stripComments } from "../helpers/stripComments";

const state = {
  property: null as Record<string, unknown> | null,
};

vi.mock("../../server/db", () => ({
  db: {
    query: {
      properties: {
        findFirst: async () => state.property,
        findMany: async () => (state.property ? [state.property] : []),
      },
      landCreditScores: { findMany: async () => [] },
    },
    insert: () => ({ values: () => Promise.resolve() }),
  },
}));

vi.mock("../../server/services/lcsCalibrator", () => ({
  getCurrentWeights: async () => ({ weights: {}, source: "defaults" }),
}));

import { landCredit } from "../../server/services/landCredit";

beforeEach(() => {
  state.property = null;
});

// ── 1. SOURCE ────────────────────────────────────────────────────────────────

const SOURCE_PATH = "server/services/landCredit.ts";
const SCORERS = [
  "scoreLocation",
  "scorePhysical",
  "scoreLegal",
  "scoreFinancial",
  "scoreEnvironmental",
  "scoreMarket",
] as const;

const code = stripComments(readFileSync(SOURCE_PATH, "utf8"));

/** The body of one scorer: from its declaration to the next class member. */
function scorerBody(name: string): string {
  const start = code.indexOf(`private async ${name}(`);
  if (start < 0) return "";
  const next = code.indexOf("\n  private ", start + 1);
  return code.slice(start, next < 0 ? undefined : next);
}

/**
 * Every field read off `property` in a span of code: `property.x`,
 * `property?.x`, and the bracket forms `property["x"]` / `property?.['x']`.
 */
function propertyReads(span: string): string[] {
  const dotted = [...span.matchAll(/\bproperty\??\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]);
  const bracketed = [...span.matchAll(/\bproperty\??\.?\[\s*(["'`])([^"'`]+)\1\s*\]/g)].map((m) => m[2]);
  return [...dotted, ...bracketed];
}

describe("landCredit scorers read only real property columns", () => {
  const COLUMNS = new Set(Object.keys(getTableColumns(properties)));

  it("the column set is the real table (vacuity)", () => {
    // If the schema import ever resolved to something else, every read would
    // be "unknown" or every read would pass; pin a few known columns.
    for (const c of ["sizeAcres", "purchasePrice", "state", "zoning", "roadAccess", "enrichmentData"]) {
      expect(COLUMNS.has(c), c).toBe(true);
    }
    for (const c of ["acres", "estimatedValue", "monthlyIncome", "mineralRights", "daysOnMarket"]) {
      expect(COLUMNS.has(c), c).toBe(false);
    }
  });

  for (const name of SCORERS) {
    it(`${name}: found, typed as Property, never cast, reads only columns`, () => {
      const body = scorerBody(name);
      // Per-member vacuity: a scorer the slicer stops finding must not read
      // as a clean one.
      expect(body.length, `${name} not found`).toBeGreaterThan(100);
      expect(body).toContain("return { score, factors, provenance }");

      expect(body).toMatch(new RegExp(`${name}\\(\\s*property: Property\\s*\\)`));
      expect(body).not.toMatch(/\bproperty\s+as\b/);
      expect(body).not.toMatch(/<any>\s*property\b/);

      const unknown = propertyReads(body).filter((f) => !COLUMNS.has(f));
      expect(unknown, `${name} reads fields that are not columns`).toEqual([]);
    });
  }

  it("the scorers together read the columns they are known to use (vacuity)", () => {
    const reads = new Set(SCORERS.flatMap((n) => propertyReads(scorerBody(n))));
    for (const c of ["state", "roadAccess", "zoning", "purchasePrice", "sizeAcres"]) {
      expect(reads.has(c), c).toBe(true);
    }
  });

  it("enrichmentOf takes the row's enrichmentData, not any", () => {
    expect(code).toMatch(/function enrichmentOf\(property: Pick<Property, 'enrichmentData'>\)/);
  });

  it("no `: any` annotation remains in the file", () => {
    expect(code.match(/:\s*any\b/g) ?? []).toEqual([]);
  });
});

// ── 2. LIQUIDITY ─────────────────────────────────────────────────────────────

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 1,
    organizationId: 42,
    apn: "123-45-678",
    state: "NM", // no state heuristics
    county: "Sierra",
    sizeAcres: "40",
    ...overrides,
  };
}

async function score(overrides: Record<string, unknown> = {}) {
  state.property = row(overrides);
  return landCredit.calculateCreditScore("42", "1");
}

describe("liquidity measures acreage from sizeAcres against the purchase price", () => {
  it("a 160-acre parcel is the large-parcel band (35), measured — not 85", async () => {
    const r = await score({ sizeAcres: "160", purchasePrice: "480000" });
    expect(r.factors.financial.factors.liquidity).toBe(35);
    expect(r.factorProvenance.financial.liquidity.status).toBe("measured");
  });

  it("a 2.5-acre parcel at $7,200/acre is the small-cheap band (85), measured", async () => {
    const r = await score({ sizeAcres: "2.5", purchasePrice: "18000.00" });
    expect(r.factors.financial.factors.liquidity).toBe(85);
    expect(r.factorProvenance.financial.liquidity.status).toBe("measured");
  });

  it("a 15-acre parcel at $10,000/acre is the mid band (70)", async () => {
    const r = await score({ sizeAcres: "15", purchasePrice: "150000" });
    expect(r.factors.financial.factors.liquidity).toBe(70);
  });

  it("a 25-acre parcel at $4,000/acre is the 60 band", async () => {
    const r = await score({ sizeAcres: "25", purchasePrice: "100000" });
    expect(r.factors.financial.factors.liquidity).toBe(60);
  });

  it("price per acre uses the purchase price, not marketValue", async () => {
    // marketValue would put this at $200,000/acre (35); the purchase price
    // puts it at $7,200/acre (85).
    const r = await score({ sizeAcres: "2.5", purchasePrice: "18000", marketValue: "500000" });
    expect(r.factors.financial.factors.liquidity).toBe(85);
  });

  it("acreage without a purchase price keeps the default (50), assumed", async () => {
    const r = await score({ sizeAcres: "40" });
    expect(r.factors.financial.factors.liquidity).toBe(50);
    expect(r.factorProvenance.financial.liquidity.status).toBe("assumed");
  });

  it("a purchase price without acreage keeps the default (50), assumed", async () => {
    const r = await score({ sizeAcres: "0", purchasePrice: "18000" });
    expect(r.factors.financial.factors.liquidity).toBe(50);
    expect(r.factorProvenance.financial.liquidity.status).toBe("assumed");
  });

  it("an unparseable acreage is no acreage", async () => {
    const r = await score({ sizeAcres: "n/a", purchasePrice: "18000" });
    expect(r.factors.financial.factors.liquidity).toBe(50);
    expect(r.factorProvenance.financial.liquidity.status).toBe("assumed");
  });

  it("tax burden stays assumed: there is no tax column to measure it from", async () => {
    const r = await score({ sizeAcres: "10", purchasePrice: "50000" });
    expect(r.factors.financial.factors.taxBurden).toBe(95);
    expect(r.factorProvenance.financial.taxBurden.status).toBe("assumed");
  });
});

// ── 3. BEHAVIOUR ─────────────────────────────────────────────────────────────

describe("fields that are not columns cannot move the score", () => {
  const NOT_COLUMNS = {
    acres: 3,
    estimatedValue: 9_000_000,
    monthlyIncome: 50_000,
    annualPropertyTax: 1_000_000,
    topography: "flat",
    waterRights: true,
    waterFrontage: true,
    wellDepth: 50,
    electricAvailable: true,
    gasAvailable: true,
    sewerAvailable: true,
    internetAvailable: true,
    mineralRights: "owned",
    hoaFees: 500,
    daysOnMarket: 10,
  };

  it("the vocabulary really is off the table (vacuity)", () => {
    const cols = new Set(Object.keys(getTableColumns(properties)));
    for (const k of Object.keys(NOT_COLUMNS)) expect(cols.has(k), k).toBe(false);
  });

  it("a row carrying them scores exactly as the same row without them", async () => {
    const base = { sizeAcres: "160", purchasePrice: "480000", purchaseDate: new Date("2020-01-01") };
    const plain = await score(base);
    const decorated = await score({ ...base, ...NOT_COLUMNS });
    expect(decorated.overall).toBe(plain.overall);
    expect(decorated.factors).toEqual(plain.factors);
    expect(decorated.factorProvenance).toEqual(plain.factorProvenance);
  });

  it("and none of the factors they used to drive is labelled measured", async () => {
    const r = await score({ ...NOT_COLUMNS });
    const p = r.factorProvenance;
    for (const [dim, f] of [
      ["physical", "topography"],
      ["physical", "waterAccess"],
      ["physical", "utilities"],
      ["legal", "waterRights"],
      ["legal", "mineralRights"],
      ["legal", "restrictions"],
      ["financial", "cashFlow"],
      ["financial", "appreciation"],
      ["market", "daysOnMarket"],
    ] as const) {
      expect((p[dim] as Record<string, { status: string }>)[f].status, `${dim}.${f}`).toBe("assumed");
    }
  });
});
