/**
 * Skip tracing's lead selection and counts, over the whole book (DEFECT-0171).
 *
 * POST /api/skip-tracing/batch picked its next batch, and GET
 * /api/skip-tracing/stats counted traced and untraced leads, from
 * storage.getLeads — capped at the newest 5000 rows. Past the cap the batch
 * never reached an older lead: once the newest 5000 were traced it answered
 * "Every lead already has a finished skip trace — nothing to run" over a book
 * still holding untraced leads, and the stats counted 5000 leads.
 *
 * These answer the same questions over every lead, with getLeads' own
 * predicate (the org's, not soft-deleted):
 *
 *   - a lead is TRACED when the org has a skip_traces row for it whose status
 *     is in FINISHED_TRACE_STATUSES ("completed" | "no_results"). A "failed"
 *     row does not count: failed lookups are retryable;
 *   - it is FOUND when one of those rows is "completed";
 *   - the batch is the newest untraced leads first, as the newest-first list
 *     gave them, so consecutive runs still advance page by page.
 */
import { and, count, desc, eq, exists, inArray, isNull, notExists, sql } from "drizzle-orm";
import { db } from "../db";
import { inLeadScope, type AssignedLeadScope } from "./leadScope";
import { leads, skipTraces, type Lead } from "@shared/schema";

/** Trace statuses that mark a lead as "traced" (attempt finished). */
const FINISHED_TRACE_STATUSES: ReadonlySet<string> = new Set(["completed", "no_results"]);

const traceFor = (orgId: number, statuses: string[]) =>
  db
    .select({ one: sql`1` })
    .from(skipTraces)
    .where(and(eq(skipTraces.organizationId, orgId), eq(skipTraces.leadId, leads.id), inArray(skipTraces.status, statuses)));

/** The next `cap` untraced leads, newest first, and how many are untraced in all. */
export async function untracedLeadsForSkipTrace(orgId: number, cap: number, leadScope?: AssignedLeadScope): Promise<{ batch: Lead[]; untracedTotal: number }> {
  const finished = [...FINISHED_TRACE_STATUSES];
  const batch = await db
    .select()
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), inLeadScope(leadScope), notExists(traceFor(orgId, finished))))
    .orderBy(desc(leads.createdAt), desc(leads.id))
    .limit(cap);
  const [row] = await db
    .select({ n: count() })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), inLeadScope(leadScope), notExists(traceFor(orgId, finished))));
  return { batch, untracedTotal: Number(row?.n ?? 0) };
}

/** Every lead, how many have a finished trace, and how many were found. */
export async function skipTraceLeadCounts(orgId: number, leadScope?: AssignedLeadScope): Promise<{ totalLeads: number; tracedCount: number; foundCount: number }> {
  const [row] = await db
    .select({
      totalLeads: count(),
      tracedCount: sql<number>`count(*) filter (where ${exists(traceFor(orgId, [...FINISHED_TRACE_STATUSES]))})`,
      foundCount: sql<number>`count(*) filter (where ${exists(traceFor(orgId, ["completed"]))})`,
    })
    .from(leads)
    .where(and(eq(leads.organizationId, orgId), isNull(leads.deletedAt), inLeadScope(leadScope)));
  return {
    totalLeads: Number(row?.totalLeads ?? 0),
    tracedCount: Number(row?.tracedCount ?? 0),
    foundCount: Number(row?.foundCount ?? 0),
  };
}
