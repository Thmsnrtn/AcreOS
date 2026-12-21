/**
 * Overnight matches — what ONE org may see of the deal machine's match list.
 *
 * The overnight run (server/jobs/autonomousDealMachine.ts,
 * runAutonomousDealMachineOnce) records each org's own tax-sale matches under
 * `result.perOrgFeedstock[<orgId>]` of a platform `background_jobs` row (type
 * `autonomous_deal_machine`). That row has no organization column and holds
 * every org's slice side by side, so it is only ever read through the fence
 * below — the same fence `overnightActivityForOrg` applies to the briefing's
 * counts (quarantine fence #1, P1-15 / TAIL-A2):
 *
 *   - the requesting org's OWN slice, looked up by its own id, or nothing;
 *   - never another org's slice, never the row's aggregate fields, never a
 *     fallback when the org's slice is missing;
 *   - only the fields named here are copied out, so a key added to the run
 *     row later cannot ride along into a response;
 *   - anything malformed (a legacy row with no feedstock map, a slice whose
 *     buy-box marker, count or any match fails its shape) reads as "no run
 *     recorded for you", never as a guessed or partial list.
 *
 * Read by GET /api/today/overnight-matches (server/routes-today-overnight-
 * matches.ts), which the Today panel (client/src/components/today/
 * OvernightMatches.tsx) renders. The machine creates no leads: these are
 * matches waiting for the customer, and the surface says so.
 */

/** One matched listing, exactly as the panel shows it. */
export interface OvernightMatch {
  listingId: number;
  apn: string;
  county: string;
  state: string;
  score: number;
  grade: string;
  /** Measured signals that scored, in the engine's words. */
  topSignals: string[];
  /** Scored signals the listing does not carry — named, never guessed. */
  unknownSignals: string[];
}

/**
 * The four honest states:
 *   - `no_run`      no completed run recorded a slice for this org (or the
 *                   slice could not be read);
 *   - `no_buy_box`  the run found no buy box for this org, so it matched
 *                   nothing;
 *   - `no_matches`  the run had a buy box and matched nothing new;
 *   - `matches`     the run's kept matches, best first.
 */
export type OvernightMatchesState = "no_run" | "no_buy_box" | "no_matches" | "matches";

export interface OrgOvernightMatches {
  state: OvernightMatchesState;
  /** Available listings the run read for this org (0 unless a buy box was set). */
  listingsConsidered: number;
  matches: OvernightMatch[];
}

/** The run keeps at most this many matches per org (TOP_MATCHES_PER_ORG). */
const MAX_OVERNIGHT_MATCHES = 10;

const NO_RUN: OrgOvernightMatches = { state: "no_run", listingsConsidered: 0, matches: [] };

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

const isText = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

function stringList(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  return v.every((s) => typeof s === "string") ? [...(v as string[])] : null;
}

function readMatch(v: unknown): OvernightMatch | null {
  if (!isRecord(v)) return null;
  const { listingId, apn, county, state, score, grade } = v;
  if (typeof listingId !== "number" || !Number.isInteger(listingId) || listingId <= 0) return null;
  if (!isText(apn) || !isText(county) || !isText(state) || !isText(grade)) return null;
  if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > 100) return null;
  const topSignals = stringList(v.topSignals);
  const unknownSignals = stringList(v.unknownSignals);
  if (!topSignals || !unknownSignals) return null;
  return { listingId, apn, county, state, score, grade, topSignals, unknownSignals };
}

/**
 * Extract ONE org's overnight match slice from a machine-run row's `result`.
 * Returns `no_run` when the row carries no readable slice for that org.
 */
export function overnightMatchesForOrg(result: unknown, orgId: number): OrgOvernightMatches {
  if (!isRecord(result)) return { ...NO_RUN, matches: [] };
  const perOrgFeedstock = result.perOrgFeedstock;
  if (!isRecord(perOrgFeedstock)) return { ...NO_RUN, matches: [] };
  const key = String(orgId);
  if (!Object.prototype.hasOwnProperty.call(perOrgFeedstock, key)) return { ...NO_RUN, matches: [] };
  const slice = perOrgFeedstock[key];
  if (!isRecord(slice)) return { ...NO_RUN, matches: [] };

  if (slice.buyBox === "none") return { state: "no_buy_box", listingsConsidered: 0, matches: [] };
  if (slice.buyBox !== "set") return { ...NO_RUN, matches: [] };

  const considered = slice.listingsConsidered;
  if (typeof considered !== "number" || !Number.isInteger(considered) || considered < 0) {
    return { ...NO_RUN, matches: [] };
  }
  if (!Array.isArray(slice.matches)) return { ...NO_RUN, matches: [] };
  const matches: OvernightMatch[] = [];
  for (const m of slice.matches.slice(0, MAX_OVERNIGHT_MATCHES)) {
    const read = readMatch(m);
    // One unreadable entry makes the whole list unreadable: a list missing an
    // entry would be a guess about what the run kept.
    if (!read) return { ...NO_RUN, matches: [] };
    matches.push(read);
  }
  return {
    state: matches.length > 0 ? "matches" : "no_matches",
    listingsConsidered: considered,
    matches,
  };
}
