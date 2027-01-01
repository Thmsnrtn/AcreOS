/**
 * Which state is a lead's PARCEL in?
 *
 * `leads.state` is part of the mailing block: it is where the owner's mail
 * goes, and for an absentee owner that is a different state from the land. No
 * column holds the parcel's own state, so it is read from where an import
 * keeps it: the end of `propertyAddress` ("Lot 7 CR 210, TN"), else the
 * tax-delinquent importer's own "Property State:" line in the notes, else a
 * state spelled out at the end of the address ("Smithville, Texas"). A lead
 * with none of them (typed in by hand, or imported before the two were kept apart)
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
/** "Old Mill Road", "Pine Loop N": the word that makes it a road comes last, so "St Louis" is still a town. */
const ROAD_NAME = /\b(road|rd|street|st|avenue|ave|lane|ln|drive|dr|highway|hwy|route|rte|trail|trl|way|court|ct|loop|boulevard|blvd|circle|cir|parkway|pkwy|pike|turnpike|tpke|terrace|ter|place|pl|alley|aly|crossing|xing|cove|cv)\.?( (north|south|east|west|[nsew]{1,2})\.?)?$/i;
/** "Hwy A", "Lot B", "Block C": a road or a piece of land named by what comes after the word. */
const LAND_OR_ROAD = /^(highway|hwy|route|rte|county road|county rd|state road|lot|block|blk|tract|parcel|section|sec|unit|suite|ste|apt|phase|off)\b/i;
const isTown = (part: string) => !/\d/.test(part) && !ROAD_NAME.test(part) && !LAND_OR_ROAD.test(part);

/** "tn" / "Tennessee" → "TN"; null when it is not a US state. */
export function stateCodeOf(text: string | null | undefined): string | null {
  return CODE_BY_TEXT.get((text ?? "").trim().toUpperCase()) ?? null;
}

/** How an address may write a state: "TX" → ["TX", "TEXAS"]. */
export function spellingsOfState(code: string): string[] {
  return [...CODE_BY_TEXT].filter(([, c]) => c === code).map(([text]) => text);
}

/** The state a one-line address ends with ("…, TN" / "… TN 38101"), else null. */
export function stateAtEndOfAddress(address: string | null | undefined): string | null {
  const text = (address ?? "").trim();
  // Without a ZIP behind it only ", TN" is a state: "Off Hwy 9 CO" may be a county road.
  const m = text.match(/,\s*([A-Za-z]{2})$/) ?? text.match(/[\s,]([A-Za-z]{2})[\s,]+\d{5}(?:-\d{4})?$/);
  return stateCodeOf(m?.[1]);
}

/**
 * The state spelled out at the end of an address ("Smithville, Texas"), else null.
 * Many counties and towns share a state's name, so "CR 210, Delaware" is not
 * read: there must be a ZIP, or a town right before it ("CR 210, Dover, Delaware").
 */
function stateNamedAtEndOfAddress(address: string | null | undefined): string | null {
  const parts = (address ?? "").split(",").map((p) => p.trim()).filter(Boolean);
  const last = parts.pop() ?? "";
  const zipAlone = /^\d{5}(-\d{4})?$/.test(last);
  const end = zipAlone ? parts.pop() ?? "" : last;
  const name = end.replace(/ \d{5}(-\d{4})?$/, "").trim();
  const before = parts.at(-1);
  if (name.length < 3 || !before) return null;
  return zipAlone || name !== end || isTown(before) ? stateCodeOf(name) : null;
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
  const named = stateNamedAtEndOfAddress(lead.propertyAddress);
  const line = (lead.notes ?? "").split("\n").find((l) => l.startsWith(PROPERTY_STATE_NOTE_LABEL));
  if (line) {
    // Edited to something that is not a state: read as not known, never guessed.
    return stateCodeOf(line.slice(PROPERTY_STATE_NOTE_LABEL.length)) ?? named;
  }
  return named ?? (lead.state?.trim() || null);
}
