/**
 * FEMA's National Risk Index, read in one place.
 *
 * Two features read this index with their own lists of column names. One asked
 * for columns that do not exist and called the heat-wave column "hurricane" and
 * the coastal one "riverine"; the other named the river-flood column, which FEMA
 * renamed in December 2025 (riverine became inland flooding). ArcGIS refuses a
 * whole request over one unknown name, so this asks for every column and
 * accepts either spelling.
 *
 * Ratings are for the COUNTY, not the parcel. Say so where one is shown.
 */

const NRI_COUNTIES_QUERY_URL =
  "https://services.arcgis.com/XG15cJAlne2vxtgt/arcgis/rest/services/National_Risk_Index_Counties/FeatureServer/0/query";

/** The rating column of each hazard; the older name second. */
const RATING_COLUMNS = {
  Avalanche: ["AVLN_RISKR"],
  "Coastal Flooding": ["CFLD_RISKR"],
  "Cold Wave": ["CWAV_RISKR"],
  Drought: ["DRGT_RISKR"],
  Earthquake: ["ERQK_RISKR"],
  Hail: ["HAIL_RISKR"],
  "Heat Wave": ["HWAV_RISKR"],
  Hurricane: ["HRCN_RISKR"],
  "Ice Storm": ["ISTM_RISKR"],
  Landslide: ["LNDS_RISKR"],
  Lightning: ["LTNG_RISKR"],
  "Inland Flooding": ["IFLD_RISKR", "RFLD_RISKR"],
  "Strong Wind": ["SWND_RISKR"],
  Tornado: ["TRND_RISKR"],
  Tsunami: ["TSUN_RISKR"],
  "Volcanic Activity": ["VLCN_RISKR"],
  Wildfire: ["WFIR_RISKR"],
  "Winter Weather": ["WNTW_RISKR"],
} as const;

type NriHazard = keyof typeof RATING_COLUMNS;
export const NRI_HAZARDS = Object.keys(RATING_COLUMNS) as NriHazard[];
export type NriCounty = Record<string, unknown>;

function coord(value: number, limit: number): string {
  if (!Number.isFinite(value) || Math.abs(value) > limit) throw new Error("Invalid coordinate");
  return value.toFixed(6);
}

/** The county's row, or null where the index has none. Throws when FEMA does not answer. */
export async function fetchNriCounty(lat: number, lng: number): Promise<NriCounty | null> {
  const url = `${NRI_COUNTIES_QUERY_URL}?geometry=${coord(lng, 180)},${coord(lat, 90)}&geometryType=esriGeometryPoint&inSR=4326&spatialRel=esriSpatialRelIntersects&outFields=*&returnGeometry=false&f=json`;
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`FEMA National Risk Index answered ${response.status}`);
  const data = await response.json();
  // ArcGIS reports a refused query as a 200 with an `error` body.
  if (data?.error || !Array.isArray(data?.features)) {
    throw new Error(`FEMA National Risk Index refused the query ${data?.error?.code ?? ""}`.trim());
  }
  return data.features[0]?.attributes ?? null;
}

/** FEMA's own words ("Relatively High"), or null when it gave no rating. */
export function nriRating(county: NriCounty | null, hazard: NriHazard): string | null {
  for (const column of RATING_COLUMNS[hazard]) {
    const value = county?.[column];
    if (typeof value === "string" && ratingLevel(value) !== null) return value;
  }
  return null;
}

/** "No Rating", "Not Applicable", "Insufficient Data" and anything unknown are null, never "low". */
export function ratingLevel(rating: string | null | undefined): "low" | "medium" | "high" | null {
  switch (rating?.trim().toLowerCase()) {
    case "very low":
    case "relatively low":
      return "low";
    case "relatively moderate":
      return "medium";
    case "relatively high":
    case "very high":
      return "high";
    default:
      return null;
  }
}

/** The Forest Service map's class for the parcel itself, on the same three steps. */
function wildfireClassLevel(whpClass: number | null | undefined): "low" | "medium" | "high" | null {
  if (whpClass === 1 || whpClass === 2) return "low";
  if (whpClass === 3) return "medium";
  if (whpClass === 4 || whpClass === 5) return "high";
  return null;
}

/** Earthquake is the county's rating. Wildfire is the parcel's own map class, else the county's rating. */
export function earthquakeAndWildfire(readings: {
  earthquakeRating?: string | null;
  wildfireRating?: string | null;
  whpClass?: number | null;
}) {
  return {
    earthquakeRisk: ratingLevel(readings.earthquakeRating) ?? undefined,
    wildfireRisk: wildfireClassLevel(readings.whpClass) ?? ratingLevel(readings.wildfireRating) ?? undefined,
  };
}
