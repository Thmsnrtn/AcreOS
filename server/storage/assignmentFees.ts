/**
 * What an organization earned by assigning contracts, and when.
 *
 * Finance, the Portfolio P&L, the profit by business line and Pax all read this
 * one function, so they cannot give different answers.
 *
 * The fee is the amount on the deal's SIGNED assignment, the latest one if
 * there are several. It is earned when the deal closes, because the assignment
 * makes it payable at closing. Nothing on the assignment says the money
 * arrived, so this is the fee agreed on a closed deal, not a bank receipt. It
 * belongs to the day the deal closed on the organization's own calendar.
 *
 * A deal the organization then closed itself (a double close) earned a resale
 * spread, not this fee: `dealsAssignedAway` decides that, as it does for cost.
 */
import { and, eq, inArray } from "drizzle-orm";
import { db } from "../db";
import { contractAssignments, deals } from "@shared/schema";
import { CLOSED_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import { recordedDay } from "@shared/dates/periods";
import { onSampleParcel, samplePropertyIds } from "../services/onboarding/sampleFilters";
import { dealsAssignedAway } from "./assignedAway";
import { liveDeal } from "./liveBook";

interface EarnedAssignmentFee {
  dealId: number;
  feeCents: number;
  /** The day the deal closed, `YYYY-MM-DD`; null when no date is recorded. */
  day: string | null;
}

export interface AssignmentFees {
  /** One per closed deal. */
  earned: EarnedAssignmentFee[];
  /** Signed, on a deal still open. */
  pending: Array<{ dealId: number; feeCents: number }>;
  /** The other half of an assigned trade, when it was entered as a deal of its own. */
  otherHalves: Set<number>;
  /**
   * Every closed deal whose own price is neither a cost nor a sale, because the
   * fee is what the trade earned: the assigned deals and their other halves.
   */
  priceNotCounted: Set<number>;
}

const isClosed = (status: string) => (CLOSED_DEAL_STATUSES as readonly string[]).includes(status);

export async function readAssignmentFees(organizationId: number, timeZone: string | null | undefined): Promise<AssignmentFees> {
  const signed = await db
    .select({ id: contractAssignments.id, dealId: contractAssignments.dealId, feeCents: contractAssignments.assignmentFeeCents })
    .from(contractAssignments)
    .where(and(eq(contractAssignments.organizationId, organizationId), eq(contractAssignments.status, "signed")));
  if (signed.length === 0) return { earned: [], pending: [], otherHalves: new Set(), priceNotCounted: new Set() };

  const latest = new Map<number, (typeof signed)[number]>();
  for (const a of signed) if (a.id > (latest.get(a.dealId)?.id ?? 0)) latest.set(a.dealId, a);
  const feeOf = (dealId: number) => Number(latest.get(dealId)?.feeCents ?? 0);

  const rows = await db
    .select({ id: deals.id, propertyId: deals.propertyId, type: deals.type, status: deals.status, closingDate: deals.closingDate, updatedAt: deals.updatedAt })
    .from(deals)
    .where(and(eq(deals.organizationId, organizationId), liveDeal(), inArray(deals.id, [...latest.keys()])));
  const closed = rows.filter((d) => isClosed(d.status));
  const assignedAway = await dealsAssignedAway(organizationId, closed);
  const assigned = closed.filter((d) => assignedAway.has(d.id));
  const otherHalves = new Set(await otherHalvesOf(organizationId, assigned));
  const sampleParcels = await samplePropertyIds(organizationId);
  const real = (d: { propertyId: number }) => !onSampleParcel(d, sampleParcels);

  return {
    earned: assigned.filter(real).map((d) => {
      const closedAt = d.closingDate ?? d.updatedAt;
      return { dealId: d.id, feeCents: feeOf(d.id), day: closedAt ? recordedDay(closedAt, timeZone) : null };
    }),
    pending: rows
      .filter((d) => !isClosed(d.status) && d.status !== "cancelled" && real(d))
      .map((d) => ({ dealId: d.id, feeCents: feeOf(d.id) })),
    otherHalves,
    priceNotCounted: new Set([...assignedAway, ...otherHalves]),
  };
}

/**
 * Some wholesalers enter one trade as two deals, a purchase from the seller and
 * a sale to the buyer, and record the assignment on one of them. The buyer paid
 * the seller; the organization received the fee, once. So the other deal's price
 * is not counted beside it.
 *
 * Only when the parcel's remaining closed deals are all of that other side. A
 * parcel with a purchase AND a sale of its own was really bought and sold, and a
 * purchase after an assigned purchase really is one.
 */
async function otherHalvesOf(
  organizationId: number,
  assigned: ReadonlyArray<{ id: number; propertyId: number; type: string }>,
): Promise<number[]> {
  if (assigned.length === 0) return [];
  const onSameParcels = await db
    .select({ id: deals.id, propertyId: deals.propertyId, type: deals.type })
    .from(deals)
    .where(and(
      eq(deals.organizationId, organizationId),
      inArray(deals.status, [...CLOSED_DEAL_STATUSES]),
      inArray(deals.propertyId, assigned.map((d) => d.propertyId)),
      inArray(deals.type, ["acquisition", "disposition"]),
    ));
  const assignedIds = new Set(assigned.map((d) => d.id));
  return assigned.flatMap((d) => {
    if (d.type !== "acquisition" && d.type !== "disposition") return [];
    const others = onSameParcels.filter((o) => o.propertyId === d.propertyId && !assignedIds.has(o.id));
    return others.every((o) => o.type !== d.type) ? others.map((o) => o.id) : [];
  });
}
