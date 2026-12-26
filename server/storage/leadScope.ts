/**
 * The query side of the assigned-only rule: one team member's assigned leads.
 *
 * WHO is restricted is decided in utils/assignedLeadScope.ts, from the one
 * permission resolver. This file only applies the answer to a read over
 * `leads`. An undefined scope is the whole organization's leads. An UNASSIGNED
 * lead is in nobody's scope.
 */
import { and, eq, inArray, isNull, type SQL } from "drizzle-orm";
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

/** The lead a Pax observation is about, when it is about one. */
export function leadOfObservation(o: { metadata?: unknown }): number | null {
  const m = o.metadata as { relatedEntityType?: unknown; relatedEntityId?: unknown } | null | undefined;
  return m?.relatedEntityType === "lead" && Number.isSafeInteger(Number(m.relatedEntityId)) ? Number(m.relatedEntityId) : null;
}
