import type { EnrichmentData } from "@/components/property-enrichment-widget";

/** What the server works the four scores out from (`calculateScores`). */
const SCORED_FROM = ["flood_zone", "wetlands", "wildfire_hazard", "fema_nri", "infrastructure", "transportation", "demographics"];
const OVERALL_RISK_FROM = ["flood_zone", "wetlands", "wildfire_hazard", "fema_nri"];
/** Worked out or descriptive: none of these is an answer a source gave. */
const NOT_AN_ANSWER = new Set(["overallRiskScore", "overallRiskLevel", "accessScore", "roadAccessScore", "source", "note", "searchRadiusMiles", "period"]);

const isGroup = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const answered = (group: Record<string, unknown>) =>
  Object.entries(group).some(([k, v]) => !NOT_AN_ANSWER.has(k) && v !== undefined && v !== null && v !== "");

/** Every group on the payload that a public source fills. */
const SOURCE_GROUPS = [
  "hazards", "environment", "infrastructure", "demographics", "publicLands", "transportation", "water", "elevation",
  "climate", "agriculturalValues", "landCover", "cropland", "epaFacilities", "stormHistory", "plss", "watershed",
  "femaNri", "usdaClu",
] as const satisfies readonly (keyof EnrichmentData)[];

/**
 * The built-in sample parcel, reduced to what the public sources answered.
 * Nothing is filled in: a group nobody answered is dropped, and so is a score
 * worked out from a source that did not answer (the server scores a missing
 * input as if it were harmless). `silent` is how many sources gave nothing, so
 * the sheet can say so; `anything` is false when none of them answered.
 */
export function sampleParcelAnswers(data: EnrichmentData): { data: EnrichmentData; silent: number; anything: boolean } {
  const failed = new Set(Object.keys(data.errors ?? {}));
  const out: EnrichmentData = { ...data };
  if (SCORED_FROM.some((c) => failed.has(c))) delete out.scores;
  if (out.hazards && OVERALL_RISK_FROM.some((c) => failed.has(c))) {
    out.hazards = { ...out.hazards, overallRiskScore: undefined, overallRiskLevel: undefined };
  }
  let anything = false;
  for (const key of SOURCE_GROUPS) {
    const group: unknown = out[key];
    if (isGroup(group) && answered(group)) anything = true;
    else delete out[key];
  }
  return { data: out, silent: failed.size, anything };
}
