/**
 * Lead scoring reads typed facts, and says "unknown" for a fact it never read.
 *
 * server/services/leadScoring.ts held its enrichment as `any`
 * (`parcelData?: any`, `taxData?: any`, …) and every factor read fields off it
 * by name. The `parcel_data` lookup `enrichLead` calls answers from
 * `county_gis`, whose payload is an ENVELOPE —
 * `{ parcelData: <raw county attributes>, source, lastUpdated }` — so none of
 * the names the factors read (`lastSaleDate`, `taxDelinquent`,
 * `propertyState`, `mailingDifferent`, `acres`, …) exists where they look,
 * and nothing sets `taxData` at all. Every parcel factor scored 0 on every
 * real lead. What `any` also hid: three factors explained that 0 as a
 * finding — "No tax delinquency detected", "Owner appears local", "Owner in
 * same state as property" — when no record had been read.
 *
 * 2026-12-16 (founder ruling batch C, #1417 D2): the envelope is now unwrapped
 * and its county attributes read by the canonical county reader, so size,
 * last sale and a delinquent tax status DO reach a score. The tests below that
 * pinned "the envelope reaches no score" are rewritten to that truth; what
 * they still pin is that every fact a county row does not give stays
 * "unknown" (see leadScoringCountyEnvelope.test.ts for the full
 * characterisation).
 *
 * This file pins:
 *   1. SOURCE: no `any` in the service; every factor that takes enrichment
 *      reads it only through `factsOf`, and every fact a factor reads is
 *      declared AND picked there (so the population a factor can see is one
 *      list, checked here per member).
 *   2. BEHAVIOUR (production shape): on the county_gis envelope, a fact the
 *      county row gives scores; every other parcel factor scores 0 and says
 *      "unknown", never "not found".
 *   3. BEHAVIOUR (scores unchanged): known facts still score and explain as
 *      before; a known negative still reads as a finding.
 *   4. TYPES: a fact of the wrong type is absent rather than coerced.
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { stripComments } from "../helpers/stripComments";

vi.mock("../../server/db", () => {
  const chain: any = new Proxy(function () {}, {
    get(_t, k) {
      if (k === "then") return (resolve: (v: unknown[]) => void) => resolve([]);
      return () => chain;
    },
    apply() {
      return chain;
    },
  });
  return { db: chain };
});
vi.mock("../../server/services/data-source-broker", () => {
  class DataSourceBroker {
    async lookup() {
      return { success: false, data: null };
    }
  }
  return { DataSourceBroker };
});

import { LeadScoringService } from "../../server/services/leadScoring";

const SRC_PATH = "server/services/leadScoring.ts";
const RAW = readFileSync(SRC_PATH, "utf8");
const CODE = stripComments(RAW);

/** Every `private async calcX(` declaration, with the text up to the next one. */
function calcBodies(code: string): Array<{ name: string; params: string; body: string }> {
  const out: Array<{ name: string; params: string; body: string }> = [];
  const re = /private async (calc\w+)\(([^)]*)\)\s*:\s*Promise<ScoreFactorResult>\s*\{/g;
  const marks: Array<{ name: string; params: string; start: number; bodyStart: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) marks.push({ name: m[1], params: m[2], start: m.index, bodyStart: m.index + m[0].length });
  marks.forEach((mk, i) => {
    const end = i + 1 < marks.length ? marks[i + 1].start : code.length;
    out.push({ name: mk.name, params: mk.params, body: code.slice(mk.bodyStart, end) });
  });
  return out;
}

function interfaceFields(code: string, name: string): string[] {
  const m = new RegExp(`interface ${name} \\{([\\s\\S]*?)\\n\\}`).exec(code);
  if (!m) return [];
  return [...m[1].matchAll(/^\s*(\w+)\?:/gm)].map((x) => x[1]);
}

function pickedKeys(code: string, group: "parcel" | "flood" | "tax" | "market"): string[] {
  const fn = /function factsOf\([\s\S]*?\n\}/.exec(code)?.[0] ?? "";
  const m = new RegExp(`\\b${group}: \\{([\\s\\S]*?)\\n    \\}`).exec(fn);
  if (!m) return [];
  return [...m[1].matchAll(/^\s*(\w+):/gm)].map((x) => x[1]);
}

const INTERFACE_OF = { parcel: "ParcelFacts", flood: "FloodFacts", tax: "TaxFacts", market: "MarketFacts" } as const;

