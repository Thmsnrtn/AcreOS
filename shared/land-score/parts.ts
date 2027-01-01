/**
 * What the Land Credit Score is made of, and which parts are measured.
 *
 * Six parts are read from the property's own record. Every other part holds a
 * fixed assumption (a few vary by state), so it says nothing about the parcel.
 * `landScoreSaysWhatItMeasures.test.ts` runs the scorer over every kind of
 * input and holds this list, and the range below, to what it does.
 */
export const LAND_SCORE_DIMENSIONS = [
  { key: "location", name: "Location", weight: 25, measured: [], assumed: ["market strength", "growth", "local economy", "accessibility"] },
  { key: "financial", name: "Financial", weight: 20, measured: ["acreage and price per acre"], assumed: ["cash flow", "appreciation", "property tax", "upkeep"] },
  { key: "physical", name: "Physical", weight: 20, measured: ["soil quality", "road access"], assumed: ["topography", "water access", "utilities"] },
  { key: "legal", name: "Legal", weight: 15, measured: ["zoning"], assumed: ["restrictions", "mineral rights", "water rights", "title"] },
  { key: "environmental", name: "Environmental", weight: 10, measured: ["flood zone", "wetlands"], assumed: ["wildfire", "contamination", "protected species"] },
  { key: "market", name: "Market", weight: 10, measured: [], assumed: ["demand", "supply", "price history", "days on market", "comparable sales"] },
] as const satisfies ReadonlyArray<{ key: string; name: string; weight: number; measured: readonly string[]; assumed: readonly string[] }>;

/** The lowest and highest score the published weights can give today. */
export const LAND_SCORE_RANGE_TODAY = { low: 608, high: 685 } as const;

/** The score in one sentence or two: the page, its built copy for search engines and its link preview all say this. */
export const LAND_SCORE_SUMMARY =
  "The Land Credit Score is one figure for a parcel as an investment, across six weighted dimensions, with the measured parts named. It scores land, not people, and is not a consumer credit report.";

/** "Measured: soil quality, road access. Assumed: topography, water access, utilities." */
export function partsLine(d: { measured: readonly string[]; assumed: readonly string[] }): string {
  const measured = d.measured.length > 0 ? `Measured: ${d.measured.join(", ")}. ` : "";
  return `${measured}Assumed: ${d.assumed.join(", ")}.`;
}

/** The server scores 0–100 and shows 300–850. */
export function landCreditScale(overall0to100: number): number {
  return Math.round(300 + (overall0to100 / 100) * 550);
}
