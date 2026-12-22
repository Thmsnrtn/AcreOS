/**
 * Deal machine feedstock (PR 2 of the deal-machine track, 2026-12-07; founder
 * chose "converge": the machine uses the org's EXISTING criteria and the
 * org's OWN data, never a parallel buy-box table and never a scraped pool).
 *
 * BUY BOX — read-only, assembled from what the org already set:
 *   - geography: the org's target counties (`target_counties`, the /counties
 *     surface; paused/exhausted excluded), its `territories`, and the active
 *     radar config's `targetCriteria.states/counties`;
 *   - acreage band and price ceiling: the active radar config's
 *     `targetCriteria` (minAcres / maxAcres / maxPrice).
 *   Nothing here creates a radar config row (getOrCreateConfig would): an org
 *   that set no criteria has NO buy box, and the machine says so
 *   (`no_buy_box`) rather than matching against a default.
 *
 * CANDIDATES — the org's own `tax_sale_listings` (its imported lists:
 *   taxSaleCsvImport and the auction tools), status `available`, inside the
 *   buy box, whose sale date has not passed, and which are not already one of
 *   the org's leads (same state + county + APN). Every read names the org;
 *   listings with no organization (platform rows) are never candidates.
 *
 * SCORING — the Seller Motivation Engine on real columns only. A tax-sale
 *   listing IS a measured tax delinquency; owner out-of-state / corporate are
 *   read only when the import recorded them (null stays unknown); market
 *   value is used only when present. Every signal the listing does not carry
 *   is named in `unknownSignals`, and the score never includes it.
 *
 * Nothing here writes: matches are returned to the overnight run, which
 * records each org's own top matches in its own slice of the run row.
 */
import { and, eq, gte, inArray, isNull, or } from "drizzle-orm";
import { db } from "../db";
import { leads, radarConfigs, targetCounties, taxSaleListings, territories } from "@shared/schema";
import { computeSellerMotivationScore, type SellerMotivationInput } from "./sellerMotivationEngine";
import { clock } from "../utils/clock";
import { removeCountySuffix } from "@shared/parcel/countySuffix";
import { parcelStateOfLead } from "@shared/leads/parcelState";

interface OrgBuyBox {
  /** "STATE|county" keys, lower-cased county, upper-cased state. */
  counties: Set<string>;
  /** Upper-cased states targeted whole (radar targetCriteria.states). */
  states: Set<string>;
  minAcres: number | null;
  maxAcres: number | null;
  maxPrice: number | null;
}

export interface ListingMatch {
  listingId: number;
  apn: string;
  county: string;
  state: string;
  score: number;
  grade: string;
  /** The measured signals that scored, in the engine's words. */
  topSignals: string[];
  /** Scored signals this listing does not carry — never guessed. */
  unknownSignals: string[];
}

type FeedstockResult =
  | { ok: true; considered: number; matches: ListingMatch[] }
  | { ok: false; reason: "no_buy_box" };

const countyKey = (state: string, county: string) =>
  `${state.trim().toUpperCase()}|${removeCountySuffix(county.trim().toLowerCase())}`;

