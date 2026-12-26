/**
 * Radar weight calibration counts an opportunity as PURSUED only when a
 * pursuit action is recorded, and calibrates one org at a time — on a real
 * database.
 *
 * Founder ruling 2026-12-20 (#1043 comment 7898294114): "An opportunity counts
 * as PURSUED only when a pursuit action is actually recorded; a route being set
 * is preparation, not pursuit, and must not carry the pursued status."
 *
 * Until 2026-12-21 `calibrateRadarWeights`:
 *  - counted the status strings pursued / under_contract / closed /
 *    due_diligence — a vocabulary nothing in the product writes (the schema's
 *    is new / reviewed / contacted / in_progress / acquired / passed /
 *    expired), and which the status route accepts as free text, so a label was
 *    the only "pursuit" it could ever see;
 *  - wrote its result into the module-level DEFAULT_WEIGHTS, so one org's
 *    outcomes re-weighted the radar for every org;
 *  - returned nothing, so `POST /api/calibration/radar` answered "Radar
 *    weights calibrated." when it had returned early or failed.
 *
 * Now pursued = a deal is recorded IN THE SAME ORG on the opportunity's
 * property. The org predicate on that deals read is a WHERE clause a mock
 * cannot evaluate, hence Postgres.
 */
import { describe, it, expect, vi, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("radarCalibrationCountsRecordedPursuit.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `rcal-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const orgs: number[] = [];

const DEFAULTS = {
  priceVsAssessed: 25,
  daysOnMarket: 15,
  sellerMotivation: 20,
  marketVelocity: 15,
  comparableSpreads: 15,
  environmentalRisk: -10,
  ownerSignals: 20,
};

const OLD_PURSUIT_LABELS = ["pursued", "under_contract", "closed", "due_diligence"];

function factors(priceScore: number) {
  const f = (score: number) => ({ score, weight: 1, contribution: score, details: { explanation: "fixture" } });
  return {
    priceVsAssessed: f(priceScore),
    daysOnMarket: f(50),
    sellerMotivation: f(50),
    marketVelocity: f(50),
    comparableSpreads: f(50),
    environmentalRisk: f(50),
    ownerSignals: f(50),
  };
}

describe.runIf(realDbAvailable)("radar calibration counts recorded pursuit, per org (real database)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  async function seedOrg(n: string) {
    const { db } = await import("../../server/db");
    const s = await import("@shared/schema");
    const org = (await db.insert(s.organizations).values({ name: `${tag}${n}`, slug: `${tag}${n}`, ownerId: `${tag}${n}` } as any).returning())[0].id;
    orgs.push(org);
    return org;
  }

  async function seedOpp(org: number, i: number, opts: { status: string; priceScore: number }) {
    const { db } = await import("../../server/db");
    const s = await import("@shared/schema");
    const prop = (await db.insert(s.properties).values({ organizationId: org, apn: `RCAL-${tag}-${org}-${i}`, county: "X", state: "TX", sizeAcres: "10", status: "prospect" } as any).returning())[0].id;
    await db.insert(s.opportunityScores).values({
      organizationId: org,
      propertyId: prop,
      opportunityType: "undervalued",
      score: opts.priceScore,
      scoreFactors: factors(opts.priceScore),
      status: opts.status,
      isStale: false,
    } as any);
    return prop;
  }

  async function recordDeal(org: number, propertyId: number) {
    const { db } = await import("../../server/db");
    const s = await import("@shared/schema");
    await db.insert(s.deals).values({ organizationId: org, propertyId, type: "acquisition", status: "negotiating" } as any);
  }

  const radar = async () => (await import("../../server/services/acquisitionRadar")).acquisitionRadar;

  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { inArray } = await import("drizzle-orm");
    const s = await import("@shared/schema");
    if (orgs.length === 0) return;
    await db.delete(s.deals).where(inArray(s.deals.organizationId, orgs)).catch(() => undefined);
    await db.delete(s.opportunityScores).where(inArray(s.opportunityScores.organizationId, orgs)).catch(() => undefined);
    await db.delete(s.properties).where(inArray(s.properties.organizationId, orgs)).catch(() => undefined);
    await db.delete(s.organizations).where(inArray(s.organizations.id, orgs)).catch(() => undefined);
  });

  it("a recorded deal is pursuit; a pursuit-sounding status label is not; the result stays with the org", async () => {
    const a = await seedOrg("a");
    const b = await seedOrg("b");

    // 5 opportunities with a recorded deal — status left "new" on purpose.
    for (let i = 0; i < 5; i++) {
      const prop = await seedOpp(a, i, { status: "new", priceScore: 90 });
      await recordDeal(a, prop);
    }
    // 8 carrying the old pursuit labels, no deal: preparation, not pursuit.
    for (let i = 5; i < 13; i++) {
      await seedOpp(a, i, { status: OLD_PURSUIT_LABELS[i % 4], priceScore: 10 });
    }
    // 7 untouched.
    for (let i = 13; i < 20; i++) {
      await seedOpp(a, i, { status: "new", priceScore: 10 });
    }

    const r = await radar();
    const result = await r.calibrateRadarWeights(a);
    expect(result).toMatchObject({ calibrated: true, totalOpportunities: 20, totalPursued: 5 });

    // Only priceVsAssessed separates pursued (90) from the rest (10), so the
    // empirical weight is 100 there and 0 elsewhere: EMA 0.9 * prior + 0.1 * emp.
    const expected = {
      priceVsAssessed: 32.5,
      daysOnMarket: 13.5,
      sellerMotivation: 18,
      marketVelocity: 13.5,
      comparableSpreads: 13.5,
      environmentalRisk: -9,
      ownerSignals: 18,
    };
    expect(result.calibrated && result.weights).toEqual(expected);
    expect(r.calibratedWeightsFor(a)).toEqual(expected);

    // Org B never calibrated: it still scores with the defaults.
    expect(r.calibratedWeightsFor(b)).toEqual(DEFAULTS);
  });

  it("a deal recorded in ANOTHER org on this org's property is not this org's pursuit", async () => {
    const c = await seedOrg("c");
    const other = await seedOrg("d");
    for (let i = 0; i < 20; i++) {
      const prop = await seedOpp(c, i, { status: OLD_PURSUIT_LABELS[i % 4], priceScore: i < 5 ? 90 : 10 });
      if (i < 5) await recordDeal(other, prop);
    }
    const r = await radar();
    const result = await r.calibrateRadarWeights(c);
    expect(result).toEqual({ calibrated: false, reason: "too_few_pursued", totalOpportunities: 20, totalPursued: 0 });
    expect(r.calibratedWeightsFor(c)).toEqual(DEFAULTS);
  });

  it("too few opportunities is reported, not dressed as a calibration", async () => {
    const e = await seedOrg("e");
    for (let i = 0; i < 3; i++) {
      const prop = await seedOpp(e, i, { status: "new", priceScore: 90 });
      await recordDeal(e, prop);
    }
    const { describeRadarCalibration } = await import("../../server/services/acquisitionRadar");
    const r = await radar();
    const answer = describeRadarCalibration(await r.calibrateRadarWeights(e));
    expect(answer).toMatchObject({ ok: true, calibrated: false, reason: "too_few_opportunities", totalOpportunities: 3, totalPursued: 3 });
    expect(answer.message).not.toBe("Radar weights calibrated.");
  });
});
