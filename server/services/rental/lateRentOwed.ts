/**
 * Who owes what is left of a late charge.
 *
 * On a lease a housing authority pays part of, one charge holds both parts, so
 * an open balance does not say the tenant is late. `tenantShare.ts` reckons the
 * tenant's unpaid part over the whole lease. This places it on one charge: the
 * tenant's money goes to their oldest part first, so what they still owe sits on
 * their newest charges.
 */
import { and, eq } from "drizzle-orm";
import { rentCharges } from "@shared/schema";
import { db } from "../../db";
import { loadTenantShare, tenantShareOf } from "./tenantShare";

export type LateRentOwed =
  | { by: "tenant"; cents: number }
  | { by: "housing_authority"; cents: number }
  /** Nobody recorded how this month's rent is split. */
  | { by: "not_recorded"; cents: number };

export async function lateRentOwed(organizationId: number, late: { leaseId: string; chargeId: string; outstandingCents: number }): Promise<LateRentOwed> {
  const share = await loadTenantShare(organizationId, late.leaseId);
  if (!share.subsidised) return { by: "tenant", cents: late.outstandingCents };

  const charges = await db
    .select()
    .from(rentCharges)
    .where(and(eq(rentCharges.leaseId, late.leaseId), eq(rentCharges.organizationId, organizationId)));
  const charge = charges.find((c) => c.id === late.chargeId);
  if (!charge) return { by: "not_recorded", cents: late.outstandingCents };

  const order = (c: typeof charge) => `${c.dueDate}${c.chargedForMonth}${c.id}`;
  const tenantPartOf = (some: typeof charges) =>
    tenantShareOf({ isSection8: true, charges: some.map((c) => ({ ...c, paidCents: 0 })), hapPaidCents: 0 }).tenantCents;
  const onNewer = tenantPartOf(charges.filter((c) => order(c) > order(charge)));
  const tenantCents = Math.min(Math.max(0, share.tenantCents - onNewer), tenantPartOf([charge]), late.outstandingCents);
  if (tenantCents > 0) return { by: "tenant", cents: tenantCents };
  const splitKnown = charge.chargeType !== "base_rent" || charge.hapPortionCents !== null || charge.tenantPortionCents !== null;
  return { by: splitKnown ? "housing_authority" : "not_recorded", cents: late.outstandingCents };
}
