/**
 * What a list of leases needs beyond the lease row: how to name each one, whether
 * its end date has passed undecided, and what is recorded about its deposit.
 *
 * Every query carries the organization on BOTH sides of a join, so a link to a
 * row in another account names nobody rather than naming a stranger.
 */
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, max, or } from "drizzle-orm";
import { db } from "../../db";
import { leaseTenants, properties, rentCharges, rentalLeases, securityDeposits, tenants } from "@shared/schema";
import { leaseLabel } from "@shared/rental/leaseLabel";
import type { LeaseOnSoldProperty, LeasePastEnd } from "@shared/rental/leasePastEnd";
import { STATEMENT_DELIVERY_METHODS, type DepositReturnRecord, type StatementDeliveryMethod } from "@shared/rental/depositReturn";
import { tenantDisplayName, type TenantNameParts } from "@shared/rental/tenantName";
import { GENERATABLE_LEASE_STATUSES, leaseOnLiveProperty, propertySales } from "./rentChargeGenerator";

/** "12 Oak St · unit 3B · Sam Ortiz and Lee Chan", by lease id. */
export async function leaseLabels(organizationId: number, leaseIds: readonly string[]): Promise<Map<string, string>> {
  const ids = [...new Set(leaseIds)];
  if (ids.length === 0) return new Map();
  const [places, people] = await Promise.all([
    db.select({
      id: rentalLeases.id,
      unitLabel: rentalLeases.unitLabel,
      address: properties.address,
      city: properties.city,
      county: properties.county,
      state: properties.state,
      apn: properties.apn,
    }).from(rentalLeases)
      .leftJoin(properties, and(eq(properties.id, rentalLeases.propertyId), eq(properties.organizationId, organizationId)))
      .where(and(eq(rentalLeases.organizationId, organizationId), inArray(rentalLeases.id, ids))),
    db.select({
      leaseId: leaseTenants.leaseId,
      firstName: tenants.firstName,
      lastName: tenants.lastName,
      companyName: tenants.companyName,
      isEntity: tenants.isEntity,
    }).from(leaseTenants)
      .innerJoin(tenants, and(eq(tenants.id, leaseTenants.tenantId), eq(tenants.organizationId, organizationId)))
      .where(and(eq(leaseTenants.organizationId, organizationId), inArray(leaseTenants.leaseId, ids)))
      .orderBy(desc(leaseTenants.isPrimary), asc(leaseTenants.createdAt), asc(leaseTenants.id)),
  ]);
  const byLease = new Map<string, TenantNameParts[]>();
  for (const { leaseId, ...name } of people) byLease.set(leaseId, [...(byLease.get(leaseId) ?? []), name]);
  return new Map(places.map((p) => [p.id, leaseLabel(p, byLease.get(p.id) ?? [])]));
}

/** Who is on each lease, primary first. A row with no name yet still counts as someone. */
export async function leaseTenantNames(organizationId: number, leaseIds: readonly string[]): Promise<Map<string, Array<{ id: string; name: string | null }>>> {
  const byLease = new Map<string, Array<{ id: string; name: string | null }>>();
  const ids = [...new Set(leaseIds)];
  if (ids.length === 0) return byLease;
  const rows = await db.select({
    leaseId: leaseTenants.leaseId,
    id: tenants.id,
    firstName: tenants.firstName,
    lastName: tenants.lastName,
    companyName: tenants.companyName,
    isEntity: tenants.isEntity,
  }).from(leaseTenants)
    .innerJoin(tenants, and(eq(tenants.id, leaseTenants.tenantId), eq(tenants.organizationId, organizationId)))
    .where(and(eq(leaseTenants.organizationId, organizationId), inArray(leaseTenants.leaseId, ids)))
    .orderBy(desc(leaseTenants.isPrimary), asc(leaseTenants.createdAt), asc(leaseTenants.id));
  for (const { leaseId, id, ...name } of rows) {
    byLease.set(leaseId, [...(byLease.get(leaseId) ?? []), { id, name: tenantDisplayName(name) }]);
  }
  return byLease;
}

/** Active leases whose last day is before `today` (YYYY-MM-DD where the organization is). */
export async function leasesPastEnd(organizationId: number, today: string): Promise<Map<string, LeasePastEnd>> {
  const rows = await db
    .select({ id: rentalLeases.id, endDate: rentalLeases.endDate, rentPostedThrough: max(rentCharges.chargedForMonth) })
    .from(rentalLeases)
    .leftJoin(rentCharges, and(
      eq(rentCharges.leaseId, rentalLeases.id),
      eq(rentCharges.organizationId, organizationId),
      eq(rentCharges.chargeType, "base_rent"),
      isNull(rentCharges.voidedAt),
    ))
    .where(and(
      eq(rentalLeases.organizationId, organizationId),
      eq(rentalLeases.status, "active"),
      isNotNull(rentalLeases.endDate),
      lt(rentalLeases.endDate, today),
      leaseOnLiveProperty(),
    ))
    .groupBy(rentalLeases.id, rentalLeases.endDate)
    .orderBy(asc(rentalLeases.endDate));
  return new Map(rows.flatMap((r) =>
    r.endDate === null ? [] : [[r.id, { endDate: r.endDate, rentPostedThrough: r.rentPostedThrough }] as const]));
}

