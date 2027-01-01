/**
 * Of what a lease still owes, how much is the tenant's to pay and how much is
 * the housing authority's.
 *
 * A Section 8 charge is one row for the whole rent, with each side's part of it
 * written beside it. A payment goes to the oldest open month whoever sent it, so
 * a month's balance alone cannot say who still owes it: a housing-authority
 * payment can clear a tenant's old balance and leave its own month open. The
 * reckoning is therefore over the whole lease: each side's part of everything
 * charged, less what that side has paid.
 *
 * Where the records leave a doubt, the reading that asks the tenant for the
 * least is used:
 *   - money that did not clearly come from the housing authority counts as the
 *     tenant's (a payment is recorded as the tenant's unless someone said
 *     otherwise);
 *   - rent whose split was never recorded is nobody's until the landlord names
 *     an amount.
 * A late fee, and any charge that is not rent, is the tenant's.
 */
import { and, eq, sql } from "drizzle-orm";
import { rentCharges, rentPayments, rentalLeases } from "@shared/schema";
import { db } from "../../db";
import { totalOutstandingCents } from "./rentCollection";

export interface SharedCharge {
  chargeType: string;
  amountCents: number;
  lateFeeCents: number;
  paidCents: number;
  hapPortionCents: number | null;
  tenantPortionCents: number | null;
}

export interface TenantShare {
  /** Part of this rent is a housing authority's. False leaves the lease as it always was. */
  subsidised: boolean;
  balanceCents: number;
  /** What the tenant still owes of their own part. */
  tenantCents: number;
  /** What the housing authority still owes. */
  housingAuthorityCents: number;
  /** Owed, with no record of whose it is. */
  unassignedCents: number;
}

/** One charge as it stands today, by who it was charged to. A voided charge is 0 on every side. */
function sides(c: SharedCharge): { tenant: number; hap: number } {
  const amount = Math.max(0, c.amountCents);
  const fee = Math.max(0, c.lateFeeCents);
  if (c.chargeType !== "base_rent") return { tenant: amount + fee, hap: 0 };
  const { hapPortionCents: h, tenantPortionCents: t } = c;
  if (h !== null) {
    const hap = Math.min(Math.max(0, h), amount);
    const rest = amount - hap;
    return { tenant: (t === null ? rest : Math.min(Math.max(0, t), rest)) + fee, hap };
  }
  if (t !== null) {
    const tenant = Math.min(Math.max(0, t), amount);
    return { tenant: tenant + fee, hap: amount - tenant };
  }
  return { tenant: fee, hap: 0 };
}

export function tenantShareOf(input: {
  isSection8: boolean;
  charges: readonly SharedCharge[];
  /** What the housing authority's payments have covered, voids taken off. */
  hapPaidCents: number;
}): TenantShare {
  const { charges } = input;
  const balanceCents = totalOutstandingCents(charges);
  const subsidised = input.isSection8 || charges.some((c) => (c.hapPortionCents ?? 0) > 0);
  if (!subsidised) {
    return { subsidised, balanceCents, tenantCents: balanceCents, housingAuthorityCents: 0, unassignedCents: 0 };
  }
  const owed = charges.map(sides);
  const paid = charges.reduce((s, c) => s + c.paidCents, 0);
  const left = (owedCents: number, paidCents: number, most: number) => Math.min(Math.max(0, owedCents - Math.max(0, paidCents)), most);
  const tenantCents = left(owed.reduce((s, o) => s + o.tenant, 0), paid - input.hapPaidCents, balanceCents);
  const housingAuthorityCents = left(owed.reduce((s, o) => s + o.hap, 0), input.hapPaidCents, balanceCents - tenantCents);
  return { subsidised, balanceCents, tenantCents, housingAuthorityCents, unassignedCents: balanceCents - tenantCents - housingAuthorityCents };
}

/** The housing authority's payments are read before the charges: one that lands in between then counts as the tenant's, which asks for less. */
export async function loadTenantShare(organizationId: number, leaseId: string): Promise<TenantShare> {
  const [lease] = await db
    .select({ isSection8: rentalLeases.isSection8 })
    .from(rentalLeases)
    .where(and(eq(rentalLeases.id, leaseId), eq(rentalLeases.organizationId, organizationId)));
  const [hap] = await db
    .select({ cents: sql<string>`coalesce(sum(${rentPayments.allocatedCents}), 0)` })
    .from(rentPayments)
    .where(and(eq(rentPayments.leaseId, leaseId), eq(rentPayments.organizationId, organizationId), eq(rentPayments.payorType, "hap")));
  const charges = await db
    .select()
    .from(rentCharges)
    .where(and(eq(rentCharges.leaseId, leaseId), eq(rentCharges.organizationId, organizationId)));
  return tenantShareOf({ isSection8: lease?.isSection8 ?? false, charges, hapPaidCents: Number(hap?.cents ?? 0) });
}
