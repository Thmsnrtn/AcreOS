/**
 * County Supply Board — domain service (founder-only).
 *
 * The board is a view + workflow layer over the dossier packs: the scored
 * records in countySupplyScores.ts rank every dossiered county by
 * usability; this service owns ranking/filtering, basket quotes, licence
 * derivation, and the onboard workflow.
 *
 * Onboard discipline (design, 2026-12-03):
 *   - Signatures and ANY spend are founder-reserved. Staging such a county
 *     opens an FD5 decision card (decisionsInboxService.createDirectDecisionCard)
 *     and the licence is recorded only after the card reads approved —
 *     the card is the ask; nothing here signs, pays, or sends.
 *   - A $0, no-agreement county needs no card: the founder's own click on
 *     the board (or a confirmed Atlas tool call) is the founder action.
 *   - Recorded licence terms are written onto county_gis_endpoints — the
 *     licence gate's own columns (migration 0120) — so the limits users
 *     hit are enforced by the existing gate (parcel lookup serves only
 *     isActive endpoints; the ownership pipeline stores only what
 *     `redistributable` allows). No parallel enforcement lives here.
 */

import { and, eq } from "drizzle-orm";
import { db } from "../../db";
import { countyGisEndpoints, countySupplyOnboards, decisionsInboxItems, founderAudit } from "@shared/schema";
import type { CountySupplyOnboard } from "@shared/schema";
import { clock } from "../../utils/clock";
import { logger } from "../../utils/logger";
import { unscopedForPlatformOps } from "../../utils/orgScopedDb";
import { decisionsInboxService } from "../decisionsInbox";
import { normalizeCountyName } from "../landData/ownedParcelStore";
import {
  COUNTY_SUPPLY_SCORES,
  type CountyClassPosture,
  type CountySupplyRecord,
} from "./countySupplyScores";

// ── Keys and lookup ──────────────────────────────────────────────────────

/** Stable board key for a county: "ST:normalized-name". */
export function countySupplyKey(state: string, county: string): string {
  return `${state.toUpperCase()}:${normalizeCountyName(county)}`;
}

export function findCountyRecord(state: string, county: string): CountySupplyRecord | null {
  const key = countySupplyKey(state, county);
  return COUNTY_SUPPLY_SCORES.find((r) => countySupplyKey(r.state, r.county) === key) ?? null;
}

export function findCountyRecordByKey(key: string): CountySupplyRecord | null {
  const [state, ...rest] = key.split(":");
  if (!state || rest.length === 0) return null;
  return findCountyRecord(state, rest.join(":"));
}

// ── Ranking ──────────────────────────────────────────────────────────────

export interface CountySupplyFilters {
  state?: string;
  tier?: number;
  /** Require this class to be at least permitted_with_conditions. */
  classCoverage?: "internal" | "display" | "redistribution" | "resale" | "lookup";
  search?: string;
  limit?: number;
  offset?: number;
}

export interface RankedBoard {
  rows: CountySupplyRecord[];
  total: number;
  tierCounts: Record<string, number>;
}

const GRANTED: ReadonlySet<CountyClassPosture> = new Set(["permitted", "permitted_with_conditions"]);

/**
 * Board order: most usable first — tier ascending, then score, then
 * parcels at stake (coverage value among equals), then name. The scoring
 * record's own ranking rule (§4 of the scoring pass).
 */
export function compareCountySupply(a: CountySupplyRecord, b: CountySupplyRecord): number {
  if (a.tier !== b.tier) return a.tier - b.tier;
  if (a.score !== b.score) return b.score - a.score;
  const pa = a.parcels ?? 0;
  const pb = b.parcels ?? 0;
  if (pa !== pb) return pb - pa;
  const byCounty = a.county.localeCompare(b.county);
  if (byCounty !== 0) return byCounty;
  return a.state.localeCompare(b.state);
}

export function rankCounties(
  records: readonly CountySupplyRecord[],
  filters: CountySupplyFilters,
): RankedBoard {
  const tierCounts: Record<string, number> = { "1": 0, "2": 0, "3": 0, "4": 0, "5": 0 };
  for (const r of records) tierCounts[String(r.tier)] = (tierCounts[String(r.tier)] ?? 0) + 1;

  const search = filters.search?.trim().toLowerCase() ?? "";
  const filtered = records.filter((r) => {
    if (filters.state && r.state !== filters.state.toUpperCase()) return false;
    if (filters.tier != null && r.tier !== filters.tier) return false;
    if (filters.classCoverage && !GRANTED.has(r.classes[filters.classCoverage])) return false;
    if (search && !`${r.county} ${r.state}`.toLowerCase().includes(search)) return false;
    return true;
  });
  const sorted = [...filtered].sort(compareCountySupply);
  const offset = Math.max(0, filters.offset ?? 0);
  const limit = Math.min(500, Math.max(1, filters.limit ?? 100));
  return { rows: sorted.slice(offset, offset + limit), total: sorted.length, tierCounts };
}

