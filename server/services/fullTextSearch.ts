/**
 * T4 — Full-Text Search Service (PostgreSQL tsvector)
 *
 * Provides ranked, cross-entity search across leads, properties, and deals
 * using Postgres's built-in full-text search engine.
 *
 * The migration adds GIN-indexed tsvector columns to each table. Until the
 * migration runs, this service falls back to ILIKE matching so it degrades
 * gracefully.
 *
 * Search priority:
 *   1. leads      — firstName, lastName, email, phone, address, notes
 *   2. properties — address, apn, city, state, notes
 *   3. deals      — title, propertyAddress, notes
 *
 * Phase 3 Week 14 (Anaïs §2):
 *   • Accent folding via unaccent() — "cafe" matches "café" etc.
 *     Migration 0050 enables the extension and the IMMUTABLE wrapper
 *     public.acreos_unaccent_immutable() (same dictionary; unaccent() itself
 *     is STABLE and cannot appear in an index).
 *
 * INDEXES (data audit D-3, migration 0325): the leads and properties WHERE
 * documents below are EXACTLY the expressions of leads_search_fts_idx and
 * properties_search_fts_idx. The planner uses an expression index only for an
 * identical expression, so editing a document here without a new migration
 * silently turns the search back into a scan of the org's rows — the
 * built-schema check tests/db/skipAllowlistAndSearchIndexesOnBuiltSchema.ts goes red
 * on that. (The 0010 'english' indexes never matched these queries, and the
 * properties/deals ones never existed: they named columns that do not exist.)
 * The deals document spans a JOIN (properties.address), so no single-table
 * expression index can serve it; deals narrow by organization_id first.
 *   • Phone normalization — query digits-only against `phone_normalized`
 *     so "555-123-4567" matches "5551234567", "(555) 123-4567", etc.
 *     Migration 0051 adds the generated column + trigram index.
 */

import { db } from "../db";
import { logger } from "../utils/logger";
import { sql, type SQLWrapper } from "drizzle-orm";
import { leads, properties, deals } from "@shared/schema";
import { eq } from "drizzle-orm";
import { liveDealAs, liveProperty } from "../storage/liveBook";
import { inLeadScope, type AssignedLeadScope } from "../storage/leadScope";
import { apnKeySql, apnMatches, apnSearchKey } from "@shared/parcel/apnSearch";

export interface SearchResult {
  type: "lead" | "property" | "deal";
  id: number;
  title: string;
  subtitle: string;
  rank: number;
  url: string;
}

/**
 * Strip non-digits. Used to detect phone-shaped queries and to
 * normalize them before matching against `phone_normalized`.
 */
export function digitsOnly(input: string): string {
  return input.replace(/\D+/g, "");
}

/**
 * Heuristic: "looks like a phone number" if it has at least 7 digits
 * after stripping. We avoid false-positives on APNs (which are also
 * digit-heavy) by also requiring the input contain at least one
 * phone-conventional separator OR be ≥10 digits long.
 */
export function isPhoneShaped(input: string): boolean {
  const digits = digitsOnly(input);
  if (digits.length < 7) return false;
  if (digits.length >= 10) return true;
  return /[-(). ]/.test(input);
}

/** The assigned-only narrowing (storage/leadScope.ts) as this file's raw SQL; empty for everyone else. */
const andInLeadScope = (scope: AssignedLeadScope | undefined) =>
  scope ? sql`AND ${inLeadScope(scope)}` : sql``;
/**
 * Added to the text rank. A whole-number match comes first, so the parcel itself
 * is never cut by the row limit. The start of a number is an ordinary match:
 * "5550" also begins street addresses, and must not push them down.
 */
const apnRank = (column: SQLWrapper, key: string | null) =>
  key === null
    ? sql``
    : sql`+ CASE WHEN ${apnKeySql(column)} = ${key} THEN 2 WHEN ${apnMatches(column, key)} THEN 0.05 ELSE 0 END`;

