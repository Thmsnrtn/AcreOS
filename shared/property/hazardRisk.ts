/**
 * A property's risk score, and what may be said when a lookup did not answer.
 *
 * The score adds points for each hazard found. A hazard nobody could look up
 * adds nothing, so before 2026-12-21 a property whose four lookups all failed
 * scored 0, "low", in green. Now: no reading at all means no score, and a score
 * from some of the readings names the ones it was worked out without.
 *
 * The server writes with this and every screen reads with it, so rows saved
 * before the rule are read correctly too.
 */

export interface HazardReadings {
  floodRisk?: string | null;
  wetlandsPresent?: boolean | null;
  earthquakeRisk?: string | null;
  wildfireRisk?: string | null;
}

export interface HazardRisk {
  /** 0-100, from the readings there are. Null when there are none. */
  score: number | null;
  /** Null when unknown. Never "low" while a reading is missing: it could only raise the score. */
  level: "low" | "medium" | "high" | null;
  /** The readings the score was worked out without, in plain words. */
  missing: string[];
}

const LEVELS = ["low", "medium", "high"];
const points = (risk: string | null | undefined, medium: number, high: number): number | null =>
  !risk || !LEVELS.includes(risk) ? null : risk === "high" ? high : risk === "medium" ? medium : 0;

export function hazardRisk(hazards: HazardReadings | null | undefined): HazardRisk {
  const wetlands = hazards?.wetlandsPresent;
  const readings: Array<[string, number | null]> = [
    ["flood", points(hazards?.floodRisk, 15, 30)],
    ["wetlands", typeof wetlands === "boolean" ? (wetlands ? 20 : 0) : null],
    ["earthquake", points(hazards?.earthquakeRisk, 10, 20)],
    ["wildfire", points(hazards?.wildfireRisk, 12, 25)],
  ];
  const missing = readings.filter(([, p]) => p === null).map(([name]) => name);
  if (missing.length === readings.length) return { score: null, level: null, missing };
  const score = Math.min(100, readings.reduce((sum, [, p]) => sum + (p ?? 0), 0));
  const level = score > 50 ? "high" : score > 25 ? "medium" : missing.length === 0 ? "low" : null;
  return { score, level, missing };
}

/** Shown under the earthquake and wildfire readings (`server/services/femaRiskIndex.ts`). */
export const HAZARD_RATING_BASIS =
  "Earthquake is FEMA's rating for the whole county. Wildfire is the Forest Service map at the property, or FEMA's county rating where the map has none.";

interface SavedScores {
  investmentScore?: number;
  developmentScore?: number;
  riskScore?: number;
  overallScore?: number;
}

/**
 * The scores a screen may show. Investment and overall are worked out from the
 * risk score, so they are unknown whenever it is.
 */
export function readScores(
  enrichment: { hazards?: HazardReadings | null; scores?: SavedScores | null } | null | undefined,
): SavedScores {
  const risk = hazardRisk(enrichment?.hazards);
  const saved = enrichment?.scores ?? {};
  return {
    developmentScore: saved.developmentScore,
    ...(risk.score === null
      ? {}
      : { investmentScore: saved.investmentScore, overallScore: saved.overallScore, riskScore: risk.score }),
  };
}

/** One line under a score worked out without every reading; null when nothing is missing. */
export function missingReadingsLine(risk: HazardRisk): string | null {
  if (risk.missing.length === 0) return null;
  const list = risk.missing.join(", ");
  return risk.score === null
    ? `Risk couldn't be worked out: no reading for ${list}.`
    : `Risk is from the readings we have. Not checked: ${list}.`;
}
