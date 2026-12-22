/**
 * Whole-book reads behind Pax's list, stale-lead and comps tools
 * (DEFECT-0171).
 *
 * Both tool dispatch switches — executeTool (server/ai/tools.ts, the chat
 * path) and executeSupportTool (server/ai/supportAgent.ts, the support
 * agent) — loaded storage.getProperties / getDeals / getLeads, capped at the
 * newest 5000 rows, and filtered in JS. A filter applied after the cap can
 * only find what the cap kept: an old parcel with the asked-for status, an
 * old deal of the asked-for type, an internal comp in the same county, and —
 * worst — every stale lead, because the leads waiting longest are exactly
 * the oldest rows. "Found 0 leads with no contact in 14 days" was stated to
 * customers whose stale leads were all past the cap.
 *
 * Each read here applies the same filter in SQL over every row, with the
 * capped getter's own predicate (properties not "deleted"; deals not
 * administrative; leads not soft-deleted), and returns at most
 * LIST_READ_CAP rows — the most a list tool ever returned before.
 */
import { and, count, desc, eq, inArray, isNotNull, isNull, ne, notInArray, or, sql, type SQL } from "drizzle-orm";
import { db } from "../db";
import { deals, leads, properties, type Lead, type Property, type Deal } from "@shared/schema";
import { ADMINISTRATIVE_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import { LIST_READ_CAP } from "./listCap";
import { inLeadScope, type AssignedLeadScope } from "./leadScope";

/** A tool's `limit` arg: a positive number caps the list, anything else means the most a list returns. */
function rowLimit(limit: unknown): number {
  const n = Math.floor(Number(limit));
  return Number.isFinite(n) && n > 0 ? Math.min(n, LIST_READ_CAP) : LIST_READ_CAP;
}

/** get_properties / get_properties_view: the org's parcels, newest first, optionally of one status. */
export async function listPropertiesForPax(
  orgId: number,
  filter: { status?: unknown; limit?: unknown },
): Promise<Property[]> {
  const where: SQL[] = [eq(properties.organizationId, orgId), ne(properties.status, "deleted")];
  if (filter.status) where.push(eq(properties.status, String(filter.status)));
  return db
    .select()
    .from(properties)
    .where(and(...where))
    .orderBy(desc(properties.createdAt), desc(properties.id))
    .limit(rowLimit(filter.limit));
}

/** get_deals / get_deals_view: the org's deals, newest first, optionally of one type and status. */
export async function listDealsForPax(
  orgId: number,
  filter: { type?: unknown; status?: unknown; limit?: unknown },
): Promise<Deal[]> {
  const where: SQL[] = [eq(deals.organizationId, orgId), notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES])];
  if (filter.type) where.push(eq(deals.type, String(filter.type)));
  if (filter.status) where.push(eq(deals.status, String(filter.status)));
  return db
    .select()
    .from(deals)
    .where(and(...where))
    .orderBy(desc(deals.createdAt), desc(deals.id))
    .limit(rowLimit(filter.limit));
}

/**
 * get_stale_leads / get_stale_leads_view: open leads whose last contact —
 * or, never contacted, whose creation — is before `cutoff`. A lead with
 * neither date is stale, as the JS rule had it.
 *
 * `count` is every stale lead in the book. `rows` are the LIST_READ_CAP
 * longest-waiting, returned newest-created first — the order the capped
 * list handed the tool — so the tool's own stable sort by whole days
 * waiting orders them exactly as it did before. `scope` narrows both to one
 * team member's assigned leads.
 */
export async function staleLeadsForPax(
  orgId: number,
  cutoff: Date,
  scope?: AssignedLeadScope,
): Promise<{ count: number; rows: Lead[] }> {
  const since = sql`coalesce(${leads.lastContactedAt}, ${leads.createdAt})`;
  const stale = and(
    eq(leads.organizationId, orgId),
    isNull(leads.deletedAt),
    notInArray(leads.status, ["closed", "dead"]),
    or(sql`${since} is null`, sql`${since} < ${cutoff}`),
    inLeadScope(scope),
  );
  const [row] = await db.select({ n: count() }).from(leads).where(stale);
  const longestWaiting = await db
    .select()
    .from(leads)
    .where(stale)
    .orderBy(sql`${since} asc nulls last`, desc(leads.createdAt), desc(leads.id))
    .limit(LIST_READ_CAP);
  const newestFirst = (a: Lead, b: Lead) =>
    (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0) || b.id - a.id;
  return { count: Number(row?.n ?? 0), rows: longestWaiting.sort(newestFirst) };
}

/**
 * run_comps: the org's other sold, listed or owned parcels in the
 * subject's county and state that carry a price of some kind. (The status
 * list already excludes "deleted", getProperties' own predicate.)
 */
export async function internalCompsForPax(
  orgId: number,
  subject: { id: number; county: string; state: string },
): Promise<Property[]> {
  return db
    .select()
    .from(properties)
    .where(
      and(
        eq(properties.organizationId, orgId),
        ne(properties.id, subject.id),
        eq(properties.county, subject.county),
        eq(properties.state, subject.state),
        inArray(properties.status, ["sold", "listed", "owned"]),
        or(isNotNull(properties.listPrice), isNotNull(properties.soldPrice), isNotNull(properties.marketValue)),
      ),
    )
    .orderBy(desc(properties.createdAt), desc(properties.id));
}