export const fullTextSearch = {
  /**
   * Search across all entity types for an org.
   * Returns up to `limit` results sorted by relevance rank.
   * `leadScope` narrows the lead results to one team member's assigned leads.
   */
  async search(
    orgId: number,
    query: string,
    limit = 20,
    leadScope?: AssignedLeadScope
  ): Promise<SearchResult[]> {
    if (!query || query.trim().length < 2) return [];

    const q = query.trim();

    // Build tsquery — AND of every word as a prefix, e.g. "john sm" →
    // "john:* & sm:*". Each word keeps its letters and digits in ANY script
    // and a word left empty is DROPPED: stripping to ASCII turned "Smith -
    // Lot 4" into "Smith:* & :* & Lot:* & 4:*" and "Muñoz" into "Mu:* & oz"
    // — a tsquery syntax error, so every such search fell to the fallback,
    // which then failed too (DEFECT-0151).
    const words = q
      .split(/\s+/)
      .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ""))
      .filter((w) => w.length > 0);
    if (words.length === 0) return [];
    const tsQuery = words.map((w) => `${w}:*`).join(" & ");

    const results: SearchResult[] = [];
    const phoneShape = isPhoneShaped(q);
    const phoneDigits = phoneShape ? digitsOnly(q) : "";
    // The tsquery cannot match a printed APN: "123-45-678" is one word here and
    // three tokens in the index. It is compared on its letters and digits.
    const apnKey = apnSearchKey(q);

    try {
      // ── Leads ──────────────────────────────────────────────────────────
      // unaccent() normalizes both the query and the indexed text so
      // "Anais" matches "Anaïs". We OR in a phone_normalized trigram
      // match when the query looks phone-shaped so digits-only queries
      // still find leads regardless of how the phone was stored.
      const leadRows = await db.execute<any>(sql`
        SELECT
          id,
          first_name AS "firstName",
          last_name AS "lastName",
          email,
          phone,
          address,
          apn,
          ts_rank(
            to_tsvector('simple', unaccent(
              coalesce(first_name,'') || ' ' ||
              coalesce(last_name,'') || ' ' ||
              coalesce(email,'') || ' ' ||
              coalesce(phone,'') || ' ' ||
              coalesce(address,'')
            )),
            to_tsquery('simple', unaccent(${tsQuery}))
          ) ${apnRank(leads.apn, apnKey)} AS rank
        FROM leads
        WHERE
          organization_id = ${orgId}
          AND deleted_at IS NULL
          ${andInLeadScope(leadScope)}
          AND (
            to_tsvector('simple', public.acreos_unaccent_immutable(
              coalesce(first_name,'') || ' ' ||
              coalesce(last_name,'') || ' ' ||
              coalesce(email,'') || ' ' ||
              coalesce(address,'')
            )) @@ to_tsquery('simple', unaccent(${tsQuery}))
            ${phoneShape && phoneDigits.length >= 7
              ? sql`OR phone_normalized LIKE ${'%' + phoneDigits + '%'}`
              : sql``}
            ${apnKey ? sql`OR ${apnMatches(leads.apn, apnKey)}` : sql``}
          )
        ORDER BY rank DESC
        LIMIT ${Math.ceil(limit / 2)}
      `);

      for (const row of leadRows?.rows ?? []) {
        results.push({
          type: "lead",
          id: row.id,
          title: [row.firstName, row.lastName].filter(Boolean).join(" ") || "Unknown",
          subtitle: apnKey && row.apn ? `APN: ${row.apn}` : row.email || row.phone || row.address || "",
          rank: parseFloat(row.rank ?? "0"),
          url: `/leads?id=${row.id}`,
        });
      }

      // ── Properties ─────────────────────────────────────────────────────
      const propRows = await db.execute<any>(sql`
        SELECT
          id,
          address,
          apn,
          city,
          state,
          ts_rank(
            to_tsvector('simple', unaccent(
              coalesce(address,'') || ' ' ||
              coalesce(apn,'') || ' ' ||
              coalesce(city,'') || ' ' ||
              coalesce(state,'')
            )),
            to_tsquery('simple', unaccent(${tsQuery}))
          ) ${apnRank(properties.apn, apnKey)} AS rank
        FROM properties
        WHERE
          organization_id = ${orgId}
          AND ${liveProperty()}
          AND (to_tsvector('simple', public.acreos_unaccent_immutable(
            coalesce(address,'') || ' ' ||
            coalesce(apn,'') || ' ' ||
            coalesce(city,'') || ' ' ||
            coalesce(state,'')
          )) @@ to_tsquery('simple', unaccent(${tsQuery}))
            ${apnKey ? sql`OR ${apnMatches(properties.apn, apnKey)}` : sql``})
        ORDER BY rank DESC
        LIMIT ${Math.ceil(limit / 3)}
      `);

      for (const row of propRows?.rows ?? []) {
        results.push({
          type: "property",
          id: row.id,
          title: row.address || `APN: ${row.apn}` || `Property #${row.id}`,
          subtitle: [row.city, row.state, apnKey && row.address ? `APN: ${row.apn}` : null].filter(Boolean).join(", "),
          rank: parseFloat(row.rank ?? "0"),
          url: `/properties?id=${row.id}`,
        });
      }

      // ── Deals ──────────────────────────────────────────────────────────
      // The `deals` table doesn't carry a denormalized title or address;
      // we search notes + escrow_number + title_company and join through
      // properties for the property text. Limited to the most discriminating
      // free-text columns to keep the GIN index hit small.
      const dealRows = await db.execute<any>(sql`
        SELECT
          d.id,
          d.status,
          d.escrow_number AS "escrowNumber",
          p.address AS "propertyAddress",
          ts_rank(
            to_tsvector('simple', unaccent(
              coalesce(d.notes,'') || ' ' ||
              coalesce(d.title_company,'') || ' ' ||
              coalesce(d.escrow_number,'') || ' ' ||
              coalesce(p.address,'')
            )),
            to_tsquery('simple', unaccent(${tsQuery}))
          ) AS rank
        FROM deals d
        -- Same-org on the join (tenancy audit TEN-3): another organization's
        -- address is never searched or returned.
        LEFT JOIN properties p ON p.id = d.property_id AND p.organization_id = d.organization_id
        WHERE
          d.organization_id = ${orgId}
          AND ${liveDealAs("d")}
          AND to_tsvector('simple', unaccent(
            coalesce(d.notes,'') || ' ' ||
            coalesce(d.title_company,'') || ' ' ||
            coalesce(d.escrow_number,'') || ' ' ||
            coalesce(p.address,'')
          )) @@ to_tsquery('simple', unaccent(${tsQuery}))
        ORDER BY rank DESC
        LIMIT ${Math.ceil(limit / 3)}
      `);

      for (const row of dealRows?.rows ?? []) {
        results.push({
          type: "deal",
          id: row.id,
          title: row.propertyAddress || row.escrowNumber || `Deal #${row.id}`,
          subtitle: row.status || "",
          rank: parseFloat(row.rank ?? "0"),
          url: `/deals?id=${row.id}`,
        });
      }
    } catch (err: any) {
      // GIN indexes exist (migration 0010); fall back to ILIKE on unexpected error
      logger.warn("[fullTextSearch] tsvector search failed; using ILIKE fallback", {
        organizationId: orgId,
        error: err instanceof Error ? err.message : String(err),
      });
      return fullTextSearch.fallbackSearch(orgId, q, limit, leadScope);
    }

    // Sort by rank descending, deduplicate by type+id
    results.sort((a, b) => b.rank - a.rank);
    return results.slice(0, limit);
  },

  /**
   * ILIKE fallback — used when a GIN-indexed tsvector query fails unexpectedly.
   */
  async fallbackSearch(
    orgId: number,
    query: string,
    limit = 20,
    leadScope?: AssignedLeadScope
  ): Promise<SearchResult[]> {
    const pattern = `%${query}%`;
    const apnKey = apnSearchKey(query);
    const results: SearchResult[] = [];

    // The columns are snake_case. This queried "firstName" / "organizationId"
    // — columns that do not exist — so every fallback threw into a silent
    // catch and returned nothing (DEFECT-0151). A failure now propagates:
    // "search failed" is not "no results".
    const leadRows = await db.execute<any>(sql`
      SELECT id, first_name AS "firstName", last_name AS "lastName", email, phone, address, apn
      FROM leads
      WHERE organization_id = ${orgId}
        AND deleted_at IS NULL
        ${andInLeadScope(leadScope)}
        AND (
          first_name ILIKE ${pattern} OR
          last_name ILIKE ${pattern} OR
          email ILIKE ${pattern} OR
          phone ILIKE ${pattern} OR
          address ILIKE ${pattern}
          ${apnKey ? sql`OR ${apnMatches(leads.apn, apnKey)}` : sql``}
        )
      LIMIT ${Math.ceil(limit / 2)}
    `);

    for (const row of leadRows?.rows ?? []) {
      results.push({
        type: "lead",
        id: row.id,
        title: [row.firstName, row.lastName].filter(Boolean).join(" ") || "Unknown",
        subtitle: apnKey && row.apn ? `APN: ${row.apn}` : row.email || row.phone || "",
        rank: 0.5,
        url: `/leads?id=${row.id}`,
      });
    }

    const propRows = await db.execute<any>(sql`
      SELECT id, address, apn, city, state
      FROM properties
      WHERE organization_id = ${orgId}
        AND ${liveProperty()}
        AND (address ILIKE ${pattern} OR apn ILIKE ${pattern} OR city ILIKE ${pattern}
          ${apnKey ? sql`OR ${apnMatches(properties.apn, apnKey)}` : sql``})
      LIMIT ${Math.ceil(limit / 3)}
    `);

    for (const row of propRows?.rows ?? []) {
      results.push({
        type: "property",
        id: row.id,
        title: row.address || `APN: ${row.apn}`,
        subtitle: [row.city, row.state].filter(Boolean).join(", "),
        rank: 0.4,
        url: `/properties?id=${row.id}`,
      });
    }

    return results.slice(0, limit);
  },
};
