/**
 * Which land-only tools the /properties list offers each persona. Wording lives
 * in personaVocabulary.ts; this file holds only membership (same split as the
 * other persona-fit rules).
 *
 * A house is not a parcel: the residential and rental personas (rental owner,
 * flipper, residential wholesaler) have no use for boundary polygons, GIS hazard
 * filters or a price per acre. The distress score is a motivated-seller signal,
 * so the personas who buy from sellers (flipper, wholesaler) keep it; a rental
 * owner's list is what they own.
 */
import type { Persona } from "@shared/models/auth";

export interface PropertyListTools {
  /** GIS hazard / infrastructure filters. */
  gisFilters: boolean;
  /** The distress filter and the distress badge on a card. */
  distress: boolean;
  /** "$/acre" and the acreage headline fact. */
  perAcre: boolean;
}

const HOUSE_PERSONAS: ReadonlySet<Persona> = new Set<Persona>(["landlord", "fix_flipper", "wholesaler"]);
const KEEPS_DISTRESS: ReadonlySet<Persona> = new Set<Persona>(["fix_flipper", "wholesaler"]);

export function isHousePersona(persona: Persona | null | undefined): boolean {
  return persona != null && HOUSE_PERSONAS.has(persona);
}

/**
 * The singular noun in "N <noun>s across your portfolio". A word held here, not
 * as a registry key: "parcel" as a land-investor value would become a forbidden
 * land term on the Deals and Finance doors (dealsFinanceSpeakPersonaVocabulary),
 * where "parcel" is correct copy about a land sale.
 */
export function propertyListNoun(persona: Persona | null | undefined): "property" | "parcel" {
  return isHousePersona(persona) ? "property" : "parcel";
}

export function propertyListTools(persona: Persona | null | undefined): PropertyListTools {
  if (!isHousePersona(persona)) return { gisFilters: true, distress: true, perAcre: true };
  return { gisFilters: false, distress: KEEPS_DISTRESS.has(persona as Persona), perAcre: false };
}

/**
 * The list's client-side filters, with the persona's tools applied: a filter
 * whose control is not shown never narrows the list (a GIS filter persisted
 * from another persona must not silently hide a rental owner's houses).
 */
export function applyPropertyListFilters<P>(
  properties: readonly P[],
  tools: PropertyListTools,
  f: {
    status: string;
    distress: string;
    distressScoreOf: (p: P) => number | null;
    statusOf: (p: P) => string | null | undefined;
    gisActive: boolean;
    gisPasses: (p: P) => boolean;
  },
): P[] {
  let result = [...properties];
  if (f.status !== "all") result = result.filter((p) => f.statusOf(p) === f.status);
  if (tools.distress && f.distress !== "any") {
    result = result.filter((p) => {
      const score = f.distressScoreOf(p);
      if (score == null) return f.distress === "none";
      if (f.distress === "high") return score >= 70;
      if (f.distress === "medium") return score >= 40 && score < 70;
      if (f.distress === "low") return score < 40;
      return false; // "none" (No Score) excludes every scored row
    });
  }
  if (tools.gisFilters && f.gisActive) result = result.filter(f.gisPasses);
  return result;
}
