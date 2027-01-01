/**
 * Which state is a lead's PARCEL in?
 *
 * `leads.state` is part of the mailing block: it is where the owner's mail
 * goes, and for an absentee owner that is a different state from the land. No
 * column holds the parcel's own state, so it is read from where an import
 * keeps it: the end of `propertyAddress` ("Lot 7 CR 210, TN"), else the
 * tax-delinquent importer's own "Property State:" line in the notes. A lead
 * with neither (typed in by hand, or imported before the two were kept apart)
 * has only `state`, which is then the parcel's too.
 */

const STATES =
  "AL Alabama|AK Alaska|AZ Arizona|AR Arkansas|CA California|CO Colorado|CT Connecticut|DE Delaware|FL Florida|GA Georgia|" +
  "HI Hawaii|ID Idaho|IL Illinois|IN Indiana|IA Iowa|KS Kansas|KY Kentucky|LA Louisiana|ME Maine|MD Maryland|" +
  "MA Massachusetts|MI Michigan|MN Minnesota|MS Mississippi|MO Missouri|MT Montana|NE Nebraska|NV Nevada|" +
  "NH New Hampshire|NJ New Jersey|NM New Mexico|NY New York|NC North Carolina|ND North Dakota|OH Ohio|OK Oklahoma|" +
  "OR Oregon|PA Pennsylvania|RI Rhode Island|SC South Carolina|SD South Dakota|TN Tennessee|TX Texas|UT Utah|" +
  "VT Vermont|VA Virginia|WA Washington|WV West Virginia|WI Wisconsin|WY Wyoming|DC District of Columbia|PR Puerto Rico";
const CODE_BY_TEXT = new Map(
  STATES.split("|").flatMap((s): [string, string][] => [
    [s.slice(0, 2), s.slice(0, 2)],
    [s.slice(3).toUpperCase(), s.slice(0, 2)],
  ]),
);

/** How the importer's notes line begins. */
export const PROPERTY_STATE_NOTE_LABEL = "Property State:";
const NOT_ON_LIST = "not on the list";

/** "tn" / "Tennessee" → "TN"; null when it is not a US state. */
export function stateCodeOf(text: string | null | undefined): string | null {
  return CODE_BY_TEXT.get((text ?? "").trim().toUpperCase()) ?? null;
}

/** The state a one-line address ends with ("…, TN" / "… TN 38101"), else null. */
export function stateAtEndOfAddress(address: string | null | undefined): string | null {
  const text = (address ?? "").trim();
  // Without a ZIP behind it only ", TN" is a state: "Off Hwy 9 CO" may be a county road.
  const m = text.match(/,\s*([A-Za-z]{2})$/) ?? text.match(/[\s,]([A-Za-z]{2})[\s,]+\d{5}(?:-\d{4})?$/);
  return stateCodeOf(m?.[1]);
}

/** The importer's notes line. A list that does not name the parcel's state says so. */
export function propertyStateNote(code: string | null): string {
  return `${PROPERTY_STATE_NOTE_LABEL} ${code ?? NOT_ON_LIST}`;
}

/** The parcel's state; null when the list it came from did not say. */
export function parcelStateOfLead(lead: {
  state?: string | null;
  propertyAddress?: string | null;
  notes?: string | null;
}): string | null {
  const fromAddress = stateAtEndOfAddress(lead.propertyAddress);
  if (fromAddress) return fromAddress;
  const line = (lead.notes ?? "").split("\n").find((l) => l.startsWith(PROPERTY_STATE_NOTE_LABEL));
  if (line) {
    // Edited to something that is not a state: read as not known, never guessed.
    return stateCodeOf(line.slice(PROPERTY_STATE_NOTE_LABEL.length));
  }
  return lead.state?.trim() || null;
}
