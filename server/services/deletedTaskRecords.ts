/**
 * Whether the lead, property or deal a task is about has been deleted. Deleting
 * a record leaves its tasks open, since some of the work may still be wanted;
 * the row then has to say that the record is gone.
 */
import { and, eq, inArray, isNotNull, not } from "drizzle-orm";
import { deals, leads, properties, type Task } from "@shared/schema";
import { db } from "../db";
import { liveDeal, liveProperty } from "../storage/liveBook";

/**
 * These tasks, each with `recordDeleted`. Only a record marked deleted counts:
 * a number that never named a record of this account is not called deleted. A
 * deleted lead has a date; a deleted property or deal has a status.
 */
export async function withDeletedRecords<T extends Pick<Task, "entityType" | "entityId">>(
  orgId: number,
  tasks: T[],
): Promise<Array<T & { recordDeleted: boolean }>> {
  const idsOf = (type: string) =>
    [...new Set(tasks.flatMap((t) => (t.entityType === type && t.entityId !== null ? [t.entityId] : [])))];
  const [leadIds, propertyIds, dealIds] = [idsOf("lead"), idsOf("property"), idsOf("deal")];
  const [goneLeads, goneProperties, goneDeals] = await Promise.all([
    leadIds.length
      ? db.select({ id: leads.id }).from(leads)
          .where(and(eq(leads.organizationId, orgId), inArray(leads.id, leadIds), isNotNull(leads.deletedAt)))
      : [],
    propertyIds.length
      ? db.select({ id: properties.id }).from(properties)
          .where(and(eq(properties.organizationId, orgId), inArray(properties.id, propertyIds), not(liveProperty())))
      : [],
    dealIds.length
      ? db.select({ id: deals.id }).from(deals)
          .where(and(eq(deals.organizationId, orgId), inArray(deals.id, dealIds), not(liveDeal())))
      : [],
  ]);
  const gone: Record<string, Set<number>> = {
    lead: new Set(goneLeads.map((r) => r.id)),
    property: new Set(goneProperties.map((r) => r.id)),
    deal: new Set(goneDeals.map((r) => r.id)),
  };
  return tasks.map((t) => ({ ...t, recordDeleted: t.entityId !== null && !!gone[t.entityType]?.has(t.entityId) }));
}
