/**
 * A rental tenant's OWN records in one organization, for DSAR export and
 * erasure (Cure 3; founder rulings 2026-12-21, desk comment 7912382250).
 *
 * One reader for both actions: the exporters (./dsarExporters) ship these
 * rows, and erasure (../gdprService eraseTenantSubject) names the retained
 * ones by id. So what erasure says it kept is exactly what an export would
 * have shown.
 *
 * Ruling 2: the requesting tenant's own data only. Every read is filtered by
 * the subject's organization AND by the subject:
 *   - lease_tenants: only this tenant's rows. A co-tenant's row on the same
 *     lease is that person's data and is never read here.
 *   - rental_leases / rent_charges: the leases this tenant is on. A lease and
 *     its charges carry no co-tenant identity; on a joint lease the charges
 *     are a joint obligation, which is the tenant's own.
 *   - rent_payments: payments this tenant made (payorTenantId), plus
 *     unattributed payments (payorTenantId null) on a lease this tenant holds
 *     ALONE. An unattributed payment on a joint lease could be a co-tenant's,
 *     so it is not exported.
 *   - security_deposits, maintenance_tickets, move_inspections: rows naming
 *     this tenant.
 *
 * Every read is capped (refuse, never truncate) through the caller's cap.
 */

import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { db } from "../../db";
import {
  leaseTenants,
  maintenanceTickets,
  moveInspections,
  rentCharges,
  rentPayments,
  rentalLeases,
  securityDeposits,
  tenantScreenings,
  tenants,
} from "@shared/schema";
import type { DsarSubject } from "./dsarActionGate";

type TenantSubject = Extract<DsarSubject, { kind: "tenant" }>;

/** The read limit each query asks for; it equals the exporters' MAX_EXPORT_RECORDS, which refuses at this many rows. */
const TENANT_RECORD_READ_LIMIT = 100_000;

/** Leases among `leaseIds` on which this tenant is the only tenant (in org). */
async function soleTenantLeaseIds(s: TenantSubject): Promise<string[]> {
  if (s.leaseIds.length === 0) return [];
  const counts = await db
    .select({ leaseId: leaseTenants.leaseId, n: sql<number>`count(*)::int` })
    .from(leaseTenants)
    .where(and(eq(leaseTenants.organizationId, s.organizationId), inArray(leaseTenants.leaseId, s.leaseIds)))
    .groupBy(leaseTenants.leaseId);
  return counts.filter((c) => Number(c.n) === 1).map((c) => c.leaseId);
}

export async function tenantProfileRows(s: TenantSubject) {
  return db
    .select()
    .from(tenants)
    .where(and(eq(tenants.id, s.tenantId), eq(tenants.organizationId, s.organizationId)))
    .limit(TENANT_RECORD_READ_LIMIT);
}

export async function tenantScreeningRows(s: TenantSubject) {
  return db
    .select()
    .from(tenantScreenings)
    .where(and(eq(tenantScreenings.tenantId, s.tenantId), eq(tenantScreenings.organizationId, s.organizationId)))
    .limit(TENANT_RECORD_READ_LIMIT);
}

export async function tenantLeaseRows(s: TenantSubject) {
  const own = await db
    .select()
    .from(leaseTenants)
    .where(and(eq(leaseTenants.tenantId, s.tenantId), eq(leaseTenants.organizationId, s.organizationId)))
    .limit(TENANT_RECORD_READ_LIMIT);
  const leases =
    s.leaseIds.length === 0
      ? []
      : await db
          .select()
          .from(rentalLeases)
          .where(and(eq(rentalLeases.organizationId, s.organizationId), inArray(rentalLeases.id, s.leaseIds)))
          .limit(TENANT_RECORD_READ_LIMIT);
  return { leaseTenantRows: own, leaseRows: leases };
}

export async function tenantLedgerRows(s: TenantSubject) {
  if (s.leaseIds.length === 0) return { chargeRows: [], paymentRows: [] };
  const charges = await db
    .select()
    .from(rentCharges)
    .where(and(eq(rentCharges.organizationId, s.organizationId), inArray(rentCharges.leaseId, s.leaseIds)))
    .limit(TENANT_RECORD_READ_LIMIT);
  const sole = await soleTenantLeaseIds(s);
  const ownPayment =
    sole.length > 0
      ? or(
          eq(rentPayments.payorTenantId, s.tenantId),
          and(isNull(rentPayments.payorTenantId), inArray(rentPayments.leaseId, sole)),
        )
      : eq(rentPayments.payorTenantId, s.tenantId);
  const payments = await db
    .select()
    .from(rentPayments)
    .where(and(eq(rentPayments.organizationId, s.organizationId), inArray(rentPayments.leaseId, s.leaseIds), ownPayment))
    .limit(TENANT_RECORD_READ_LIMIT);
  return { chargeRows: charges, paymentRows: payments };
}

export async function tenantDepositRows(s: TenantSubject) {
  return db
    .select()
    .from(securityDeposits)
    .where(and(eq(securityDeposits.tenantId, s.tenantId), eq(securityDeposits.organizationId, s.organizationId)))
    .limit(TENANT_RECORD_READ_LIMIT);
}

export async function tenantPropertyConditionRows(s: TenantSubject) {
  const tickets = await db
    .select()
    .from(maintenanceTickets)
    .where(
      and(eq(maintenanceTickets.submittedByTenantId, s.tenantId), eq(maintenanceTickets.organizationId, s.organizationId)),
    )
    .limit(TENANT_RECORD_READ_LIMIT);
  const inspections = await db
    .select()
    .from(moveInspections)
    .where(and(eq(moveInspections.tenantId, s.tenantId), eq(moveInspections.organizationId, s.organizationId)))
    .limit(TENANT_RECORD_READ_LIMIT);
  return { ticketRows: tickets, inspectionRows: inspections };
}
