/**
 * Advice says what it rests on.
 *
 * Four texts told a customer to buy with no price behind them: the county
 * profile ("Strong buy county... checks all the boxes"), the SWOT skill
 * ("Strong buy" from a count of strengths), the land report
 * ("buy_aggressively") and the due-diligence dossier ("strong_buy"). None of
 * them reads this parcel's price against sales. Each now says what was
 * measured, and a missing input is named as unknown instead of scoring.
 *
 * Every test calls the real function; only the network, the database and the
 * data sources are replaced.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: () => H.ai }));

const H = vi.hoisted(() => ({
  ai: null as unknown,
  property: {} as Record<string, unknown>,
  swot: null as Record<string, unknown> | null,
  broker: (_kind: string): { success: boolean; data?: Record<string, unknown> } => ({ success: false }),
  dd: null as Record<string, unknown> | null,
  dossiers: [] as Record<string, unknown>[],
}));

vi.mock("../../server/db", () => {
  const rows = () => {
    const p = Promise.resolve(H.dossiers) as Promise<unknown[]> & { limit?: unknown; orderBy?: unknown };
    p.limit = async () => H.dossiers;
    p.orderBy = async () => H.dossiers;
    return p;
  };
  return { db: { select: () => ({ from: () => ({ where: rows }) }) } };
});
vi.mock("../../server/storage", () => ({
  storage: {
    getProperty: async () => H.property,
    createSwotReport: async (row: Record<string, unknown>) => {
      H.swot = row;
      return { id: 1, createdAt: null, ...row };
    },
  },
}));
vi.mock("../../server/services/data-source-broker", async (orig) => {
  class DataSourceBroker {
    async lookup(kind: string) {
      return H.broker(kind);
    }
  }
  return { ...(await orig<object>()), DataSourceBroker, dataSourceBroker: new DataSourceBroker() };
});
vi.mock("../../server/services/dueDiligenceEngine", async (orig) => ({
  ...(await orig<typeof import("../../server/services/dueDiligenceEngine")>()),
  runAutoDueDiligence: vi.fn(async () => {
    if (!H.dd) throw new Error("offline");
    return H.dd;
  }),
}));
vi.mock("../../server/services/data-cache/observation-log", () => ({ recordParcelObservations: vi.fn(async () => undefined) }));
vi.mock("../../server/services/usdaNassService", () => ({
  buildCountyAgSnapshot: vi.fn(async () => { throw new Error("offline"); }),
  getCachedLandTrend: vi.fn(async () => { throw new Error("offline"); }),
}));

const { buildCountyOpportunityProfile } = await import("../../server/services/censusDataService");
const { generateLandIntelligenceReport, screenCountiesForCampaign } = await import("../../server/services/parcelIntelligenceFusion");
const { skillRegistry } = await import("../../server/services/agent-skills");
const { dueDiligencePodService: pods } = await import("../../server/services/dueDiligencePods");

const BUY = /\b(strong|selective)[ _]buy\b|\bbuy_(aggressively|selectively)\b|checks all the boxes/i;

/** Answer the Census API with these figures; null means the request fails. */
function census(acs: Record<string, string> | null, permits: string | null) {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const u = String(url);
    const table = u.includes("bps") ? (permits === null ? null : { NAME: "Mohave County, Arizona", BLDGS: permits }) : acs;
    if (!table) return { ok: false, status: 503, json: async () => [], text: async () => "" };
    return { ok: true, status: 200, json: async () => [Object.keys(table), Object.values(table)], text: async () => "" };
  }));
}
const GOOD_ACS = {
  NAME: "Mohave County, Arizona",
  B01003_001E: "42000",
  B19013_001E: "55000",
  B01002_001E: "51",
  B25003_002E: "80",
  B25003_001E: "100",
  B17001_002E: "10",
  B17001_001E: "100",
  B23025_005E: "4",
  B23025_002E: "100",
};

beforeEach(() => {
  H.ai = null;
  H.broker = () => ({ success: false });
  H.dd = null;
  H.swot = null;
  H.dossiers = [];
});
afterEach(() => vi.unstubAllGlobals());