/**
 * Running leases on a property marked sold. No rent is posted for a month that
 * starts after the sale (`propertySales`), but the lease is not ended for them:
 * whether a sale ends a tenancy, or the buyer takes it over, is the operator's
 * to say. One past its end date is reported by `leasesPastEnd`.
 */
export async function leasesOnSoldProperty(organizationId: number, today: string): Promise<Map<string, LeaseOnSoldProperty>> {
  const rows = await db
    .select({ id: rentalLeases.id, endDate: rentalLeases.endDate, propertyId: rentalLeases.propertyId })
    .from(rentalLeases)
    .innerJoin(properties, and(eq(properties.id, rentalLeases.propertyId), eq(properties.organizationId, organizationId)))
    .where(and(
      eq(rentalLeases.organizationId, organizationId),
      inArray(rentalLeases.status, [...GENERATABLE_LEASE_STATUSES]),
      eq(properties.status, "sold"),
      or(isNull(rentalLeases.endDate), gte(rentalLeases.endDate, today)),
    ))
    .orderBy(asc(rentalLeases.startDate));
  const sales = await propertySales(organizationId, rows.map((r) => r.propertyId));
  return new Map(rows.flatMap((r) => {
    const sale = sales.get(r.propertyId);
    return sale ? [[r.id, { soldOn: sale.soldOn, endDate: r.endDate, propertyId: r.propertyId }] as const] : [];
  }));
}

type DepositRow = typeof securityDeposits.$inferSelect;
type LeaseAmounts = Pick<typeof rentalLeases.$inferSelect, "id" | "securityDepositCents" | "petDepositCents">;

export interface LeaseDepositView {
  /** Security plus pet deposit on record. 0: none recorded, so no clock runs. */
  totalCents: number;
  /** The security deposit alone: the part whose amount can be corrected. */
  securityCents: number;
  record: DepositReturnRecord;
  /** True when no security deposit is recorded, so one can be added. */
  securityMissing: boolean;
  /** The amounts kept were worked out from a move-out inspection. */
  fromInspection: boolean;
}

const deliveryMethod = (v: string | null): StatementDeliveryMethod | null =>
  STATEMENT_DELIVERY_METHODS.find((m) => m === v) ?? null;

export function depositView(lease: LeaseAmounts, row: DepositRow | undefined): LeaseDepositView {
  return {
    totalCents: (row?.heldCents ?? lease.securityDepositCents) + lease.petDepositCents,
    securityCents: row?.heldCents ?? lease.securityDepositCents,
    securityMissing: (row?.heldCents ?? lease.securityDepositCents) === 0,
    fromInspection: !!row?.moveOutInspectionId,
    record: {
      // refundCents alone is a figure somebody worked out; the date is what says it was paid.
      returned: row?.refundedAt ? { on: row.refundedAt, amountCents: row.refundCents ?? 0 } : null,
      statement: row?.dispositionLetterDeliveredAt
        ? {
            on: row.dispositionLetterDeliveredAt.toISOString().slice(0, 10),
            method: deliveryMethod(row.dispositionLetterDeliveryMethod),
          }
        : null,
      kept: row?.deductions ?? [],
    },
  };
}

/** What is recorded about each lease's deposit, by lease id. */
export async function leaseDeposits(
  organizationId: number,
  leases: readonly LeaseAmounts[],
): Promise<Map<string, LeaseDepositView>> {
  if (leases.length === 0) return new Map();
  const rows = await db.select().from(securityDeposits).where(and(
    eq(securityDeposits.organizationId, organizationId),
    inArray(securityDeposits.leaseId, leases.map((l) => l.id)),
  ));
  const byLease = new Map(rows.map((r) => [r.leaseId, r]));
  return new Map(leases.map((l) => [l.id, depositView(l, byLease.get(l.id))]));
}

/** An account's leases on one property, for telling which of them are one tenancy (shared/rental/camTenancy.ts). */
export async function leasesOnProperty(organizationId: number, propertyId: number, reader: Pick<typeof db, "select"> = db) {
  return reader.select().from(rentalLeases)
    .where(and(eq(rentalLeases.organizationId, organizationId), eq(rentalLeases.propertyId, propertyId)));
}
