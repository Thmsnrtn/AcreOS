/**
 * The land score against what we say about it: which parts are measured, the
 * range a score can take, what counts as a strength, the portfolio view, and
 * the monthly re-scoring. Real scorer and database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { LAND_SCORE_DIMENSIONS, LAND_SCORE_RANGE_TODAY } from "../../shared/land-score/parts";
import { LANDING_COPY } from "../../client/src/pages/landing/copy";

useRealDb("landScoreSaysWhatItMeasures.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `ls-${Math.random().toString(36).slice(2, 10)}`;
let org = 0;
const others: number[] = [];
type Landcredit = typeof import("../../server/services/landCredit")["landCredit"];
let landCredit: Landcredit;
let lcsCreditScale: typeof import("../../server/services/landCredit")["lcsCreditScale"];

async function q<T = Record<string, unknown>>(text: string, ...vals: unknown[]): Promise<T[]> {
  const { pool } = await import("../../server/db");
  return (await pool.query(text, vals)).rows as T[];
}

async function property(over: Record<string, unknown> = {}): Promise<number> {
  const row: Record<string, unknown> = { organization_id: org, apn: `${tag}-${Math.random()}`, county: "Ware", state: "GA", size_acres: "0", status: "owned", ...over };
  const keys = Object.keys(row);
  return (await q<{ id: number }>(`INSERT INTO properties (${keys.join(", ")}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(", ")}) RETURNING id`, ...Object.values(row)))[0].id;
}
const saved = (propertyId: number, overall: number, grade: string, daysAgo: number, risk = 90) =>
  q("INSERT INTO land_credit_scores (property_id, liquidity_score, risk_score, development_potential_score, marketability_score, overall_score, grade, model_version, valid_until, created_at) VALUES ($1, 50, $5, 50, 50, $2, $3, 'v1', now(), now() - ($4 || ' days')::interval)", propertyId, overall, grade, String(daysAgo), risk);
const scoresOf = (propertyId: number) =>
  q<{ overall_score: number; created_at: Date }>("SELECT overall_score, created_at FROM land_credit_scores WHERE property_id = $1 ORDER BY id", propertyId);

const everything = JSON.stringify({ hazards: { floodZone: "AE", wetlandsPresent: true }, environment: { soilSuitability: "limited" } });

describe.runIf(realDbAvailable)("the land score and what we say about it", () => {
  beforeAll(async () => {
    ({ landCredit, lcsCreditScale } = await import("../../server/services/landCredit"));
    [{ id: org }] = await q<{ id: number }>("INSERT INTO organizations (name, slug, owner_id) VALUES ($1, $1, $1) RETURNING id", tag);
  });
  afterAll(async () => {
    const { deleteOrgRows } = await import("../helpers/deleteOrgRows");
    const { db } = await import("../../server/db");
    await q("DELETE FROM land_credit_scores WHERE property_id IN (SELECT id FROM properties WHERE organization_id = ANY($1))", [org, ...others]);
    await deleteOrgRows(db, [org, ...others]);
  });

  it("measures exactly the parts we name, and assumes the rest", async () => {
    const id = await property({ zoning: "residential", road_access: "paved", purchase_price: "10000", size_acres: "2", enrichment_data: everything });
    const { factorProvenance } = await landCredit.calculateCreditScore(String(org), String(id));
    for (const d of LAND_SCORE_DIMENSIONS) {
      const parts = Object.values(factorProvenance[d.key]);
      expect(parts.filter((p) => p.status === "measured"), `${d.name}: measured`).toHaveLength(d.measured.length);
      expect(parts.filter((p) => p.status === "assumed"), `${d.name}: assumed`).toHaveLength(d.assumed.length);
    }
    const measured = Object.values(factorProvenance).flatMap((d) => Object.entries(d).filter(([, p]) => p.status === "measured").map(([part]) => part));
    expect(measured.sort()).toEqual(["floodRisk", "liquidity", "roadAccess", "soilQuality", "wetlands", "zoning"]);
  });

  it("gives scores inside the range the public page states, and reaches both ends", async () => {
    // The scorers are pure, so this asks them directly for every mix of inputs.
    const inner = landCredit as unknown as Record<string, (p: unknown) => Promise<{ score: number }>>;
    let low = Infinity;
    let high = -Infinity;
    for (const state of ["GA", "TX", "CA", "CO"])
      for (const zoning of [null, "commercial", "residential", "industrial", "agricultural", "conservation"])
        for (const roadAccess of [null, "paved", "gravel", "dirt", "none"])
          for (const [purchasePrice, sizeAcres] of [[null, null], ["1000", "2"], ["100000", "10"], ["300000", "30"], ["1000000", "160"]])
            for (const floodZone of [null, "X", "X500", "AE", "VE"])
              for (const wetlandsPresent of [null, true, false])
                for (const soilSuitability of [null, "prime", "suitable", "limited"]) {
                  const p = { state, zoning, roadAccess, purchasePrice, sizeAcres, enrichmentData: { hazards: { floodZone, wetlandsPresent }, environment: { soilSuitability } } };
                  let total = 0;
                  for (const d of LAND_SCORE_DIMENSIONS) total += (await inner[`score${d.name}`](p)).score * d.weight;
                  const score = lcsCreditScale(Math.round(total / 100));
                  low = Math.min(low, score);
                  high = Math.max(high, score);
                }
    expect({ low, high }).toEqual(LAND_SCORE_RANGE_TODAY);
    expect(LANDING_COPY.landCreditScore.scaleNote).toContain(`between ${low} and ${high}`);
  });

  it("names a strength, a concern or advice only from a measured part", async () => {
    const bare = await landCredit.calculateCreditScore(String(org), String(await property()));
    expect([bare.strengths, bare.weaknesses, bare.recommendations]).toEqual([[], [], []]);

    const known = await landCredit.calculateCreditScore(String(org), String(await property({ zoning: "residential", road_access: "none", enrichment_data: everything })));
    expect(known.strengths).toEqual(["Legal: Zoning (90/100)"]);
    expect(known.weaknesses).toEqual(["Physical: Road Access (20/100)", "Environmental: Wetlands (40/100)", "Environmental: Flood Risk (40/100)"]);
    expect(known.recommendations).toEqual(["Invest in road improvements or establish legal access", "Investigate flood mitigation strategies or elevation certificates"]);
  });

  // Audit of a83236d7f: a real code such as "R-1" scored a flat 50 and was
  // called measured, a concern, and a reason to seek a zoning change.
  it.each([["R-1", "asphalt"], ["AG", "unknown"], ["Unknown", "Private easement"]])("zoning %s and road %s, which no rule reads, are assumed and bring no advice", async (zoning, road_access) => {
    const s = await landCredit.calculateCreditScore(String(org), String(await property({ zoning, road_access })));
    const blank = await landCredit.calculateCreditScore(String(org), String(await property()));
    expect([s.factorProvenance.legal.zoning, s.factorProvenance.physical.roadAccess]).toEqual([
      { status: "assumed", basis: expect.stringContaining(`"${zoning}"`) },
      { status: "assumed", basis: expect.stringContaining(`"${road_access}"`) },
    ]);
    expect([s.strengths, s.weaknesses, s.recommendations]).toEqual([[], [], []]);
    expect(s.overallScore).toBe(blank.overallScore);
  });

  it("advises subdividing only a parcel large enough for its size to be the reason", async () => {
    const advice = async (size_acres: string, purchase_price: string) =>
      (await landCredit.calculateCreditScore(String(org), String(await property({ size_acres, purchase_price })))).recommendations;
    const subdivide = ["Consider subdivision to create smaller, more liquid parcels"];
    expect(await advice("0.2", "20000")).toEqual([]);
    expect(await advice("3", "90000")).toEqual([]);
    expect(await advice("160", "300000")).toEqual(subdivide);
    expect(await advice("60", "3600000")).toEqual(subdivide);
  });

  it("the portfolio counts each property once, at its latest score, with the risk its own page shows", async () => {
    await q("DELETE FROM land_credit_scores WHERE property_id IN (SELECT id FROM properties WHERE organization_id = $1)", org);
    const a = await property();
    const b = await property();
    const gone = await property({ status: "deleted" });
    await saved(a, 30, "F", 90);
    await saved(a, 60, "B", 1);
    await saved(b, 70, "B+", 2);
    await saved(gone, 10, "F", 1);
    const [{ id: other }] = await q<{ id: number }>("INSERT INTO organizations (name, slug, owner_id) VALUES ($1, $1, $1) RETURNING id", `${tag}-other`);
    others.push(other);
    await saved(await property({ organization_id: other }), 20, "F", 1);
    expect(await landCredit.getPortfolioScoreDistribution(String(org))).toEqual({
      avgScore: 65,
      gradeDistribution: expect.arrayContaining([{ grade: "B", count: 1 }, { grade: "B+", count: 1 }]),
      // 630 is fair and 685 is good, though both have a high (good) environmental score.
      riskDistribution: expect.arrayContaining([{ risk: "fair", count: 1 }, { risk: "good", count: 1 }]),
    });
  });

  it("once a month, scores again what has a score, once, on the same scale", async () => {
    const old = await property({ zoning: "residential" });
    const fresh = await property();
    const never = await property();
    const sold = await property({ status: "sold" });
    const gone = await property({ status: "deleted" });
    for (const id of [old, sold, gone]) await saved(id, 90, "A", 45);
    await saved(old, 88, "A", 31);
    await saved(fresh, 90, "A", 45);
    await saved(fresh, 90, "A", 5);

    const { runLandCreditScoreRecalculation } = await import("../../server/jobs/landCreditScoreRecalculation");
    await runLandCreditScoreRecalculation();
    await runLandCreditScoreRecalculation();

    const after = await scoresOf(old);
    expect(after).toHaveLength(3);
    expect(after[2].overall_score).toBeGreaterThan(50);
    expect(after[2].overall_score).toBeLessThan(75);
    expect(await Promise.all([fresh, never, sold, gone].map(async (id) => (await scoresOf(id)).length))).toEqual([2, 0, 1, 1]);
    const { logger } = await import("../../server/utils/logger");
    const said = vi.mocked(logger.warn).mock.calls.map(([m]) => String(m)).filter((m) => m.includes(`Property ${old} `));
    // 88 of 100 is 784 on the scale the message uses.
    expect(said).toEqual([expect.stringMatching(new RegExp(`^\\[LandCreditRecalc\\] Property ${old} score dropped \\d+ points \\(784 → 6\\d\\d\\)$`))]);
  });
});
