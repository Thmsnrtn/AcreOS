/**
 * The federal lead-paint gate's inputs, shared by the lease routes that enforce
 * it and the Leases page that has to say when it could not be checked. The law
 * and its wording stay with the refusal in server/routes-rentals.ts.
 *
 * Until the New lease form asked for the year built, nothing a customer could
 * reach recorded one, so the gate never fired for anybody.
 */

/** Machine code on the refusal; the page offers the confirmation when it sees it. */
export const LEAD_PAINT_REFUSAL_CODE = "LEAD_PAINT_DISCLOSURE_REQUIRED";

/** Homes built before this year need the disclosure. */
export const LEAD_PAINT_CUTOFF_YEAR = 1978;

interface LeadPaintProperty {
  yearBuilt: number | null;
  requiresLeadPaintDisclosure: boolean | null;
}

const knownYear = (year: number | null): year is number => year !== null && year > 0;

/**
 * Whether the property needs the disclosure. `requiresLeadPaintDisclosure` is
 * authoritative when set; when null, it falls back to the year built.
 */
export function propertyNeedsLeadPaintDisclosure(prop: LeadPaintProperty): boolean {
  return prop.requiresLeadPaintDisclosure ?? (leadPaintFlagForYear(prop.yearBuilt) === true);
}

/** Neither fact is recorded, so the gate has nothing to check. Not the same as "not needed". */
export function leadPaintRuleUnknown(prop: LeadPaintProperty): boolean {
  return prop.requiresLeadPaintDisclosure === null && !knownYear(prop.yearBuilt);
}

/**
 * What `requires_lead_paint_disclosure` is for a year built (null: unknown). The
 * column is derived, so whoever writes the year writes this with it; otherwise a
 * corrected year leaves the old answer in charge.
 */
export function leadPaintFlagForYear(year: number | null): boolean | null {
  return knownYear(year) ? year < LEAD_PAINT_CUTOFF_YEAR : null;
}