export function boardPage(filters: CountySupplyFilters): RankedBoard {
  return rankCounties(COUNTY_SUPPLY_SCORES, filters);
}

/** Distinct states present in the scored corpus, for the filter control. */
export function boardStates(): string[] {
  return [...new Set(COUNTY_SUPPLY_SCORES.map((r) => r.state))].sort();
}

// ── Basket quote ─────────────────────────────────────────────────────────

export interface BasketQuote {
  keys: string[];
  /** Sum of verified flat prices (per-year counted at first-year value). */
  totalUsd: number;
  /** Counties in the basket whose price is not a verified flat figure. */
  unpricedCount: number;
  agreementsRequired: number;
  /** Parcels summed over counties whose pack states a count. */
  parcelsKnown: number;
  /** Counties in the basket with no pack-stated parcel count. */
  parcelsUnknownCount: number;
  missingKeys: string[];
}

const FLAT_PRICE_KINDS: ReadonlySet<string> = new Set(["one-time", "per-year", "per-request", "none"]);

export function quoteBasket(records: readonly CountySupplyRecord[], keys: readonly string[]): BasketQuote {
  const byKey = new Map(records.map((r) => [countySupplyKey(r.state, r.county), r]));
  let totalUsd = 0;
  let unpricedCount = 0;
  let agreementsRequired = 0;
  let parcelsKnown = 0;
  let parcelsUnknownCount = 0;
  const missingKeys: string[] = [];
  for (const rawKey of keys) {
    const sep = rawKey.indexOf(":");
    const rec =
      sep > 0 ? byKey.get(countySupplyKey(rawKey.slice(0, sep), rawKey.slice(sep + 1))) : undefined;
    if (!rec) {
      missingKeys.push(rawKey);
      continue;
    }
    if (rec.priceUsd != null && rec.priceKind != null && FLAT_PRICE_KINDS.has(rec.priceKind)) {
      totalUsd += rec.priceUsd;
    } else {
      unpricedCount += 1;
    }
    if (rec.agreementRequired) agreementsRequired += 1;
    if (rec.parcels != null) parcelsKnown += rec.parcels;
    else parcelsUnknownCount += 1;
  }
  return {
    keys: [...keys],
    totalUsd: Math.round(totalUsd * 100) / 100,
    unpricedCount,
    agreementsRequired,
    parcelsKnown,
    parcelsUnknownCount,
    missingKeys,
  };
}

// ── Licence derivation ───────────────────────────────────────────────────

export interface CountyLicenceTerms {
  classes: CountySupplyRecord["classes"];
  /** The licence's own ceiling: what users may do with this county. */
  liveLookupAllowed: boolean;
  storeCopyAllowed: boolean;
  attributionRequired: boolean;
  /** Owner names ride along only when the grant's scope includes them. */
  ownerNames: "included" | "excluded" | "unknown";
  form: string;
  priceUsd: number | null;
  priceKind: string | null;
  agreementRequired: boolean;
  scopeNote: string;
  sourcePack: string;
}

const LIVE_FORMS: ReadonlySet<string> = new Set(["live-service"]);

/**
 * Derive the licence terms a completed onboard records for a county.
 * Conservative by construction: a use the dossier does not grant stays
 * off, a static/viewer form never becomes a live lookup, and scope-note
 * owner-name exclusions are honoured.
 */
export function deriveLicenceTerms(record: CountySupplyRecord): CountyLicenceTerms {
  const note = record.scopeNote.toLowerCase();
  // Only an explicit scope-note exclusion is evidence; anything else is
  // honestly unknown rather than assumed included.
  const ownerNames: CountyLicenceTerms["ownerNames"] =
    /owner names are not|no owner names|without owner names/.test(note) ? "excluded" : "unknown";
  return {
    classes: record.classes,
    liveLookupAllowed: LIVE_FORMS.has(record.dataForm) && GRANTED.has(record.classes.lookup),
    storeCopyAllowed: GRANTED.has(record.classes.redistribution),
    attributionRequired: record.friction === "attribution" || /attribution|credit/.test(note),
    ownerNames,
    form: record.dataForm,
    priceUsd: record.priceUsd,
    priceKind: record.priceKind,
    agreementRequired: record.agreementRequired,
    scopeNote: record.scopeNote,
    sourcePack: record.sourcePack,
  };
}

