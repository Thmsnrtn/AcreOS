/**
 * What a due-diligence lookup is allowed to write on a checklist, and how a
 * saved checklist is read back.
 *
 * The rule: passed, failed or warning is written only from an actual answer.
 * A lookup that could not answer (no coordinates, source down, or a fact no
 * connected source carries) leaves the item open and says why.
 *
 * Before 2026-12-21 the panel decided each status inline and read silence as a
 * pass: back taxes of `null` became "No back taxes: passed", and a wetlands
 * service that was down became "No wetlands detected: passed". Those rows are
 * still saved. They are not rewritten; `readChecklistItem` shows them as "not
 * verified" where the stored lookup data shows the source never answered.
 *
 * One module for the writer and every reader, so the two cannot disagree.
 */

export type DiligenceLookup = "flood" | "wetlands" | "soil" | "environmental" | "tax";
export type DiligenceStatus = "pending" | "passed" | "failed" | "warning" | "skipped";

export interface DiligenceItem {
  id: string;
  category: string;
  name: string;
  status: string;
  /** The user's own notes. (Rows saved before 2026-12-21 may hold a lookup's text here.) */
  notes?: string;
  dataSource?: string;
  verifiedAt?: string;
  verifiedBy?: string;
  /** true: a lookup answered and set the status. false: a person set it. */
  autoVerified?: boolean;
  requiresManualReview?: boolean;
  /** What the last lookup found, or why it could not answer. */
  lookupNote?: string;
  /** The lookup response the status came from. */
  researchData?: unknown;
}

/** One item's outcome. `status: null` means the lookup did not answer it. */
export interface LookupFinding {
  itemId: string;
  status: "passed" | "failed" | "warning" | null;
  note: string;
}

type Data = Record<string, unknown>;

const asData = (v: unknown): Data | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Data) : null;
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const dollars = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

/** A lookup's `source` that means no source answered. */
export function isUnansweredSource(source: unknown): boolean {
  const s = text(source)?.toLowerCase();
  return !s || s === "n/a" || s.includes("default") || s.includes("unavailable");
}

function answered(data: Data | null): data is Data {
  return data !== null && data.status !== "unavailable" && !isUnansweredSource(data.source);
}

/** The server's own reason, or a plain fallback. */
function reasonOf(data: Data | null, fallback: string): string {
  const said = text(asData(data?.details)?.message) ?? text(data?.message);
  return `Not checked: ${said ?? fallback}`;
}

function floodFinding(data: Data | null): LookupFinding {
  const itemId = "env-flood";
  if (!answered(data)) return { itemId, status: null, note: reasonOf(data, "FEMA's flood service gave no reading.") };
  const zone = text(data.zone);
  if (data.status === "unmapped") {
    return { itemId, status: "warning", note: "FEMA has no flood zone mapped here. Check the county flood map." };
  }
  if (!zone) return { itemId, status: null, note: reasonOf(data, "FEMA's flood service gave no reading.") };
  if (data.riskLevel === "low") return { itemId, status: "passed", note: `FEMA flood map: ${zone}` };
  if (data.riskLevel === "high") return { itemId, status: "failed", note: `FEMA flood map: ${zone}, high risk` };
  if (data.riskLevel === "medium") return { itemId, status: "warning", note: `FEMA flood map: ${zone}, moderate risk` };
  return { itemId, status: "warning", note: `FEMA flood map: ${zone}, risk not determined` };
}

function wetlandsFinding(data: Data | null): LookupFinding {
  const itemId = "env-wetlands";
  if (answered(data) && data.hasWetlands === true) {
    const kind = text(data.classification);
    return { itemId, status: "warning", note: `National Wetlands Inventory: wetland mapped at the parcel's coordinates${kind ? ` (${kind})` : ""}` };
  }
  if (answered(data) && data.hasWetlands === false) {
    return { itemId, status: "passed", note: "National Wetlands Inventory: no wetland mapped at the parcel's coordinates" };
  }
  return { itemId, status: null, note: reasonOf(data, "the wetlands service gave no reading.") };
}

