/**
 * The query side of the assigned-only rule: one team member's assigned leads.
 *
 * WHO is restricted is decided in utils/assignedLeadScope.ts, from the one
 * permission resolver. This file only applies the answer to a read over
 * `leads`. An undefined scope is the whole organization's leads. An UNASSIGNED
 * lead is in nobody's scope.
 */
import { and, eq, inArray, isNotNull, isNull, not, or, sql, type AnyColumn, type SQL } from "drizzle-orm";
import { leads } from "@shared/schema";
import { db } from "../db";

export interface AssignedLeadScope {
  /** `leads.assigned_to`, a team_members.id. */
  assignedTo: number;
}

/** The predicate to AND into a query over `leads`; undefined (which `and()` drops) when unrestricted. */
export function inLeadScope(scope: AssignedLeadScope | undefined): SQL | undefined {
  return scope ? eq(leads.assignedTo, scope.assignedTo) : undefined;
}

/** Whether this organization has this lead, not deleted. Reads no contact field: for pages that need only to know it is there. */
export async function liveLeadExists(organizationId: number, leadId: number): Promise<boolean> {
  const rows = await db
    .select({ id: leads.id })
    .from(leads)
    .where(and(eq(leads.organizationId, organizationId), eq(leads.id, leadId), isNull(leads.deletedAt)));
  return rows.length > 0;
}

/** Of these lead ids, the live ones in scope. Unrestricted: all of them, with no read. */
export async function leadIdsInScope(
  organizationId: number,
  scope: AssignedLeadScope | undefined,
  ids: readonly number[],
): Promise<Set<number>> {
  if (!scope || ids.length === 0) return new Set(ids);
  const wanted = [...new Set(ids)];
  const found = new Set<number>();
  const CHUNK = 1000;
  for (let i = 0; i < wanted.length; i += CHUNK) {
    const rows = await db
      .select({ id: leads.id })
      .from(leads)
      .where(and(eq(leads.organizationId, organizationId), isNull(leads.deletedAt), inLeadScope(scope), inArray(leads.id, wanted.slice(i, i + CHUNK))));
    for (const r of rows) found.add(r.id);
  }
  return found;
}

/** The rows that are about no lead, or about one in scope. Unrestricted: every row, with no read. */
export async function rowsInLeadScope<T>(
  organizationId: number,
  scope: AssignedLeadScope | undefined,
  rows: readonly T[],
  leadIdOf: (row: T) => number | null | undefined,
): Promise<T[]> {
  if (!scope) return [...rows];
  const named = rows.map(leadIdOf).filter((id): id is number => typeof id === "number");
  const allowed = await leadIdsInScope(organizationId, scope, named);
  return rows.filter((r) => {
    const id = leadIdOf(r);
    return typeof id !== "number" || allowed.has(id);
  });
}

/**
 * The predicate to AND into a query over rows that may name a lead: about no
 * lead, or about one in scope. Undefined when unrestricted.
 */
export function aboutLeadInScope(organizationId: number, scope: AssignedLeadScope | undefined, leadId: AnyColumn): SQL | undefined {
  if (!scope) return undefined;
  const theirs = db
    .select({ id: leads.id })
    .from(leads)
    .where(and(eq(leads.organizationId, organizationId), isNull(leads.deletedAt), inLeadScope(scope)));
  return or(isNull(leadId), inArray(leadId, theirs));
}

/**
 * The predicate to AND into a query over messages: one linked to a lead in
 * scope, or one linked to no lead whose sender is not someone else's lead.
 * Undefined when unrestricted.
 */
export function fromLeadInScope(
  organizationId: number,
  scope: AssignedLeadScope | undefined,
  leadId: AnyColumn,
  senderEmail: AnyColumn,
): SQL | undefined {
  if (!scope) return undefined;
  const live = and(eq(leads.organizationId, organizationId), isNull(leads.deletedAt));
  // Compared inside the database; no address is returned.
  const folded = sql<string>`lower(trim(${leads.email}))`;
  const sender = sql`lower(trim(${senderEmail}))`;
  const theirs = inArray(leadId, db.select({ id: leads.id }).from(leads).where(and(live, inLeadScope(scope))));
  const onNoLead = not(inArray(sender, db.select({ value: folded }).from(leads).where(and(live, isNotNull(leads.email)))));
  const onTheirs = inArray(sender, db.select({ value: folded }).from(leads).where(and(live, inLeadScope(scope))));
  return or(theirs, and(isNull(leadId), or(onNoLead, onTheirs)));
}
