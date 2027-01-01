/**
 * Why a lookup came back with nothing. Three different facts, and a page may
 * only say the one that is true:
 *
 *   no_record      the source answered, and it has nothing for this place
 *   unreachable    we asked and got no answer: an error, a timeout, or a source
 *                  that keeps failing and is being left alone for a few minutes
 *   not_available  there was nobody to ask: no source covers this place, or the
 *                  source is not set up. Not an outage.
 */
export type LookupMissKind = "no_record" | "unreachable" | "not_available";

/** What a customer calls the source. Anything not listed keeps its own name. */
const SPOKEN_NAME: Record<string, string> = {
  "FEMA NFHL": "FEMA",
  "USDA SSURGO": "USDA",
  "USGS 3DEP": "USGS",
  "USFWS NWI": "the U.S. Fish & Wildlife Service",
  "US Census ACS": "the Census Bureau",
  "U.S. Census": "the Census Bureau",
  "County GIS": "the county's parcel records",
};

function spokenNames(sources: readonly (string | null | undefined)[]): string {
  const names = Array.from(new Set(sources.filter((s): s is string => !!s).map((s) => SPOKEN_NAME[s] ?? s)));
  if (names.length === 0) return "this source";
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** "We couldn't reach FEMA just now. Try again later." */
export function couldNotReachText(...sources: (string | null | undefined)[]): string {
  return `We couldn't reach ${spokenNames(sources)} just now. Try again later.`;
}