/** The county_gis_endpoints licence columns a recording writes. */
export interface EndpointLicenceWrite {
  license: string;
  attribution: string | null;
  redistributable: "yes" | "attribution" | "no" | "review-required";
  activate: boolean;
}

/**
 * Map recorded terms onto the licence gate's own columns (migration 0120).
 * `redistributable` is the pipeline's storing posture: only a granted
 * Redistribution class may store, and conditional grants store under the
 * attribution posture (the conservative cacheable one). `activate` flips
 * isActive — the live-lookup gate — only when the licence grants live
 * lookup on a live-service form.
 */
export function endpointLicenceWrite(terms: CountyLicenceTerms): EndpointLicenceWrite {
  const redistribution = terms.classes.redistribution;
  const redistributable: EndpointLicenceWrite["redistributable"] =
    redistribution === "permitted"
      ? terms.attributionRequired
        ? "attribution"
        : "yes"
      : redistribution === "permitted_with_conditions"
        ? "attribution"
        : redistribution === "prohibited"
          ? "no"
          : "review-required";
  return {
    license: "county-tos",
    attribution: terms.attributionRequired ? `Source: county GIS (see ${terms.sourcePack})` : null,
    redistributable,
    activate: terms.liveLookupAllowed,
  };
}

/**
 * Founder-reserved steps: a signature (agreement) or any spend at all
 * routes through an FD5 decision card. $0 + no agreement needs no card —
 * the founder's board click is itself the founder action.
 */
export function needsFounderCard(record: CountySupplyRecord): boolean {
  return record.agreementRequired || (record.priceUsd != null && record.priceUsd > 0);
}

// ── Onboard workflow (DB) ────────────────────────────────────────────────
// Stages: staged → awaiting_founder (FD5 card open) → live; declined is
// terminal (founder rejected the card / abandoned the onboard).

async function getOnboard(state: string, county: string): Promise<CountySupplyOnboard | null> {
  const [row] = await db
    .select()
    .from(countySupplyOnboards)
    .where(and(eq(countySupplyOnboards.state, state.toUpperCase()), eq(countySupplyOnboards.county, county)))
    .limit(1);
  return row ?? null;
}

export async function listOnboards(): Promise<CountySupplyOnboard[]> {
  return db.select().from(countySupplyOnboards);
}

export interface StageOutcome {
  onboard: CountySupplyOnboard;
  cardCreated: boolean;
  cardItemId: number | null;
}

/**
 * Stage a county's onboarding. Counties carrying a founder-reserved step
 * (signature / spend) open an FD5 decision card and wait at
 * `awaiting_founder`; all others record their licence and go live in the
 * same call. Idempotent per county.
 */
export async function stageOnboard(state: string, county: string, actor: string): Promise<StageOutcome> {
  const record = findCountyRecord(state, county);
  if (!record) throw new Error(`No scored county record for ${county}, ${state}`);

  const existing = await getOnboard(record.state, record.county);
  if (existing && existing.stage === "live") {
    return { onboard: existing, cardCreated: false, cardItemId: existing.decisionItemId ?? null };
  }

  const [row] = await db
    .insert(countySupplyOnboards)
    .values({
      state: record.state,
      county: record.county,
      tier: record.tier,
      score: record.score,
      stage: "staged",
    })
    .onConflictDoUpdate({
      target: [countySupplyOnboards.state, countySupplyOnboards.county],
      set: { tier: record.tier, score: record.score, updatedAt: clock.now() },
    })
    .returning();

  if (!needsFounderCard(record)) {
    const live = await recordLicenceAndGoLive(row.id, actor);
    return { onboard: live, cardCreated: false, cardItemId: null };
  }

  const priceText =
    record.priceUsd != null ? `$${record.priceUsd.toLocaleString("en-US")}${record.priceKind === "per-year" ? "/yr" : ""}` : "price not quoted in the pack";
  const card = await decisionsInboxService.createDirectDecisionCard({
    itemType: "county_supply_onboard",
    riskLevel: record.agreementRequired ? "high" : "medium",
    urgencyScore: 40,
    sophieAnalysis:
      `County Supply Board onboard: ${record.county} County, ${record.state} (Tier ${record.tier}, score ${record.score}). ` +
      `${record.agreementRequired ? "Requires a signed agreement. " : ""}Price: ${priceText}. ` +
      `Approving records the dossier's licence terms as the enforced ceiling for this county; it does not sign or pay — those stay founder-handled outside the platform.`,
    recommendedAction: `Approve onboarding ${record.county} County, ${record.state} on the dossier's recorded terms.`,
    recommendedActionLabel: "Approve county onboard",
    subject: `county-supply-onboard:${countySupplyKey(record.state, record.county)}`,
    options: [
      { key: "approve", label: "Approve onboard" },
      { key: "decline", label: "Decline" },
    ],
  });

  const [updated] = await db
    .update(countySupplyOnboards)
    .set({
      stage: "awaiting_founder",
      decisionItemId: card.itemId ?? row.decisionItemId ?? null,
      updatedAt: clock.now(),
    })
    .where(eq(countySupplyOnboards.id, row.id))
    .returning();
  return { onboard: updated, cardCreated: card.created, cardItemId: card.itemId ?? null };
}