describe("leadScoring source — typed facts, one picker", () => {
  const calcs = calcBodies(CODE);
  const enrichmentCalcs = calcs.filter((c) => /\benrichmentData: EnrichmentData\b/.test(c.params));

  it("finds the factor population (vacuity)", () => {
    // 6 live factors that take enrichment + 14 "pro signal" factors.
    expect(calcs.length).toBeGreaterThanOrEqual(26);
    expect(enrichmentCalcs.length).toBe(20);
  });

  it("has no `any` annotation or cast", () => {
    expect(CODE).not.toMatch(/:\s*any\b/);
    expect(CODE).not.toMatch(/\bas any\b/);
    expect(CODE).not.toMatch(/<any>/);
  });

  it("every factor that takes enrichment reads it only through factsOf", () => {
    const offenders: string[] = [];
    for (const c of enrichmentCalcs) {
      const firstStatement = c.body.trimStart().split("\n")[0].trim();
      if (firstStatement !== "const enrichment = factsOf(enrichmentData);") offenders.push(`${c.name}: first statement`);
      // After the picker, the raw payload must not be touched again.
      const rest = c.body.slice(c.body.indexOf("factsOf(enrichmentData)") + "factsOf(enrichmentData)".length);
      if (/\benrichmentData\b/.test(rest)) offenders.push(`${c.name}: reads enrichmentData directly`);
    }
    // No factor without the parameter reaches enrichment some other way.
    for (const c of calcs.filter((x) => !enrichmentCalcs.includes(x))) {
      if (/\benrichment(Data)?\b/.test(c.body)) offenders.push(`${c.name}: reads enrichment without the parameter`);
    }
    expect(offenders).toEqual([]);
  });

  it("every fact a factor reads is declared and picked (per group, non-vacuous)", () => {
    const missing: string[] = [];
    const seen: Record<string, number> = { parcel: 0, flood: 0, tax: 0, market: 0 };
    for (const group of ["parcel", "flood", "tax", "market"] as const) {
      const declared = interfaceFields(CODE, INTERFACE_OF[group]);
      const picked = pickedKeys(CODE, group);
      expect(declared.length, `${INTERFACE_OF[group]} parsed`).toBeGreaterThan(0);
      expect(picked.length, `factsOf ${group} parsed`).toBeGreaterThan(0);
      for (const c of enrichmentCalcs) {
        for (const r of c.body.matchAll(new RegExp(`enrichment\\.${group}(?:\\.|\\?\\.)(\\w+)`, "g"))) {
          seen[group]++;
          if (!declared.includes(r[1])) missing.push(`${c.name}: ${group}.${r[1]} not declared`);
          if (!picked.includes(r[1])) missing.push(`${c.name}: ${group}.${r[1]} not picked in factsOf`);
        }
        if (new RegExp(`enrichment\\.${group}\\[`).test(c.body)) missing.push(`${c.name}: bracket read on ${group}`);
      }
      // Every declared fact is picked: an unpicked declaration is always absent.
      for (const d of declared) if (!picked.includes(d)) missing.push(`${group}.${d} declared but not picked`);
    }
    expect(missing).toEqual([]);
    for (const g of Object.keys(seen)) expect(seen[g], `reads of ${g}`).toBeGreaterThan(0);
  });
});

const svc = new LeadScoringService() as unknown as {
  calculateFactors(
    lead: Record<string, unknown>,
    profile: Record<string, unknown>,
    enrichment: Record<string, unknown>,
  ): Promise<Record<string, { score: number; value: unknown; explanation: string }>>;
};

const lead = (over: Record<string, unknown> = {}) => ({ id: 1, firstName: "Jane", lastName: "Doe", state: "TX", responses: 0, ...over });
const PROFILE = { id: 1 };

/** What `parcel_data` → county_gis actually returns, verbatim. */
const COUNTY_GIS_ENVELOPE = {
  parcelData: { APN: "123", ACRES: 12.5, OWNER: "X", SITUS_ST: "TX", acres: 12.5, propertyState: "NM", taxDelinquent: true },
  source: "county_gis",
  lastUpdated: "2026-12-01",
};

