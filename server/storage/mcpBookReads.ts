/**
 * Whole-book reads behind the two MCP servers (DEFECT-0171).
 *
 * `server/mcp/index.ts` (the /mcp endpoint) and `server/mcp-server.ts` (the
 * legacy JSON tool runner) loaded storage.getLeads / getProperties /
 * getDeals / getNotes, capped at the newest 5000 rows. They filtered and
 * counted in JS and answered an external caller as if that slice were the
 * book. "Found 3 of 3 matching properties" counted only what the cap kept.
 * The portfolio summary stated "total: 5000" and summed pipeline value,
 * closed revenue and note cash flow over the newest slice.
 *
 * Each read here answers the same question over every row, with the capped
 * getter's own predicate:
 *   - leads not soft-deleted;
 *   - properties whose status is not 'deleted';
 *   - deals not administrative;
 *   - notes of any status.
 *
 * The tools' state and county matches are JS case-folding
 * (`toUpperCase` / `toLowerCase`), and that stays the rule. SQL only narrows
 * the rows to a SUPERSET of the matches, and the exact JS rule decides. SQL's
 * upper()/lower() and JS's case-folding are only guaranteed to agree on
 * ASCII, so a value holding any other character is passed through to the JS
 * rule rather than judged by SQL (the same treatment as `paxLeadList.ts`).
 *
 * Lists come back newest first (created, then id), the capped list's order,
 * and never longer than LIST_READ_CAP, the most a list ever returned.
 */
import { and, asc, count, desc, eq, gt, isNull, ne, notInArray, sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import { deals, leads, properties, type Deal, type Lead, type Property } from "@shared/schema";
import { ACTIVE_DEAL_STATUSES, ADMINISTRATIVE_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import { dealValueCentsSql } from "./dealValueSql";
import { LIST_READ_CAP } from "./listCap";
import { readAllPages, WHOLE_BOOK_PAGE } from "./wholeBookReads";

const NON_ASCII = "[^ -~]";
const isAscii = (s: string) => /^[ -~]*$/.test(s);

/** A tool's row limit: whole rows, never negative, never past the capped list's own bound. */
export function mcpRowLimit(limit: unknown, fallback: number): number {
  const n = Math.floor(Number(limit ?? fallback));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(n, LIST_READ_CAP);
}

const newestFirst = (a: { createdAt: Date | null; id: number }, b: { createdAt: Date | null; id: number }) => {
  const t = (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);
  return t !== 0 ? t : b.id - a.id;
};

export interface McpSearch<T> {
  rows: T[];
  /** Every row in the book that matches, not just the ones listed. */
  matching: number;
}

// ── search_properties (/mcp) ────────────────────────────────────────────────

export interface McpPropertyFilter {
  state?: string;
  county?: string;
  status?: string;
}

/** The tool's exact rule, unchanged from the capped version. */
function propertyMatches(p: Property, f: McpPropertyFilter): boolean {
  if (f.state && p.state?.toUpperCase() !== f.state.toUpperCase()) return false;
  if (f.county && !p.county?.toLowerCase().includes(f.county.toLowerCase())) return false;
  if (f.status && p.status !== f.status) return false;
  return true;
}

export async function searchPropertiesForMcp(
  orgId: number,
  f: McpPropertyFilter,
  limit: number,
): Promise<McpSearch<Property>> {
  const where: SQL[] = [eq(properties.organizationId, orgId), ne(properties.status, "deleted")];
  if (f.status) where.push(eq(properties.status, f.status));

  if (!f.state && !f.county) {
    const [{ n }] = await db.select({ n: count() }).from(properties).where(and(...where));
    const rows =
      limit > 0
        ? await db
            .select()
            .from(properties)
            .where(and(...where))
            .orderBy(desc(properties.createdAt), desc(properties.id))
            .limit(limit)
        : [];
    return { rows, matching: Number(n) };
  }

  if (f.state && isAscii(f.state)) {
    where.push(sql`(upper(${properties.state}) = upper(${f.state}) OR ${properties.state} ~ ${NON_ASCII})`);
  }
  if (f.county && isAscii(f.county)) {
    where.push(
      sql`(strpos(lower(${properties.county}), lower(${f.county})) > 0 OR ${properties.county} ~ ${NON_ASCII})`,
    );
  }
  const candidates = await readAllPages("properties", (afterId) =>
    db
      .select()
      .from(properties)
      .where(and(...where, gt(properties.id, afterId)))
      .orderBy(asc(properties.id))
      .limit(WHOLE_BOOK_PAGE),
  );
  const matched = candidates.filter((p) => propertyMatches(p, f)).sort(newestFirst);
  return { rows: matched.slice(0, limit), matching: matched.length };
}

// ── search_leads (/mcp) ─────────────────────────────────────────────────────

export interface McpLeadFilter {
  state?: string;
  /** Matched against the lead's ADDRESS, as the tool always has. */
  county?: string;
  minScore?: number;
  status?: string;
}

function leadMatches(l: Lead, f: McpLeadFilter): boolean {
  if (f.state && l.state?.toUpperCase() !== f.state.toUpperCase()) return false;
  if (f.county && !l.address?.toLowerCase().includes(f.county.toLowerCase())) return false;
  if (f.minScore !== undefined && (l.score ?? 0) < f.minScore) return false;
  if (f.status && l.status !== f.status) return false;
  return true;
}

export async function searchLeadsForMcp(orgId: number, f: McpLeadFilter, limit: number): Promise<McpSearch<Lead>> {
  const where: SQL[] = [eq(leads.organizationId, orgId)];
  if (f.status) where.push(eq(leads.status, f.status));
  if (f.minScore !== undefined) where.push(sql`coalesce(${leads.score}, 0) >= ${f.minScore}`);

  if (!f.state && !f.county) {
    const [{ n }] = await db.select({ n: count() }).from(leads).where(and(...where, isNull(leads.deletedAt)));
    const rows =
      limit > 0
        ? await db
            .select()
            .from(leads)
            .where(and(...where, isNull(leads.deletedAt)))
            .orderBy(desc(leads.createdAt), desc(leads.id))
            .limit(limit)
        : [];
    return { rows, matching: Number(n) };
  }

  if (f.state && isAscii(f.state)) {
    where.push(sql`(upper(${leads.state}) = upper(${f.state}) OR ${leads.state} ~ ${NON_ASCII})`);
  }
  if (f.county && isAscii(f.county)) {
    where.push(sql`(strpos(lower(${leads.address}), lower(${f.county})) > 0 OR ${leads.address} ~ ${NON_ASCII})`);
  }
  const candidates = await readAllPages("leads", (afterId) =>
    db
      .select()
      .from(leads)
      .where(and(...where, isNull(leads.deletedAt), gt(leads.id, afterId)))
      .orderBy(asc(leads.id))
      .limit(WHOLE_BOOK_PAGE),
  );
  const matched = candidates.filter((l) => leadMatches(l, f)).sort(newestFirst);
  return { rows: matched.slice(0, limit), matching: matched.length };
}

// ── get_leads / get_properties / get_deals (both servers) ───────────────────

/** The org's live leads, newest first, optionally of one status. */
export async function listLeadsForMcp(orgId: number, status: string | undefined, limit: number): Promise<McpSearch<Lead>> {
  return searchLeadsForMcp(orgId, { status }, limit);
}

/** The org's live parcels, newest first, optionally of one status. */
export async function listPropertiesForMcp(
  orgId: number,
  status: string | undefined,
  limit: number,
): Promise<McpSearch<Property>> {
  return searchPropertiesForMcp(orgId, { status }, limit);
}

/** The org's deals (not administrative), newest first, optionally of one status. */
export async function listDealsForMcp(orgId: number, status: string | undefined, limit: number): Promise<McpSearch<Deal>> {
  const where: SQL[] = [eq(deals.organizationId, orgId), notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES])];
  if (status) where.push(eq(deals.status, status));
  const [{ n }] = await db.select({ n: count() }).from(deals).where(and(...where));
  const rows =
    limit > 0
      ? await db
          .select()
          .from(deals)
          .where(and(...where))
          .orderBy(desc(deals.createdAt), desc(deals.id))
          .limit(limit)
      : [];
  return { rows, matching: Number(n) };
}