describe("the county profile", () => {
  it("lists the measured signals and never says buy, even when every one is good", async () => {
    census(GOOD_ACS, "400");
    const p = await buildCountyOpportunityProfile("AZ", "Mohave", 100);
    expect(p.opportunityScore).toBe(100);
    expect(p.investorThesis).toBe(
      "5 of 6 measured county signals are favourable: distance from a metro, county size, homeownership, household income, building permits. This describes the county, not the price of any parcel in it.",
    );
    expect(p.investorThesis).not.toMatch(BUY);
  });

  it("names what was not measured instead of counting it as fine", async () => {
    census({ ...GOOD_ACS, B19013_001E: "-666666666" }, null);
    const p = await buildCountyOpportunityProfile("AZ", "Mohave");
    expect(p.investorThesis).toBe(
      "2 of 3 measured county signals are favourable: county size, homeownership. Not measured: distance from a metro, household income, building permits. This describes the county, not the price of any parcel in it.",
    );
    // No prior-year population was read, so migration is unknown, not "weak".
    expect(p.migration).toBeNull();
  });

  it("has no score at all when nothing was measured", async () => {
    census(null, null);
    const p = await buildCountyOpportunityProfile("AZ", "Mohave");
    expect(p.opportunityScore).toBeNull();
    expect(p.investorThesis).toMatch(/^Nothing was measured for this county/);

    const [row] = await screenCountiesForCampaign([{ state: "AZ", county: "Mohave" }]);
    expect(row).toMatchObject({ score: null, rank: null, usdaLandValue: null });
    expect(row.recommendation).toMatch(/^Not scored/);
  });

  it("does not recommend a mailing on one measured signal", async () => {
    census(null, null);
    const [row] = await screenCountiesForCampaign([{ state: "AZ", county: "Mohave", metroMiles: 100 }]);
    expect(row.recommendation).toBe("Too little measured to say (1 of 6 county signals)");
  });
});

describe("the land report", () => {
  const input = {
    latitude: 35.1, longitude: -86.2, acres: 10, state: "TN", county: "Franklin",
    ownerState: "FL", yearsOwned: 25, taxDelinquent: true, taxDelinquentAmount: 4000,
  };
  const checks = (risk: string) => ({
    overallRisk: "low",
    checks: {
      floodZone: { risk, zone: null, zoneDescription: "" },
      wetlands: { hasWetlands: false, wetlandAcres: 0, wetlandPercent: 0, risk },
      environmental: { superfundSitesWithin1Mile: 0, nearestHazardDistanceMiles: null, risk },
      roadAccess: { hasDirectRoadAccess: null, roadType: null, risk },
      soil: { dominantSoilName: null, farmlandClassification: null, risk },
      elevation: { elevationFeet: null, slope: null, risk },
    },
  });

  it("asks for comparable sales instead of saying buy, however good the signals", async () => {
    census(null, null);
    H.dd = checks("low");
    const r = await generateLandIntelligenceReport(input);
    expect(r.landIntelligenceScore).toBeGreaterThanOrEqual(75); // used to be "buy_aggressively"
    expect(r.recommendation).toBe("conduct_due_diligence");
    expect(r.recommendationBasis).toBe(
      "The parcel checks that answered found no major problem. Favourable signals: tax delinquent, out of state owner, long tenure. The price was not checked: this report has no comparable sales.",
    );
    expect(r.nextSteps[0]).toMatch(/comparable sales/);
    expect(JSON.stringify(r)).not.toMatch(BUY);
    expect(r.countyIntel).toMatchObject({ usdaLandValue: null, landValueCagr5Year: null, populationGrowthSignal: "unknown" });
  });

  it.each([["did not run", null], ["ran and answered nothing", "unknown"]])("has no score when the parcel checks %s", async (_n, risk) => {
    census(null, null);
    H.dd = risk ? checks(risk) : null;
    const r = await generateLandIntelligenceReport(input);
    expect(r.landIntelligenceScore).toBeNull();
    expect(r.confidenceScore).toBeNull();
    expect(r.recommendation).toBe("conduct_due_diligence");
    expect(r.recommendationBasis).toMatch(/^No parcel check answered\. Unknown: flood zone, wetlands, EPA sites, road access\./);
  });
});

