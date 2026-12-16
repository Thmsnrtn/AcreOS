/**
 * #1417 D2 (founder ruling batch C, 2026-12-16): the lead score reads the
 * county_gis envelope.
 *
 * `enrichLead` asks the broker for `parcel_data`, and county_gis answers with an
 * envelope — `{ parcelData: <raw county attributes>, source, lastUpdated }`.
 * The parcel factors read their facts at the top level of that payload, so on
 * every real lead size, ownership duration and tax delinquency scored 0. They
 * now also read the attributes INSIDE the envelope, by the same names every
 * parcel lookup reads (`countyAttributeFacts`, services/countyParcelAttributes.ts).
 *
 * This file pins:
 *   1. BEHAVIOUR: the before/after characterisation in the PR body, case by
 *      case. A county fact that is present and readable scores; anything else
 *      stays "unknown" and scores 0.
 *   2. NEVER A NEGATIVE: nothing a county row says makes a factor claim
 *      "No tax delinquency detected". Only a status that reads delinquent is
 *      a reading; a negated one ("NOT DELINQUENT") is not.
 *   3. ONE READER: county attribute names live in one module, and both the
 *      parcel lookup and the lead score call it (adoption, not a parallel copy).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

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
vi.mock("../../server/services/data-source-broker", () => ({
  DataSourceBroker: class {
    async lookup() {
      return { success: false, data: null };
    }
  },
}));

import { LeadScoringService } from "../../server/services/leadScoring";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

type Factor = { score: number; value: unknown; explanation: string };
const svc = new LeadScoringService() as unknown as {
  calculateFactors(
    lead: Record<string, unknown>,
    profile: Record<string, unknown>,
    enrichment: Record<string, unknown>,
  ): Promise<Record<string, Factor>>;
};
const LEAD = { id: 1, firstName: "Jane", lastName: "Doe", state: "TX", responses: 0 };
const env = (attrs: Record<string, unknown>) => ({ parcelData: attrs, source: "Harris County GIS", lastUpdated: "2026-12-01T00:00:00Z" });
const score = (e: Record<string, unknown>) => svc.calculateFactors(LEAD, { id: 1 }, e);

const UNKNOWN = {
  ownershipDuration: "Ownership duration unknown",
  propertySize: "Property size unknown",
  taxDelinquency: "Tax delinquency unknown — no tax record was available",
} as const;

beforeAll(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-16T00:00:00Z"));
});
afterAll(() => vi.useRealTimers());

describe("county envelope — facts that score (after D2)", () => {
  it.each([
    ["ACRES 12.5", { ACRES: 12.5 }, 40, "Property is 12.50 acres"],
    ["ACRES 0.4", { ACRES: 0.4 }, 16, "Property is 0.40 acres"],
    ["ACRES 45", { ACRES: 45 }, 24, "Property is 45.00 acres"],
  ])("size: %s", async (_n, attrs, s, e) => {
    const f = await score({ parcelData: env(attrs) });
    expect(f.propertySize).toMatchObject({ score: s, explanation: e });
  });

  it("ownership: a dated SALEDATE string", async () => {
    const f = await score({ parcelData: env({ SALEDATE: "2019-03-01" }) });
    expect(f.ownershipDuration).toMatchObject({ score: 36, explanation: "Property owned for 8 years" });
  });

  it.each([["DELINQUENT"], ["Delinquent 2024"], ["Tax Lien"]])("tax: status %j reads delinquent", async (st) => {
    const f = await score({ parcelData: env({ TAX_STATUS: st }) });
    expect(f.taxDelinquency).toMatchObject({ score: 80, value: true, explanation: "Tax delinquent" });
  });

  // C16: a camelCase sale date among the county attrs. `pickAttr` matches
  // case-insensitively and LASTSALEDATE is a county candidate name, so it
  // reads as the sale date. Total 40 → 100.
  it("C16: camelCase lastSaleDate inside the envelope scores ownership (total 40 → 100)", async () => {
    const f = await score({ parcelData: env({ lastSaleDate: "2001-05-01" }) });
    expect(f.ownershipDuration).toMatchObject({ score: 60, explanation: "Property owned for 26 years" });
    expect(f.propertySize).toMatchObject({ score: 0, explanation: UNKNOWN.propertySize });
    expect(f.taxDelinquency).toMatchObject({ score: 0, explanation: UNKNOWN.taxDelinquency });
    expect(Object.values(f).reduce((s, x) => s + x.score, 0)).toBe(100);
  });

  // C20: a county ACRES next to a flood reading. Size moves 0 → 28; the flood
  // factor is read from floodData exactly as before. Total 20 → 48.
  it("C20: envelope ACRES 3 with flood zone AE (total 20 → 48)", async () => {
    const f = await score({ parcelData: env({ ACRES: 3 }), floodData: { floodZone: "AE" } });
    expect(f.propertySize).toMatchObject({ score: 28, explanation: "Property is 3.00 acres" });
    expect(Object.values(f).reduce((s, x) => s + x.score, 0)).toBe(48);
    const before = await score({ floodData: { floodZone: "AE" } });
    expect(Object.values(before).reduce((s, x) => s + x.score, 0)).toBe(20);
    expect(f.floodZone).toEqual(before.floodZone);
  });

  it("a full county row scores all three (total 40 → 212)", async () => {
    const f = await score({
      parcelData: env({ APN: "9", ACRES: 22, SALE_DATE: Date.UTC(2008, 0, 15), TAX_STATUS: "Delinquent 2024", OWNER: "X", SITUS: "1 Rd" }),
    });
    expect(f.ownershipDuration).toMatchObject({ score: 60, explanation: "Property owned for 19 years" });
    expect(f.propertySize).toMatchObject({ score: 32, explanation: "Property is 22.00 acres" });
    expect(f.taxDelinquency.score).toBe(80);
    expect(Object.values(f).reduce((s, x) => s + x.score, 0)).toBe(212);
  });
});

describe("county envelope — anything else stays unknown and scores 0", () => {
  it.each([
    ["empty row", {}],
    ["ACRES as a string", { ACRES: "7.5" }],
    ["ACREAGE but no ACRES (no field map on the broker path)", { ACREAGE: 9 }],
    ["Acres in another case (the ACRES read is exact, as in parcel lookups)", { Acres: 5 }],
    ["ACRES negative", { ACRES: -3 }],
    ["ACRES zero", { ACRES: 0 }],
    ["sale date before 1900", { DEED_DATE: "1850-01-01" }],
    ["sale date not a date", { SALE_DATE: "unknown" }],
    ["sale date two years ahead", { SALE_DATE: "2029-01-01" }],
    ["epoch-ms before Sept 2001 (coerceSaleDate's floor)", { SALE_DATE: Date.UTC(2001, 4, 1) }],
  ])("%s", async (_n, attrs) => {
    const f = await score({ parcelData: env(attrs) });
    expect(f.ownershipDuration).toMatchObject({ score: 0, explanation: UNKNOWN.ownershipDuration });
    expect(f.propertySize).toMatchObject({ score: 0, explanation: UNKNOWN.propertySize });
    expect(f.taxDelinquency).toMatchObject({ score: 0, explanation: UNKNOWN.taxDelinquency });
  });

  it.each([["CURRENT"], ["NOT DELINQUENT"], ["Non-Delinquent"], ["No delinquency"], ["Y"], ["N"]])(
    "tax status %j is not a reading — unknown, never 'No tax delinquency detected'",
    async (st) => {
      const field = st === "Y" || st === "N" ? "DELINQUENT" : "TAX_STATUS";
      const f = await score({ parcelData: env({ [field]: st }) });
      expect(f.taxDelinquency).toMatchObject({ score: 0, explanation: UNKNOWN.taxDelinquency });
    },
  );

  it("an object holding parcelData but no source string is not an envelope", async () => {
    const f = await score({ parcelData: { parcelData: { ACRES: 12 } } });
    expect(f.propertySize).toMatchObject({ score: 0, explanation: UNKNOWN.propertySize });
  });

  it("a top-level fact still wins and scores as before (non-envelope sources unchanged)", async () => {
    const f = await score({ parcelData: { acres: 7.25, lastSaleDate: "2001-05-01", taxDelinquent: true } });
    expect(Object.values(f).reduce((s, x) => s + x.score, 0)).toBe(220); // measured before D2: 220
  });

  it("no enrichment at all is unchanged (40)", async () => {
    const f = await score({});
    expect(Object.values(f).reduce((s, x) => s + x.score, 0)).toBe(40);
  });
});

describe("one reader of county attribute names", () => {
  const ROOT = join(__dirname, "../..");
  const read = (p: string) => stripComments(readFileSync(join(ROOT, p), "utf8"));

  it("the lead score and the parcel lookup both call countyAttributeFacts", () => {
    expect(read("server/services/leadScoring.ts")).toMatch(/\bcountyAttributeFacts\(/);
    expect(read("server/services/parcel.ts")).toMatch(/\.\.\.countyAttributeFacts\(attrs, mappings\)/);
  });

  it("no other server module carries its own copy of the county name lists", () => {
    // The sale-date candidate list is the fingerprint of a copy.
    const files: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (statSync(p).isDirectory()) walk(p);
        else if (n.endsWith(".ts") && !/\.(test|spec)\.ts$/.test(n)) files.push(p);
      }
    };
    walk(join(ROOT, "server"));
    expect(files.length).toBeGreaterThan(1500);
    const holders = files
      .filter((p) => /"LASTSALEDATE"/.test(stripComments(readFileSync(p, "utf8"))))
      .map((p) => p.slice(ROOT.length + 1));
    expect(holders).toEqual(["server/services/countyParcelAttributes.ts"]);
  });
});
