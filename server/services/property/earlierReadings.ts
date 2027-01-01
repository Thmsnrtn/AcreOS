/**
 * What a property keeps when it is looked up again.
 *
 * Until 2026-12-31 every run replaced the whole record, so one source being
 * down for a minute wiped the reading it had given the day before, and the
 * short run a new property gets wiped everything it does not ask about. Now a
 * source that gave nothing this time leaves its earlier reading in place, with
 * the date it was read. Nothing is kept from another location.
 */

import type { EnrichmentResult } from "../propertyEnrichment";

/** Category to the ISO time its reading was taken. */
export type KeptReadings = Record<string, string>;

type Section = keyof EnrichmentResult;

/** Where each source's answer sits. A list names the keys; `null` is the whole section. */
const ANSWERS: Record<string, { section: Section; keys: string[] | null }> = {
  flood_zone: { section: "hazards", keys: ["floodZone", "floodRisk"] },
  wetlands: { section: "hazards", keys: ["wetlandsPresent"] },
  soil: { section: "environment", keys: ["soilType", "soilSuitability", "septicRating", "septicRatingSource"] },
  environmental: { section: "environment", keys: ["epaFacilitiesNearby", "epaRiskLevel"] },
  demographics: { section: "demographics", keys: ["population", "medianIncome", "medianHomeValue", "ownerOccupancyRate", "vacancyRate"] },
  public_lands: { section: "publicLands", keys: ["onBLM", "onUSFS", "onNPS"] },
  transportation: { section: "transportation", keys: ["highwaysWithin5Miles"] },
  elevation: { section: "elevation", keys: null },
  climate: { section: "climate", keys: null },
  agricultural_values: { section: "agriculturalValues", keys: null },
  land_cover: { section: "landCover", keys: null },
  cropland: { section: "cropland", keys: null },
  epa_frs: { section: "epaFacilities", keys: null },
  plss: { section: "plss", keys: null },
  watershed: { section: "watershed", keys: null },
  fema_nri: { section: "femaNri", keys: null },
  wildfire_hazard: { section: "wildfireHazard", keys: null },
  broadband: { section: "broadband", keys: null },
  usda_clu: { section: "usdaClu", keys: null },
};

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** One source's answer in a saved or fresh record; null when it gave none. */
function answerOf(record: Record<string, unknown>, category: string): Record<string, unknown> | null {
  const { section, keys } = ANSWERS[category];
  const group = record[section];
  if (!isRecord(group)) return null;
  const found = Object.entries(group).filter(([k, v]) => v !== undefined && (!keys || keys.includes(k)));
  // For a list of keys, null is "did not answer" (publicLands); a whole section says so by being absent.
  return found.length > 0 && (!keys || found.some(([, v]) => v !== null)) ? Object.fromEntries(found) : null;
}

export const anySourceAnswered = (result: EnrichmentResult): boolean =>
  Object.keys(ANSWERS).some((category) => answerOf({ ...result }, category) !== null);

const samePlace = (a: unknown, b: unknown): boolean => a !== null && a !== undefined && Number(a) === Number(b);

/** `fresh`, with what a silent source had said at this same place put back. */
export function keepEarlierReadings(fresh: EnrichmentResult, saved: unknown): EnrichmentResult {
  if (!isRecord(saved) || !samePlace(saved.latitude, fresh.latitude) || !samePlace(saved.longitude, fresh.longitude)) return { ...fresh };
  const merged: Record<string, unknown> = { ...fresh };
  const provenance: Record<string, unknown> = { ...fresh.provenance };
  const kept: KeptReadings = {};
  const savedKept = isRecord(saved.kept) ? saved.kept : {};
  const savedProvenance = isRecord(saved.provenance) ? saved.provenance : {};
  for (const category of Object.keys(ANSWERS)) {
    if (answerOf({ ...fresh }, category)) continue;
    const earlier = answerOf(saved, category);
    if (!earlier) continue;
    const { section } = ANSWERS[category];
    const now = merged[section];
    merged[section] = { ...(isRecord(now) ? now : {}), ...earlier };
    if (savedProvenance[category]) provenance[category] = savedProvenance[category];
    const readAt = savedKept[category] ?? saved.enrichedAt;
    if (typeof readAt === "string") kept[category] = readAt;
  }
  return {
    ...fresh,
    ...merged,
    ...(Object.keys(provenance).length > 0 && { provenance: provenance as EnrichmentResult["provenance"] }),
    ...(Object.keys(kept).length > 0 && { kept }),
  };
}