function soilFinding(data: Data | null): LookupFinding {
  const itemId = "env-soil";
  const soil = text(data?.soilType);
  if (!answered(data) || !soil || soil === "Unknown") {
    return { itemId, status: null, note: reasonOf(data, "the USDA soil survey gave no reading here.") };
  }
  const drainage = text(data.drainage) ?? text(data.drainageClass);
  const facts = `USDA soil survey: ${soil}${drainage && drainage.toLowerCase() !== "unknown" ? `, ${drainage.toLowerCase()}` : ""}`;
  if (data.suitability === "good") return { itemId, status: "passed", note: `${facts}. Suitability: good` };
  if (data.suitability === "poor") return { itemId, status: "warning", note: `${facts}. Suitability: poor` };
  return { itemId, status: null, note: `${facts}. The survey gives no suitability rating, so this is still yours to judge.` };
}

/** Facilities an EPA lookup returned, whichever of its two shapes it came in. Null: it did not answer. */
export function epaFacilityCount(value: unknown): number | null {
  const data = asData(value);
  if (!answered(data) || data.riskLevel === "unknown") return null;
  const list = Array.isArray(data.nearbySites) ? data.nearbySites : Array.isArray(data.superfundSites) ? data.superfundSites : null;
  if (!list) return null;
  return num(data.sitesWithinRadius) ?? list.length;
}

/**
 * The connected source is EPA's Toxics Release Inventory. It can raise a
 * concern, but it does not list Superfund sites, so an empty answer cannot
 * pass the "EPA Superfund Sites" item.
 */
function epaFinding(data: Data | null): LookupFinding {
  const itemId = "env-epa";
  const count = epaFacilityCount(data);
  if (count === null) return { itemId, status: null, note: reasonOf(data, "EPA's facility service gave no reading.") };
  if (count > 0) {
    return {
      itemId,
      status: "warning",
      note: `EPA Toxics Release Inventory: ${count} ${count === 1 ? "facility" : "facilities"} within 3 miles. Superfund sites are a separate list, not checked here.`,
    };
  }
  return {
    itemId,
    status: null,
    note: "EPA Toxics Release Inventory: no facility within 3 miles. Superfund sites are a separate list, not checked here.",
  };
}

const NO_TREASURER = "no county-treasurer source is connected. Ask the county treasurer.";

function taxFindings(data: Data | null): LookupFinding[] {
  const annualTax = num(data?.annualTax);
  const backTaxes = num(data?.backTaxes);
  const lastPaid = text(data?.lastPaidDate);
  const saleStatus = text(data?.taxSaleStatus);
  const from = text(data?.source);
  const annual = annualTax === null ? null : `Annual tax: ${dollars(annualTax)}${from ? ` (${from})` : ""}`;

  let history: LookupFinding;
  if (backTaxes !== null && backTaxes > 0) {
    history = { itemId: "tax-history", status: "failed", note: `${annual ? `${annual}. ` : ""}Back taxes owed: ${dollars(backTaxes)}` };
  } else if (backTaxes === 0 && lastPaid) {
    history = { itemId: "tax-history", status: "passed", note: `${annual ? `${annual}. ` : ""}Last paid: ${lastPaid}` };
  } else if (annual) {
    history = { itemId: "tax-history", status: null, note: `${annual}. Payment history not checked: ${NO_TREASURER}` };
  } else {
    history = { itemId: "tax-history", status: null, note: reasonOf(data, NO_TREASURER) };
  }

  return [
    history,
    backTaxes === null
      ? { itemId: "tax-back", status: null, note: `Not checked: ${NO_TREASURER}` }
      : backTaxes > 0
        ? { itemId: "tax-back", status: "failed", note: `Back taxes owed: ${dollars(backTaxes)}` }
        : { itemId: "tax-back", status: "passed", note: "County treasurer: no back taxes owed" },
    !saleStatus || saleStatus === "unknown"
      ? { itemId: "tax-sale", status: null, note: `Not checked: ${NO_TREASURER}` }
      : saleStatus === "none"
        ? { itemId: "tax-sale", status: "passed", note: "County records: not in a tax sale" }
        : { itemId: "tax-sale", status: "failed", note: `Tax sale status: ${saleStatus.replace(/_/g, " ")}` },
  ];
}