// ── get_portfolio_summary (both servers) ────────────────────────────────────

export interface McpBookCounts {
  /** Keyed by the raw status; a null status is keyed "unknown". */
  leadsByStatus: Record<string, number>;
  propertiesByStatus: Record<string, number>;
  dealsByStatus: Record<string, number>;
  /** Σ (offer, else accepted) over every counted deal: the /mcp summary's rule. */
  dealPipelineValue: number;
  /** Σ (accepted, else offer) over closed deals: the legacy summary's rule. */
  closedDealRevenue: number;
}

const tally = (rows: Array<{ status: string | null; n: number | string }>) => {
  const out: Record<string, number> = {};
  for (const r of rows) {
    const k = r.status ?? "unknown";
    out[k] = (out[k] ?? 0) + Number(r.n);
  }
  return out;
};

export async function mcpBookCounts(orgId: number): Promise<McpBookCounts> {
  const [leadRows, propertyRows, dealRows] = await Promise.all([
    db
      .select({ status: leads.status, n: count() })
      .from(leads)
      .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt)))
      .groupBy(leads.status),
    db
      .select({ status: properties.status, n: count() })
      .from(properties)
      .where(and(eq(properties.organizationId, orgId), ne(properties.status, "deleted")))
      .groupBy(properties.status),
    db
      .select({
        status: deals.status,
        n: count(),
        pipelineCents: sql<string>`coalesce(sum(${dealValueCentsSql()}), 0)`,
        revenue: sql<string>`coalesce(sum(coalesce(${deals.acceptedAmount}, ${deals.offerAmount}, 0)), 0)`,
      })
      .from(deals)
      .where(and(eq(deals.organizationId, orgId), notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES])))
      .groupBy(deals.status),
  ]);
  return {
    leadsByStatus: tally(leadRows),
    propertiesByStatus: tally(propertyRows),
    dealsByStatus: tally(dealRows),
    // Open deals only: a closed or cancelled one is no longer in the pipeline.
    dealPipelineValue:
      dealRows.filter((r) => (ACTIVE_DEAL_STATUSES as readonly string[]).includes(r.status)).reduce((s, r) => s + Number(r.pipelineCents), 0) / 100,
    closedDealRevenue: dealRows.filter((r) => r.status === "closed").reduce((s, r) => s + Number(r.revenue), 0),
  };
}

/** Σ of a by-status tally. */
export const tallyTotal = (byStatus: Record<string, number>) => Object.values(byStatus).reduce((s, n) => s + n, 0);
