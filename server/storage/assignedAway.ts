import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { contractAssignments, doubleCloseDeals } from "@shared/schema";

/** A closed acquisition, as far as this rule needs to know it. */
interface ClosedContract { id: number; propertyId: number }

/**
 * Which of these deals ended with the contract assigned to a buyer, so the
 * organization never took title? A deal does when it has a signed assignment.
 * A draft, one still out for signature and a cancelled one are not assignments
 * that happened.
 *
 * A double close is the other wholesale exit: the organization buys, then
 * resells. It lives in its own table (`double_close_deals`, by property), so a
 * deal closed that way has no signed assignment and counts as bought. If both
 * exist, the A side recorded as closed after the assignment was made is the
 * later fact: the organization did take title.
 */
export async function dealsAssignedAway(organizationId: number, contracts: readonly ClosedContract[]): Promise<Set<number>> {
  if (contracts.length === 0) return new Set();
  const signed = await db
    .select({ dealId: contractAssignments.dealId, createdAt: contractAssignments.createdAt })
    .from(contractAssignments)
    .where(and(
      eq(contractAssignments.organizationId, organizationId),
      inArray(contractAssignments.dealId, contracts.map((c) => c.id)),
      eq(contractAssignments.status, "signed"),
    ));
  if (signed.length === 0) return new Set();
  const firstAssignedAt = new Map<number, number>();
  for (const a of signed) {
    firstAssignedAt.set(a.dealId, Math.min(firstAssignedAt.get(a.dealId) ?? Infinity, a.createdAt.getTime()));
  }
  const assigned = contracts.filter((c) => firstAssignedAt.has(c.id));
  const tookTitle = await db
    .select({ propertyId: doubleCloseDeals.propertyId, updatedAt: doubleCloseDeals.updatedAt })
    .from(doubleCloseDeals)
    .where(and(
      eq(doubleCloseDeals.organizationId, organizationId),
      inArray(doubleCloseDeals.propertyId, assigned.map((c) => c.propertyId)),
      inArray(doubleCloseDeals.status, ["a_side_closed", "both_closed"]),
    ));
  return new Set(assigned
    .filter((c) => !tookTitle.some((t) => t.propertyId === c.propertyId && t.updatedAt.getTime() >= firstAssignedAt.get(c.id)!))
    .map((c) => c.id));
}

/** The same rule for one deal. */
export async function contractWasAssignedAway(organizationId: number, dealId: number, propertyId: number): Promise<boolean> {
  return (await dealsAssignedAway(organizationId, [{ id: dealId, propertyId }])).has(dealId);
}