/**
 * Record the licence terms and flip the county live. Whether a founder
 * ruling is required is RE-DERIVED here from the county's own posture
 * (needsFounderCard) — never trusted to the onboard row's card pointer:
 * stageOnboard inserts the row with a null pointer BEFORE its FD5 card
 * exists, so a card-creation failure in that window would otherwise let
 * a signature/spend county record with no ruling at all. When a card is
 * required it must be attached AND read approved (and not declined)
 * before anything is recorded — the rail is enforced here, fail closed,
 * not trusted to the caller. The recording writes the terms onto every
 * matching county_gis_endpoints row (the licence gate's columns) and
 * keeps the audit copy on the onboard row.
 */
export async function recordLicenceAndGoLive(onboardId: number, actor: string): Promise<CountySupplyOnboard> {
  const [onboard] = await db.select().from(countySupplyOnboards).where(eq(countySupplyOnboards.id, onboardId)).limit(1);
  if (!onboard) throw new Error(`No county supply onboard #${onboardId}`);
  if (onboard.stage === "live") return onboard;

  const record = findCountyRecord(onboard.state, onboard.county);
  if (!record) throw new Error(`No scored county record for ${onboard.county}, ${onboard.state}`);

  if (needsFounderCard(record)) {
    if (onboard.decisionItemId == null) {
      throw new Error(
        `Onboard #${onboardId} (${onboard.county}, ${onboard.state}) requires a founder decision card ` +
          `(signature/spend) but none is attached — refusing to record the licence`,
      );
    }
    // The card is founder-global (organizationId null by design — a direct
    // decision card), so the read is a sanctioned platform-ops access.
    const [card] = await unscopedForPlatformOps(
      "county supply onboard: reading the founder-global FD5 decision card by id",
    )
      .select()
      .from(decisionsInboxItems)
      .where(eq(decisionsInboxItems.id, onboard.decisionItemId))
      .limit(1);
    if (!card) throw new Error(`Decision card #${onboard.decisionItemId} not found`);
    if (card.status !== "approved" || (card.founderOverrideAction ?? "").includes("option:decline")) {
      throw new Error(`Decision card #${onboard.decisionItemId} is not approved (status: ${card.status})`);
    }
  }

  const terms = deriveLicenceTerms(record);
  const write = endpointLicenceWrite(terms);

  const endpoints = await db
    .select()
    .from(countyGisEndpoints)
    .where(eq(countyGisEndpoints.state, onboard.state));
  const matching = endpoints.filter(
    (e) => normalizeCountyName(e.county) === normalizeCountyName(onboard.county),
  );
  let endpointsUpdated = 0;
  for (const ep of matching) {
    await db
      .update(countyGisEndpoints)
      .set({
        license: write.license,
        attribution: write.attribution ?? ep.attribution,
        redistributable: write.redistributable,
        reviewedAt: clock.now(),
        reviewedBy: actor,
        ...(write.activate ? { isActive: true } : {}),
        updatedAt: clock.now(),
      })
      .where(eq(countyGisEndpoints.id, ep.id));
    endpointsUpdated += 1;
  }

  const [updated] = await db
    .update(countySupplyOnboards)
    .set({
      stage: "live",
      licenceTerms: terms as unknown as Record<string, unknown>,
      endpointsUpdated,
      recordedBy: actor,
      recordedAt: clock.now(),
      updatedAt: clock.now(),
    })
    .where(eq(countySupplyOnboards.id, onboardId))
    .returning();

  await db.insert(founderAudit).values({
    founderId: actor,
    area: "county-supply",
    action: "county_onboarded",
    targetType: "county",
    targetId: countySupplyKey(onboard.state, onboard.county),
    after: { terms, endpointsUpdated },
    note: `Licence recorded from ${record.sourcePack}; ${endpointsUpdated} endpoint row(s) updated.`,
  });
  logger.info("[countySupply] county onboarded", {
    metadata: { state: onboard.state, county: onboard.county, endpointsUpdated },
  });
  return updated;
}
