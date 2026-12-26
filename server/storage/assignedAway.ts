import { and, eq, gte, inArray } from "drizzle-orm";
import { db } from "../db";
import { contractAssignments, doubleCloseDeals } from "@shared/schema";

/**
 * Did this deal end with its contract assigned to a buyer, so the organization
 * never took title? True when the deal has a signed assignment. A draft, one
 * still out for signature and a cancelled one are not assignments that happened.
 *
 * A double close is the other wholesale exit: the organization buys, then
 * resells. It lives in its own table (`double_close_deals`, by property), so a
 * deal closed that way has no signed assignment and counts as bought. If both
 * exist, the A side recorded as closed after the assignment was made is the
 * later fact: the organization did take title.
 */
export async function contractWasAssignedAway(organizationId: number, dealId: number, propertyId: number): Promise<boolean> {
  const signed = await db
    .select({ createdAt: contractAssignments.createdAt })
    .from(contractAssignments)
    .where(and(
      eq(contractAssignments.organizationId, organizationId),
      eq(contractAssignments.dealId, dealId),
      eq(contractAssignments.status, "signed"),
    ));
  if (signed.length === 0) return false;
  const firstAssignedAt = new Date(Math.min(...signed.map((a) => a.createdAt.getTime())));
  const tookTitle = await db
    .select({ id: doubleCloseDeals.id })
    .from(doubleCloseDeals)
    .where(and(
      eq(doubleCloseDeals.organizationId, organizationId),
      eq(doubleCloseDeals.propertyId, propertyId),
      inArray(doubleCloseDeals.status, ["a_side_closed", "both_closed"]),
      gte(doubleCloseDeals.updatedAt, firstAssignedAt),
    ));
  return tookTitle.length === 0;
}