const positive = (v: string | number | null | undefined): number | null => {
  if (v == null || v === "") return null;
  const n = typeof v === "number" ? v : Number.parseFloat(v);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** The org's buy box from the criteria it already set, or null when it set none. */
async function loadOrgBuyBox(organizationId: number): Promise<OrgBuyBox | null> {
  const counties = new Set<string>();
  const states = new Set<string>();

  const targets = await db
    .select({ name: targetCounties.name, state: targetCounties.state, status: targetCounties.status })
    .from(targetCounties)
    .where(eq(targetCounties.organizationId, organizationId));
  for (const t of targets) {
    if (t.status === "paused" || t.status === "exhausted") continue;
    counties.add(countyKey(t.state, t.name));
  }

  const terr = await db
    .select({ stateCode: territories.stateCode, counties: territories.counties })
    .from(territories)
    .where(eq(territories.organizationId, organizationId));
  for (const t of terr) {
    const list = Array.isArray(t.counties) ? (t.counties as unknown[]) : [];
    for (const c of list) {
      const name =
        typeof c === "string"
          ? c
          : c && typeof c === "object" && typeof (c as { county?: unknown }).county === "string"
            ? (c as { county: string }).county
            : null;
      if (name) counties.add(countyKey(t.stateCode, name));
    }
  }

  const [radar] = await db
    .select({ targetCriteria: radarConfigs.targetCriteria })
    .from(radarConfigs)
    .where(and(eq(radarConfigs.organizationId, organizationId), eq(radarConfigs.isActive, true)))
    .limit(1);
  const criteria = radar?.targetCriteria ?? null;
  for (const s of criteria?.states ?? []) if (s.trim()) states.add(s.trim().toUpperCase());
  for (const c of criteria?.counties ?? []) {
    // A radar county is "County, ST" or "ST|County"; anything else cannot be
    // placed in a state and is not guessed into one.
    const m = /^(.+?),\s*([A-Za-z]{2})$/.exec(c.trim()) ?? null;
    const p = /^([A-Za-z]{2})\|(.+)$/.exec(c.trim()) ?? null;
    if (m) counties.add(countyKey(m[2], m[1]));
    else if (p) counties.add(countyKey(p[1], p[2]));
  }

  if (counties.size === 0 && states.size === 0) return null;
  return {
    counties,
    states,
    minAcres: positive(criteria?.minAcres ?? null),
    maxAcres: positive(criteria?.maxAcres ?? null),
    maxPrice: positive(criteria?.maxPrice ?? null),
  };
}

type ListingRow = typeof taxSaleListings.$inferSelect;

/** Motivation input from a listing's real columns; unknowns stay undefined. */
function listingMotivationInput(l: ListingRow): SellerMotivationInput {
  const assessedValue = positive(l.assessedValue) ?? undefined;
  return {
    // A tax-sale listing is a recorded delinquency: measured, not assumed.
    isTaxDelinquent: true,
    taxDelinquentYears: l.taxYearsDelinquent && l.taxYearsDelinquent.length > 0 ? l.taxYearsDelinquent.length : undefined,
    taxDelinquentAmount: positive(l.totalTaxOwed) ?? positive(l.totalAmountDue) ?? undefined,
    assessedValue,
    isOutOfState: l.ownerIsOutOfState ?? undefined,
    isCorporateOwner: l.ownerIsCorporate ?? undefined,
    isUpForTaxSale: true,
    estimatedCurrentValue: positive(l.marketValue) ?? undefined,
  };
}

const SIGNAL_LABELS: ReadonlyArray<[keyof SellerMotivationInput, string]> = [
  ["taxDelinquentYears", "years delinquent"],
  ["taxDelinquentAmount", "amount owed"],
  ["assessedValue", "assessed value"],
  ["isOutOfState", "out-of-state owner"],
  ["isCorporateOwner", "corporate owner"],
  ["ownershipYears", "ownership tenure"],
  ["hasRecentPermit", "permit activity"],
  ["countyCompetitionLevel", "county competition"],
  ["estimatedCurrentValue", "market value"],
];

function unknownSignals(input: SellerMotivationInput): string[] {
  return SIGNAL_LABELS.filter(([k]) => input[k] === undefined).map(([, label]) => label);
}

function inBuyBox(l: ListingRow, box: OrgBuyBox): boolean {
  const inGeo = box.states.has(l.state.trim().toUpperCase()) || box.counties.has(countyKey(l.state, l.county));
  if (!inGeo) return false;
  const acres = positive(l.acreage);
  // A band the listing cannot be placed in (no acreage recorded) is not met.
  if (box.minAcres !== null && (acres === null || acres < box.minAcres)) return false;
  if (box.maxAcres !== null && (acres === null || acres > box.maxAcres)) return false;
  if (box.maxPrice !== null) {
    const price = positive(l.minimumBid) ?? positive(l.openingBid) ?? positive(l.totalAmountDue);
    if (price === null || price > box.maxPrice) return false;
  }
  return true;
}

const MAX_LISTINGS_CONSIDERED = 500;

/**
 * Match the org's own available tax-sale listings against its buy box, score
 * them on measured signals, and drop the ones already among its leads.
 * Returns the matches best-first.
 */
export async function matchOrgTaxListings(organizationId: number): Promise<FeedstockResult> {
  const box = await loadOrgBuyBox(organizationId);
  if (!box) return { ok: false, reason: "no_buy_box" };

  const today = new Date(Date.UTC(clock.now().getUTCFullYear(), clock.now().getUTCMonth(), clock.now().getUTCDate()));
  const listings = await db
    .select()
    .from(taxSaleListings)
    .where(
      and(
        eq(taxSaleListings.organizationId, organizationId),
        eq(taxSaleListings.status, "available"),
        or(isNull(taxSaleListings.saleDate), gte(taxSaleListings.saleDate, today.toISOString().slice(0, 10))),
      ),
    )
    .limit(MAX_LISTINGS_CONSIDERED);

  const inBox = listings.filter((l) => inBuyBox(l, box));
  if (inBox.length === 0) return { ok: true, considered: listings.length, matches: [] };

  // Already a lead of THIS org: same state + county + APN.
  const apns = [...new Set(inBox.map((l) => l.apn))];
  const existing = await db
    .select({ apn: leads.apn, county: leads.county, state: leads.state, propertyAddress: leads.propertyAddress, notes: leads.notes })
    .from(leads)
    .where(and(eq(leads.organizationId, organizationId), inArray(leads.apn, apns)));
  const known = new Set(
    existing
      // The parcel's state: `state` is the owner's when a list gave both.
      .map((e) => ({ ...e, state: parcelStateOfLead(e) ?? e.state }))
      .filter((e) => e.apn && e.county && e.state)
      .map((e) => `${countyKey(e.state as string, e.county as string)}|${(e.apn as string).trim()}`),
  );

  const matches: ListingMatch[] = [];
  for (const l of inBox) {
    if (known.has(`${countyKey(l.state, l.county)}|${l.apn.trim()}`)) continue;
    const input = listingMotivationInput(l);
    const result = computeSellerMotivationScore(input);
    matches.push({
      listingId: l.id,
      apn: l.apn,
      county: l.county,
      state: l.state,
      score: result.score,
      grade: result.grade,
      topSignals: result.topSignals.slice(0, 3),
      unknownSignals: unknownSignals(input),
    });
  }
  matches.sort((a, b) => b.score - a.score);
  return { ok: true, considered: listings.length, matches };
}
