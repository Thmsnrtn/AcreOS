// @vitest-environment jsdom
/**
 * Earthquake and wildfire risk come from published ratings, and a lookup that
 * did not answer is never "low". Before 2026-12-22 a property's two readings
 * were never filled in, the lookup behind them called a month without a quake
 * "low", the FEMA reader asked for columns that do not exist, and the diligence
 * report named a column FEMA has since renamed, which ArcGIS answers by
 * refusing the whole request.
 *
 * The stand-in for ArcGIS below refuses unknown columns as the real one does.
 */
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stripComments } from "../helpers/stripComments";
import { sampleParcelAnswers } from "@/lib/sample-parcel-answers";

const h = vi.hoisted(() => ({
  county: null as Record<string, unknown> | null,
  whp: null as string | null,
  down: [] as string[],
  refused: false,
  asked: [] as string[],
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/services/dataQualityMonitor", () => ({ recordSourceSuccess: vi.fn(), recordSourceFailure: vi.fn() }));
vi.mock("../../server/services/evidence/evidenceStore", () => ({ recordClaims: vi.fn() }));

import { PropertyEnrichmentWidget, type EnrichmentData } from "@/components/property-enrichment-widget";
vi.mock("@/hooks/use-persona", () => ({ usePersona: () => "land_investor", useTerm: (k: string) => k }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const HAZARDS = ["AVLN", "CFLD", "CWAV", "DRGT", "ERQK", "HAIL", "HWAV", "HRCN", "ISTM", "LNDS", "LTNG", "SWND", "TRND", "TSUN", "VLCN", "WFIR", "WNTW"];
/** A county as the December 2025 index serves it, unless `flood` names the older column. */
const county = (ratings: Record<string, unknown>, flood = "IFLD") => ({
  COUNTY: "Pima", STATE: "Arizona", RISK_SCORE: 61.24, RISK_RATNG: "Relatively Moderate",
  EAL_RATNG: null, SOVI_RATNG: null, RESL_RATNG: null, WFIR_RISKS: 50,
  ...Object.fromEntries([...HAZARDS, flood].map((p) => [`${p}_RISKR`, "Very Low"])),
  ...Object.fromEntries(Object.entries(ratings).map(([p, r]) => [`${p}_RISKR`, r])),
});

const reply = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });
const realFetch = global.fetch;
beforeEach(() => {
  Object.assign(h, { county: county({}), whp: null, down: [], refused: false, asked: [] });
  global.fetch = (async (input: unknown) => {
    const url = String(input);
    h.asked.push(url);
    if (h.down.some((part) => url.includes(part))) return reply({}, 503);
    if (url.includes("National_Risk_Index_Counties")) {
      const fields = new URL(url).searchParams.get("outFields")!;
      const unknown = fields !== "*" && fields.split(",").some((f) => !(f in (h.county ?? county({}))));
      return reply(h.refused || unknown ? { error: { code: 400, message: "Invalid query parameters" } } : { features: h.county ? [{ attributes: h.county }] : [] });
    }
    if (url.includes("WildfireHazardPotentialClassified")) return h.whp === null ? reply({}, 503) : reply({ value: h.whp });
    const { hostname, pathname } = new URL(url);
    if (hostname === "earthquake.usgs.gov" || pathname.includes("/arcgis/")) return reply({ features: [] });
    return reply({}, 503);
  }) as unknown as typeof fetch;
});
afterEach(() => { global.fetch = realFetch; });

type Lookup = { success: boolean; data: any; source: { title: string }; fallbacksUsed: string[]; lookupTimeMs: number; fromCache: boolean };
/** The real lookups with only the cache and source tables taken out. */
async function broker() {
  const { dataSourceBroker } = await import("../../server/services/data-source-broker");
  const real = dataSourceBroker as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
  const run: Record<string, string> = { fema_nri: "queryFemaNri", wildfire_hazard: "queryWildfireHazard", natural_hazards: "queryNaturalHazards" };
  const lookup = async (category: string): Promise<Lookup> => {
    const base = { source: { title: category }, fallbacksUsed: ["down"], lookupTimeMs: 1, fromCache: false };
    if (!run[category]) return { ...base, success: false, data: null };
    try {
      return { ...base, success: true, data: await real[run[category]](32.2, -110.9), fallbacksUsed: [] };
    } catch {
      return { ...base, success: false, data: null };
    }
  };
  vi.spyOn(dataSourceBroker, "lookup").mockImplementation(lookup as never);
  vi.spyOn(dataSourceBroker, "lookupMultiple").mockImplementation((async (categories: string[]) => ({
    totalLookupTimeMs: 1,
    results: Object.fromEntries(await Promise.all(categories.map(async (c) => [c, await lookup(c)]))),
  })) as never);
  return real;
}
const enrich = async () => {
  await broker();
  const { propertyEnrichmentService } = await import("../../server/services/propertyEnrichment");
  return propertyEnrichmentService.enrichByCoordinates(32.2, -110.9);
};

describe("a property's earthquake and wildfire readings", () => {
  it("come from FEMA's county rating, and count towards the risk score", async () => {
    h.county = county({ ERQK: "Relatively High", WFIR: "Relatively Moderate" });
    const r = await enrich();
    expect(r.hazards).toMatchObject({ earthquakeRisk: "high", wildfireRisk: "medium" });
    expect(r.scores?.riskScore).toBe(32);
    // Asked about this parcel's own point, longitude first as ArcGIS wants it.
    const asked = h.asked.filter((url) => url.includes("National_Risk_Index_Counties")).map((url) => new URL(url).searchParams.get("geometry"));
    expect(new Set(asked)).toEqual(new Set(["-110.900000,32.200000"]));
  });

  it.each([["5", "high"], ["4", "high"], ["3", "medium"], ["1", "low"], ["NoData", "medium"]])(
    "the map at the parcel (class %s) goes before the county for wildfire: %s",
    async (whp, level) => {
      h.county = county({ WFIR: "Relatively Moderate" });
      h.whp = whp;
      expect((await enrich()).hazards?.wildfireRisk).toBe(level);
    },
  );

  it.each(["No Rating", "Not Applicable", "Insufficient Data", "", null])("%j is no reading, not low", async (rating) => {
    h.county = county({ ERQK: rating, WFIR: rating });
    const r = await enrich();
    expect([r.hazards?.earthquakeRisk, r.hazards?.wildfireRisk]).toEqual([undefined, undefined]);
  });

  it("a FEMA lookup that did not answer leaves both unread", async () => {
    h.down = ["National_Risk_Index_Counties"];
    const r = await enrich();
    expect([r.hazards?.earthquakeRisk, r.hazards?.wildfireRisk]).toEqual([undefined, undefined]);
    expect(r.errors?.fema_nri).toBeTruthy();
  });
});

describe("FEMA's index", () => {
  it.each(["IFLD", "RFLD"])("each rating is read from its own column (river flooding served as %s)", async (flood) => {
    h.county = county({ [flood]: "Very High", CFLD: "Very Low", HRCN: "Relatively High", HWAV: "Very Low", ERQK: "Relatively Low" }, flood);
    const { data } = await (await broker(), (await import("../../server/services/data-source-broker")).dataSourceBroker.lookup("fema_nri", {} as never));
    expect(data).toMatchObject({ riverineFloodRisk: "Very High", hurricaneRisk: "Relatively High", earthquakeRisk: "Relatively Low", compositeScore: 61.24 });
  });

  it.each(["IFLD", "RFLD"])("the diligence report gets an answer either way (%s)", async (flood) => {
    h.county = county({ [flood]: "Very High", WFIR: "Relatively High" }, flood);
    const { checkNationalRisk } = await import("../../server/services/dueDiligenceEngine");
    const r = await checkNationalRisk(32.2, -110.9);
    expect(r).toMatchObject({ status: "done", county: "Pima", compositeScore: 61.2 });
    expect(r.elevatedHazards.sort()).toEqual(["Inland Flooding", "Wildfire"]);
  });

  it("a missing composite score is not 0", async () => {
    h.county = { ...county({}), RISK_SCORE: null };
    const { checkNationalRisk } = await import("../../server/services/dueDiligenceEngine");
    expect((await checkNationalRisk(32.2, -110.9)).compositeScore).toBeNull();
  });

  it("FEMA not answering is a check that failed; a place it has no entry for is a check that ran", async () => {
    const { runAutoDueDiligence } = await import("../../server/services/dueDiligenceEngine");
    const wildfire = async () => (await runAutoDueDiligence(1, 5, 32.2, -110.9)).checks.wildfireRisk;
    h.county = null;
    expect(await wildfire()).toMatchObject({ status: "done", wildfireRisk: "unknown" });
    // ArcGIS refuses a query with a 200 and an error inside.
    h.refused = true;
    expect(await wildfire()).toMatchObject({ status: "error", wildfireRisk: "unknown" });
    h.refused = false;
    h.down = ["National_Risk_Index_Counties"];
    expect(await wildfire()).toMatchObject({ status: "error", wildfireRisk: "unknown" });
  });
});

describe("recorded events near a point", () => {
  const events = async () => (await broker()).queryNaturalHazards(32.2, -110.9) as Promise<Record<string, unknown>>;

  it("are not turned into a rating", async () => {
    const r = await events();
    expect(r).toMatchObject({ recentEarthquakes: [], activeWildfires: [], notChecked: [] });
    expect(r).not.toHaveProperty("riskAssessment");
  });

  it("a lookup that failed is null and named", async () => {
    h.down = ["earthquake.usgs.gov", "WFIGS"];
    expect(await events()).toMatchObject({ recentEarthquakes: null, activeWildfires: null, notChecked: ["recent earthquakes", "wildfire perimeters"] });
  });

  it("nothing answered: the lookup fails", async () => {
    h.down = ["http"];
    await expect(events()).rejects.toThrow(/None of the hazard lookups answered/);
  });
});

describe("what the assistant is told", () => {
  const ask = async () => {
    await broker();
    const { skillRegistry } = await import("../../server/services/agent-skills");
    const skill = skillRegistry.getSkillById("gis_hazards_lookup")!;
    return skill.execute({ latitude: 32.2, longitude: -110.9 }, {} as never) as Promise<{ success: boolean; message?: string; data?: any }>;
  };

  it("names what was not rated", async () => {
    h.county = county({ ERQK: "No Rating", HRCN: "Very High" });
    const r = await ask();
    expect(r.message).toBe("High risk for: hurricane. No rating for: earthquake.");
    expect(r.data.wildfireRisk).toBe("low");
  });

  it("nothing rated is a failed lookup, not a clean bill", async () => {
    h.down = ["http"];
    expect((await ask()).success).toBe(false);
  });
});

describe("the property screen", () => {
  let root: Root;
  beforeEach(() => { root = createRoot(document.body.appendChild(document.createElement("div"))); });
  afterEach(() => { act(() => root.unmount()); document.body.innerHTML = ""; });

  it("says a rating is the county's, and a missing composite score doesn't break the card", async () => {
    const data = { hazards: { earthquakeRisk: "low", wildfireRisk: "high" }, femaNri: { compositeScore: null, riverineFloodRisk: "Very Low" } } as unknown as EnrichmentData;
    await act(async () => root.render(<PropertyEnrichmentWidget enrichmentData={data} />));
    expect(document.querySelector('[data-testid="hazard-basis"]')!.textContent).toContain("for the whole county");
    expect(document.querySelector('[data-testid="card-fema-nri"]')!.textContent).toContain("Inland FloodVery Low");
  });
});

describe("everything that names a lookup names one the service runs", () => {
  const src = stripComments(readFileSync("server/services/propertyEnrichment.ts", "utf8"));
  const runs = new Set([...src.matchAll(/\bcase "([a-z_]+)":/g)].map((m) => m[1]));

  it("the assistant's lookup choices", async () => {
    // 2026-12-31: was 22; the infrastructure, water and storm lookups whose scores were made up are gone.
    expect(runs.size).toBeGreaterThanOrEqual(19);
    const { skillRegistry } = await import("../../server/services/agent-skills");
    const schema = skillRegistry.getSkillById("gis_property_enrichment")!.inputSchema;
    const accepts = (c: string) => schema.safeParse({ latitude: 1, longitude: 1, categories: [c] }).success;
    expect(accepts("fema_nri") && accepts("wildfire_hazard")).toBe(true);
    expect(accepts("natural_hazards")).toBe(false);
  });

  // 2026-12-31: the risk score's own gaps are read by its card (riskScoreNeedsReadings.test.tsx); the overall rating is dropped here.
  it("the sample parcel drops its overall risk when either hazard rating failed", () => {
    for (const failed of ["fema_nri", "wildfire_hazard"]) {
      expect(runs).toContain(failed);
      const { data } = sampleParcelAnswers({ hazards: { floodZone: "X", overallRiskScore: 5, overallRiskLevel: "low" }, errors: { [failed]: "down" } } as unknown as EnrichmentData);
      expect(data.hazards?.floodZone).toBe("X");
      expect(data.hazards?.overallRiskScore).toBeUndefined();
      expect(data.hazards?.overallRiskLevel).toBeUndefined();
    }
  });
});