describe("the SWOT skill", () => {
  const run = async (params: Record<string, unknown> = {}) => {
    const skill = skillRegistry.getSkillById("generateSwotReport");
    if (!skill) throw new Error("generateSwotReport is not registered");
    await skill.execute({ propertyId: 5, ...params }, { organizationId: 7 } as Parameters<typeof skill.execute>[1]);
    return H.swot as { recommendation: string; strengths: string[]; weaknesses: string[] };
  };

  it("names the strengths and says the price was not compared", async () => {
    H.property = { sizeAcres: "12", roadAccess: "paved", utilities: { electric: true, water: true }, latitude: "35", longitude: "-114" };
    H.broker = (kind) => ({ success: true, data: kind === "wetlands" ? { hasWetlands: false } : { riskLevel: "low" } });
    const r = await run({ includeEnvironmental: true });
    expect(r.recommendation).toBe(
      "Found 5 strengths (Good lot size for development or recreational use, Paved road access, Electric utilities available, Water utilities available, Low flood risk) and 0 weaknesses. The price was not compared with sales, so this is not advice to buy.",
    );
  });

  it("lists blank fields as unknown, not as weaknesses", async () => {
    H.property = { sizeAcres: null, roadAccess: null, utilities: null };
    const r = await run();
    expect(r.weaknesses).toEqual([]);
    expect(r.recommendation).toContain("Unknown: lot size, road access, electric service, flood zone, wetlands.");
  });

  it("still reports a recorded lack of access or power as a weakness", async () => {
    H.property = { sizeAcres: "0.5", roadAccess: "none", utilities: { electric: false } };
    expect((await run()).weaknesses).toEqual(["Small lot size may limit use cases", "Limited or no road access", "No electric utilities on site"]);
  });
});

describe("the due-diligence dossier", () => {
  const clean = {
    titleStatus: { clear: true }, taxStatus: { current: true }, environmental: { clean: true },
    zoning: { current: "Agricultural" }, access: { type: "Gravel", legal: true },
    comps: { salesCount: 8, pricePerAcre: 2000 }, owner: { name: "J. Doe", type: "Individual", motivationSignals: ["a", "b"] },
  };

  it("reports a spotless parcel as 'Price not checked', with the findings", async () => {
    const rec = await pods.generateRecommendation(pods.calculateScores(clean), clean);
    expect(rec.recommendation).toBe("Price not checked");
    expect(rec.reasoning).toMatch(/^5 favourable: Clear title, Taxes current/);
    expect(rec.reasoning).toMatch(/price was not compared with sales/);
  });

  it("does not accept 'strong_buy' from the model either", async () => {
    H.ai = { chat: { completions: { create: async () => ({ choices: [{ message: { content: "RECOMMENDATION: strong_buy\nREASONING: Great." } }] }) } } };
    const rec = await pods.generateRecommendation(pods.calculateScores(clean), clean);
    expect(rec.recommendation).toBe("Price not checked");
  });

  it("gives an unanswered check no points and no verdict", async () => {
    const f = { ...clean, titleStatus: { clear: false, unverified: true, issues: [] }, taxStatus: { current: false, unverified: true } };
    const scores = pods.calculateScores(f);
    expect(scores.breakdown).toMatchObject({ titleScore: 0, taxScore: 0 });
    const rec = await pods.generateRecommendation(scores, f);
    expect(rec.recommendation).toBe("Not enough checked");
    expect(rec.reasoning).toMatch(/^No answer yet on: title, taxes\./);
  });

  it("reads a dossier saved as strong_buy as 'Price not checked', and leaves other verdicts alone", async () => {
    H.dossiers = [{ id: 1, recommendation: "strong_buy" }, { id: 2, recommendation: "pass" }];
    expect((await pods.getDossier(1, 7))?.recommendation).toBe("Price not checked");
    expect((await pods.getPropertyDossiers(7, 3)).map((d) => d.recommendation)).toEqual(["Price not checked", "pass"]);
  });
});