/** Every checklist item one lookup speaks to, with what it may write. */
function lookupFindings(type: DiligenceLookup, result: unknown): LookupFinding[] {
  const data = asData(result);
  switch (type) {
    case "flood": return [floodFinding(data)];
    case "wetlands": return [wetlandsFinding(data)];
    case "soil": return [soilFinding(data)];
    case "environmental": return [epaFinding(data)];
    case "tax": return taxFindings(data);
  }
}

const LOOKUP_OF: Record<string, DiligenceLookup> = {
  "env-flood": "flood",
  "env-wetlands": "wetlands",
  "env-soil": "soil",
  "env-epa": "environmental",
  "tax-history": "tax",
  "tax-back": "tax",
  "tax-sale": "tax",
};

/** Text the lookups wrote into `notes` before 2026-12-21. */
function isOldLookupNote(item: DiligenceItem): boolean {
  const note = item.notes?.trim();
  if (!note) return false;
  switch (item.id) {
    case "env-flood":
      return note === text(asData(item.researchData)?.zone) ||
        /^(Unknown \(No coordinates\)|No flood reading|FEMA flood service unavailable.*|No FEMA flood zone mapped here.*)$/.test(note);
    case "env-wetlands": return /^(No wetlands detected|Wetlands present \(.*%\))$/.test(note);
    case "env-soil": return /^Soil: .*\. Drainage: .*\. Suitability: .*$/.test(note);
    case "env-epa": return /^(No EPA Superfund sites nearby|\d+ EPA sites nearby \(.* mi\))$/.test(note);
    case "tax-history": return /^Annual tax: \$.*\. Last paid: .*$/.test(note);
    case "tax-back": return /^(No back taxes|Back taxes: \$.*)$/.test(note);
    case "tax-sale": return /^Status: \S+$/.test(note);
    default: return false;
  }
}

/** The statuses the old lookup code could write without an answer. */
const OLD_UNANSWERED_STATUSES: Record<string, readonly string[]> = {
  "env-flood": ["passed", "warning"],
  "env-wetlands": ["passed"],
  "env-epa": ["passed", "warning"],
  "tax-history": ["passed"],
  "tax-back": ["passed"],
  "tax-sale": ["failed"],
};

export interface ReadChecklistItem {
  /** What a screen may say. "not_verified": saved as decided, but the source never answered. */
  status: DiligenceStatus | "not_verified";
  /** The user's notes, without text an unanswered lookup left there. */
  notes: string;
  /** Why the item is not verified, or what the last lookup said. */
  lookupNote: string | null;
}

/** The one reading of a saved item. `items` is the whole checklist (tax items share one lookup). */
export function readChecklistItem(item: DiligenceItem, items: readonly DiligenceItem[]): ReadChecklistItem {
  const saved = item.status as DiligenceStatus;
  const asSaved: ReadChecklistItem = { status: saved, notes: item.notes ?? "", lookupNote: item.lookupNote ?? null };
  // A stamp (either way) means the status came from this rule or from a person.
  if (typeof item.autoVerified === "boolean") return asSaved;
  if (!OLD_UNANSWERED_STATUSES[item.id]?.includes(item.status)) return asSaved;

  const type = LOOKUP_OF[item.id];
  const data = type === "tax" ? items.find((i) => i.id === "tax-history")?.researchData : item.researchData;
  const oldNote = isOldLookupNote(item);
  // No lookup data and no lookup text: a person set it.
  if (data === undefined && !oldNote) return asSaved;
  // A failure or warning in someone's own words is theirs, never softened.
  if (item.status !== "passed" && !oldNote) return asSaved;

  const finding = lookupFindings(type, data).find((f) => f.itemId === item.id);
  // An EPA pass over a list of facilities is wrong too: the old code never read the list.
  if (finding && finding.status !== null && !(item.id === "env-epa" && item.status === "passed")) return asSaved;
  return {
    status: "not_verified",
    notes: oldNote ? "" : (item.notes ?? ""),
    lookupNote: finding?.note ?? "Not checked: no source answered.",
  };
}

const DECIDED: readonly string[] = ["passed", "failed", "skipped"];

