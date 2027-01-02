/**
 * This month's rent in one read: Today's landlord card and the top of Finance
 * both show it, so the two cannot disagree.
 */
import { and, eq, gt, gte, lt, sql } from "drizzle-orm";
import { rentalLeases, rentCharges, rentPayments } from "@shared/schema";
import type { RentSnapshot } from "@shared/rental/rentSnapshot";
import { db } from "../../db";
import { realLease, realRentPayment } from "../onboarding/sampleFilters";

/** `today` is the account's own day (YYYY-MM-DD). null: the account holds no lease. */
export async function rentSnapshot(organizationId: number, today: string): Promise<RentSnapshot | null> {
  const month = `${today.slice(0, 7)}-01`;
  const [[leases], [paid], [billed], [late]] = await Promise.all([
    db
      .select({
        active: sql<number>`count(*) FILTER (WHERE ${realLease()} AND ${rentalLeases.status} = 'active')::int`,
        sample: sql<number>`count(*) FILTER (WHERE NOT (${realLease()}))::int`,
        all: sql<number>`count(*)::int`,
      })
      .from(rentalLeases)
      .where(eq(rentalLeases.organizationId, organizationId)),
    db
      // A voided payment and its reversal net to zero in this sum.
      .select({ cents: sql<string>`coalesce(sum(${rentPayments.amountCents}), 0)` })
      .from(rentPayments)
      .where(and(eq(rentPayments.organizationId, organizationId), gte(rentPayments.receivedAt, month), realRentPayment())),
    db
      .select({ cents: sql<string>`coalesce(sum(${rentCharges.amountCents}), 0)` })
      .from(rentCharges)
      .innerJoin(rentalLeases, eq(rentalLeases.id, rentCharges.leaseId))
      .where(and(eq(rentCharges.organizationId, organizationId), eq(rentCharges.chargedForMonth, month), realLease())),
    db
      .select({
        cents: sql<string>`coalesce(sum(${rentCharges.balanceCents}), 0)`,
        leases: sql<number>`count(DISTINCT ${rentCharges.leaseId})::int`,
      })
      .from(rentCharges)
      .innerJoin(rentalLeases, eq(rentalLeases.id, rentCharges.leaseId))
      .where(and(eq(rentCharges.organizationId, organizationId), gt(rentCharges.balanceCents, 0), lt(rentCharges.dueDate, today), realLease())),
  ]);
  if (leases.all === 0) return null;
  return {
    activeLeases: leases.active,
    sampleLeases: leases.sample,
    collectedCents: Number(paid.cents),
    billedCents: Number(billed.cents),
    lateCents: Number(late.cents),
    lateLeases: late.leases,
  };
}