describe("leadScoring behaviour — production envelope", () => {
  it("the county row's ACRES scores size; every fact it does not give stays unknown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T00:00:00Z"));
    try {
      const f = await svc.calculateFactors(lead(), PROFILE, {
        parcelData: COUNTY_GIS_ENVELOPE,
        floodData: { status: "mapped", zone: "Zone AE", riskLevel: "high" },
      });
      // ACRES 12.5 is a county reading (D2): 5–20 acres is the full multiplier.
      expect(f.propertySize).toMatchObject({ score: 40, value: 12.5, explanation: "Property is 12.50 acres" });
      // No sale date, no tax status, no owner residence on this row.
      for (const k of ["ownershipDuration", "taxDelinquency", "absenteeOwner", "outOfState"]) {
        expect(f[k].score, k).toBe(0);
      }
      expect(f.ownershipDuration.explanation).toBe("Ownership duration unknown");
      expect(f.taxDelinquency.explanation).toBe("Tax delinquency unknown — no tax record was available");
      expect(f.absenteeOwner.explanation).toBe("Absentee status unknown — no parcel owner record was available");
      expect(f.outOfState.explanation).toBe("Owner or property state unknown — states not compared");
      // The flood reading is read as before.
      expect(f.floodZone.score).toBe(-20);
      const total = Object.values(f).reduce((s, x) => s + x.score, 0);
      expect(total).toBe(60); // 20 before D2, + propertySize 40
    } finally {
      vi.useRealTimers();
    }
  });

  it("inside the envelope only county attribute names are read, never the factors' own names", async () => {
    const f = await svc.calculateFactors(lead(), PROFILE, { parcelData: COUNTY_GIS_ENVELOPE });
    // ACRES is a county name and is read …
    expect(f.propertySize.value).toBe(12.5);
    // … but `taxDelinquent: true` and `propertyState: "NM"` sitting inside the
    // raw attributes are not county field names, so they reach no score.
    expect(f.taxDelinquency.value).toBe(false);
    expect(f.outOfState.value).toBe(false);
  });

  it("no enrichment at all reads as unknown, never as a negative finding", async () => {
    const f = await svc.calculateFactors(lead(), PROFILE, {});
    const text = Object.values(f).map((x) => x.explanation).join(" | ");
    expect(text).not.toMatch(/No tax delinquency detected|Owner appears local|same state as property/);
  });

  it("an owner state with no property state is not compared", async () => {
    const f = await svc.calculateFactors(lead({ state: null }), PROFILE, { parcelData: { propertyState: "NM" } });
    expect(f.outOfState.explanation).toBe("Owner or property state unknown — states not compared");
    expect(f.absenteeOwner.explanation).toBe("Absentee status unknown — no parcel owner record was available");
  });
});

describe("leadScoring behaviour — known facts score and explain as before", () => {
  it("known positives", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T00:00:00Z"));
    try {
      const f = await svc.calculateFactors(lead(), PROFILE, {
        parcelData: { lastSaleDate: "2001-05-01", taxDelinquent: true, propertyState: "NM", mailingDifferent: true, acres: 7.25 },
        taxData: { delinquent: true, delinquentAmount: 1200 },
      });
      expect(f.ownershipDuration.score).toBe(60);
      expect(f.taxDelinquency).toMatchObject({ score: 80, explanation: "Tax delinquent ($1200)" });
      expect(f.absenteeOwner).toMatchObject({ score: 60, explanation: "Absentee owner detected" });
      expect(f.propertySize).toMatchObject({ score: 40, explanation: "Property is 7.25 acres" });
      expect(f.outOfState).toMatchObject({ score: 60, explanation: "Owner in TX, property in NM" });
      expect(Object.values(f).reduce((s, x) => s + x.score, 0)).toBe(340); // measured before: 340
    } finally {
      vi.useRealTimers();
    }
  });

  it("known negatives still read as findings", async () => {
    const f = await svc.calculateFactors(lead(), PROFILE, {
      parcelData: { taxDelinquent: false, propertyState: "tx", mailingDifferent: false, sizeAcres: 45 },
    });
    expect(f.taxDelinquency).toMatchObject({ score: 0, explanation: "No tax delinquency detected" });
    expect(f.absenteeOwner).toMatchObject({ score: 0, explanation: "Owner appears local" });
    expect(f.outOfState).toMatchObject({ score: 0, explanation: "Owner in same state as property" });
    expect(f.propertySize.score).toBe(24);
  });

  it("a mailing-address answer alone is enough to call the owner local", async () => {
    const f = await svc.calculateFactors(lead({ state: null }), PROFILE, { parcelData: { mailingDifferent: false } });
    expect(f.absenteeOwner.explanation).toBe("Owner appears local");
  });
});

describe("leadScoring behaviour — a fact of the wrong type is absent", () => {
  it("does not coerce strings, numbers or truthy values into facts", async () => {
    const f = await svc.calculateFactors(lead(), PROFILE, {
      parcelData: { acres: "12", taxDelinquent: "yes", mailingDifferent: 1, propertyState: 42 },
      taxData: { delinquent: "true" },
    });
    expect(f.propertySize).toMatchObject({ score: 0, explanation: "Property size unknown" });
    expect(f.taxDelinquency).toMatchObject({ score: 0, explanation: "Tax delinquency unknown — no tax record was available" });
    expect(f.absenteeOwner.score).toBe(0);
    expect(f.outOfState.score).toBe(0);
  });
});