/** How many items (of one category, or all) are decided. A "not verified" item is not. */
export function checklistProgress(items: readonly DiligenceItem[], category?: string): { done: number; total: number; percent: number } {
  const counted = category === undefined ? items : items.filter((i) => i.category === category);
  const done = counted.filter((i) => DECIDED.includes(readChecklistItem(i, items).status)).length;
  return { done, total: counted.length, percent: counted.length === 0 ? 0 : Math.round((done / counted.length) * 100) };
}

/** One lookup's response, or the reason the request itself failed. */
export type LookupRun =
  | { type: DiligenceLookup; result: unknown }
  | { type: DiligenceLookup; error: string };

/**
 * Write a set of lookups onto the checklist, all at once.
 *
 * An answer sets the status. No answer leaves an open item open with the
 * reason, and never touches an item that already has a real decision on it.
 */
export function applyLookups(items: readonly DiligenceItem[], runs: readonly LookupRun[], now: string): DiligenceItem[] {
  const byItem = new Map<string, { finding: LookupFinding; result: unknown }>();
  for (const run of runs) {
    const result = "result" in run ? run.result : undefined;
    for (const finding of lookupFindings(run.type, result)) {
      byItem.set(finding.itemId, {
        finding: "error" in run ? { ...finding, status: null, note: `Not checked: ${run.error}` } : finding,
        result,
      });
    }
  }
  return items.map((item) => {
    const hit = byItem.get(item.id);
    if (!hit) return item;
    const { finding, result } = hit;
    const read = readChecklistItem(item, items);
    if (finding.status === null && read.status !== "pending" && read.status !== "not_verified") return item;
    const { autoVerified: _a, verifiedAt: _v, verifiedBy: _b, ...rest } = item;
    const next: DiligenceItem = {
      ...rest,
      notes: isOldLookupNote(item) ? "" : (item.notes ?? ""),
      lookupNote: finding.note,
      ...(result !== undefined ? { researchData: result } : {}),
    };
    return finding.status === null
      ? { ...next, status: "pending" }
      : { ...next, status: finding.status, autoVerified: true, verifiedAt: now };
  });
}

/** The lookups asked about a point on the map. (Tax is asked by parcel, not by point.) */
const POINT_LOOKUPS: readonly DiligenceLookup[] = ["flood", "wetlands", "soil", "environmental"];

/**
 * The property's coordinates changed: what the point lookups found was about
 * somewhere else.
 *
 * A status a lookup set goes back to "pending". A status a person set stays
 * theirs, but no longer carries the old point's reading beside it. Returns the
 * same array when nothing had to change.
 */
export function reopenPointLookups(items: readonly DiligenceItem[]): readonly DiligenceItem[] {
  let changed = false;
  const next = items.map((item) => {
    const type = LOOKUP_OF[item.id];
    if (!type || !POINT_LOOKUPS.includes(type)) return item;
    const oldNote = isOldLookupNote(item);
    if (item.researchData === undefined && !item.lookupNote && !oldNote && item.autoVerified !== true) return item;
    changed = true;
    const { researchData: _r, ...rest } = item;
    const cleared: DiligenceItem = {
      ...rest,
      notes: oldNote ? "" : (item.notes ?? ""),
      lookupNote: "The property's location changed since this was looked up. Check it again.",
    };
    if (item.autoVerified === false) return cleared;
    const { autoVerified: _a, verifiedAt: _v, verifiedBy: _b, ...open } = cleared;
    return { ...open, status: "pending" };
  });
  return changed ? next : items;
}

/** A person decided this item. */
export function setItemStatus(items: readonly DiligenceItem[], itemId: string, status: DiligenceStatus, now: string): DiligenceItem[] {
  return items.map((item) =>
    item.id === itemId
      ? { ...item, notes: readChecklistItem(item, items).notes, status, autoVerified: false, verifiedAt: now }
      : item,
  );
}

/** A note is not a decision: writing one on a "not verified" item leaves it open. */
export function setItemNotes(items: readonly DiligenceItem[], itemId: string, notes: string): DiligenceItem[] {
  return items.map((item) => {
    if (item.id !== itemId) return item;
    const read = readChecklistItem(item, items);
    return read.status === "not_verified"
      ? { ...item, notes, status: "pending", lookupNote: read.lookupNote ?? undefined }
      : { ...item, notes };
  });
}
