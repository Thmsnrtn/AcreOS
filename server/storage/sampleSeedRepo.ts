// Sample-seed data layer — the create/read paths the onboarding sample
// seeder (server/services/onboarding/sampleSeeder.ts) needs for the
// vertical-deep rows its fixture sets carry beyond leads/properties/
// deals/notes: rental units + leases + tenants (multifamily MF-DEF-2),
// property expenses (the measured NOI ledger), rehabs + line items
// (fix-and-flip FF-DEF-4), and permit checklists + gates (developer
// DEV-DEF-2).
//
// Until this repo existed these entities were written ONLY by their
// routes, directly against `db` — the seeder had no storage path to them,
// which is exactly why the three sample sets above shipped empty on their
// verticals' core surfaces. The methods here are thin, org-scoped
// insert/read pairs in the same shape as every other repo module; all
// fixture content and idempotency policy lives in the seeder.

import { and, asc, count, eq, inArray, like } from "drizzle-orm";
import { db } from "../db";
import {
  rentalUnits, tenants, rentalLeases, leaseTenants, propertyExpenses, reservations,
  rentCharges, rentPayments, rentPaymentAllocations, securityDeposits,
  rehabs, rehabLineItems, permitChecklists, permitGates,
  camExpensePools, leaseRentSchedule,
  type CamExpensePool, type InsertCamExpensePool,
  type LeaseRentScheduleStep, type InsertLeaseRentScheduleStep,
  taxCertificates, taxSaleAuctions, taxSaleListings, noteQuietTitleCases, quietTitleSteps,
  type RentalUnit, type InsertRentalUnit,
  type Tenant, type InsertTenant,
  type RentalLease, type InsertRentalLease,
  type LeaseTenant, type InsertLeaseTenant,
  type PropertyExpense, type InsertPropertyExpense,
  type Reservation, type InsertReservation,
  type RentCharge, type InsertRentCharge,
  type RentPayment, type InsertRentPayment,
  type RentPaymentAllocation, type InsertRentPaymentAllocation,
  type SecurityDeposit, type InsertSecurityDeposit,
  type Rehab, type InsertRehab,
  type RehabLineItem, type InsertRehabLineItem,
  type PermitChecklist, type InsertPermitChecklist,
  type PermitGate, type InsertPermitGate,
  type TaxCertificate, type InsertTaxCertificate,
} from "@shared/schema";
import type { DatabaseStorage } from "../storage";

const SAMPLE_APN_LIKE = "SAMPLE-%"; // mirrors SAMPLE_APN_PREFIX in sampleSeeder.ts

export type SampleTaxAuctionInsert = typeof taxSaleAuctions.$inferInsert;
export type SampleTaxListingInsert = typeof taxSaleListings.$inferInsert;
export type SampleQuietTitleCaseInsert = typeof noteQuietTitleCases.$inferInsert;

export interface SampleTaxCounts {
  taxCertificates: number;
  taxSaleAuctions: number;
  taxSaleListings: number;
  quietTitleCases: number;
  quietTitleSteps: number;
}

export const sampleSeedRepo = {
  // ── Rental units / tenants / leases ──────────────────────────────────
  async createRentalUnit(this: DatabaseStorage, data: InsertRentalUnit): Promise<RentalUnit> {
    const [row] = await db.insert(rentalUnits).values(data).returning();
    return row;
  },
  async getRentalUnits(this: DatabaseStorage, orgId: number, propertyId: number): Promise<RentalUnit[]> {
    return db.select().from(rentalUnits)
      .where(and(eq(rentalUnits.organizationId, orgId), eq(rentalUnits.propertyId, propertyId)))
      .orderBy(asc(rentalUnits.label));
  },
  async createTenant(this: DatabaseStorage, data: InsertTenant): Promise<Tenant> {
    const [row] = await db.insert(tenants).values(data).returning();
    return row;
  },
  async createRentalLease(this: DatabaseStorage, data: InsertRentalLease): Promise<RentalLease> {
    const [row] = await db.insert(rentalLeases).values(data).returning();
    return row;
  },
  async getRentalLeases(this: DatabaseStorage, orgId: number, propertyId: number): Promise<RentalLease[]> {
    return db.select().from(rentalLeases)
      .where(and(eq(rentalLeases.organizationId, orgId), eq(rentalLeases.propertyId, propertyId)));
  },
  /**
   * Hard-delete rental leases (org-scoped). Used ONLY by the sample clear path:
   * `deleteProperty` is a soft delete (status = 'deleted'), so the leases, units
   * and expenses on a cleared sample parcel do not cascade away — left alone
   * they would list as live leases on a parcel nobody can see.
   */
  async deleteRentalLeases(this: DatabaseStorage, orgId: number, leaseIds: string[]): Promise<void> {
    if (leaseIds.length === 0) return;
    // Rent-escalation steps first. The schema declares the step → lease FK
    // ON DELETE CASCADE, but the clear path does not lean on a cascade it
    // cannot see: children are removed by name, then the parent.
    await db.delete(leaseRentSchedule)
      .where(and(eq(leaseRentSchedule.organizationId, orgId), inArray(leaseRentSchedule.leaseId, leaseIds)));
    await db.delete(rentalLeases)
      .where(and(eq(rentalLeases.organizationId, orgId), inArray(rentalLeases.id, leaseIds)));
  },
  /** Hard-delete the rental units of the given (sample) properties. */
  async deleteRentalUnitsForProperties(this: DatabaseStorage, orgId: number, propertyIds: number[]): Promise<void> {
    if (propertyIds.length === 0) return;
    await db.delete(rentalUnits)
      .where(and(eq(rentalUnits.organizationId, orgId), inArray(rentalUnits.propertyId, propertyIds)));
  },
  /** Hard-delete the expense ledger of the given (sample) properties. */
  async deletePropertyExpensesForProperties(this: DatabaseStorage, orgId: number, propertyIds: number[]): Promise<void> {
    if (propertyIds.length === 0) return;
    await db.delete(propertyExpenses)
      .where(and(eq(propertyExpenses.organizationId, orgId), inArray(propertyExpenses.propertyId, propertyIds)));
  },
  async getTenants(this: DatabaseStorage, orgId: number): Promise<Tenant[]> {
    return db.select().from(tenants).where(eq(tenants.organizationId, orgId));
  },
  async deleteTenant(this: DatabaseStorage, id: string, orgId: number): Promise<void> {
    await db.delete(tenants).where(and(eq(tenants.id, id), eq(tenants.organizationId, orgId)));
  },
  async deleteLeaseTenantsByLease(this: DatabaseStorage, orgId: number, leaseId: string): Promise<void> {
    await db.delete(leaseTenants)
      .where(and(eq(leaseTenants.organizationId, orgId), eq(leaseTenants.leaseId, leaseId)));
  },
  async createLeaseTenant(this: DatabaseStorage, data: InsertLeaseTenant): Promise<LeaseTenant> {
    const [row] = await db.insert(leaseTenants).values(data).returning();
    return row;
  },
  async getLeaseTenants(this: DatabaseStorage, orgId: number): Promise<LeaseTenant[]> {
    return db.select().from(leaseTenants).where(eq(leaseTenants.organizationId, orgId));
  },

  // ── Rent ledger: charges, payments, allocations, deposit records ─────
  // None of these four carries a property FK (they key on the lease id with
  // no constraint), so deleting a sample property does NOT cascade to them:
  // the clear path removes them explicitly through deleteRentLedgerForLeases.
  async createRentCharge(this: DatabaseStorage, data: InsertRentCharge): Promise<RentCharge> {
    const [row] = await db.insert(rentCharges).values(data).returning();
    return row;
  },
  async createRentPayment(this: DatabaseStorage, data: InsertRentPayment): Promise<RentPayment> {
    const [row] = await db.insert(rentPayments).values(data).returning();
    return row;
  },
  async createRentPaymentAllocation(
    this: DatabaseStorage,
    data: InsertRentPaymentAllocation,
  ): Promise<RentPaymentAllocation> {
    const [row] = await db.insert(rentPaymentAllocations).values(data).returning();
    return row;
  },
  async createSecurityDeposit(this: DatabaseStorage, data: InsertSecurityDeposit): Promise<SecurityDeposit> {
    const [row] = await db.insert(securityDeposits).values(data).returning();
    return row;
  },
  /** Every rent-ledger row of the given leases (org-scoped). */
  async getRentLedgerForLeases(
    this: DatabaseStorage,
    orgId: number,
    leaseIds: string[],
  ): Promise<{
    charges: RentCharge[];
    payments: RentPayment[];
    allocations: RentPaymentAllocation[];
    deposits: SecurityDeposit[];
  }> {
    if (leaseIds.length === 0) return { charges: [], payments: [], allocations: [], deposits: [] };
    const [charges, payments, allocations, deposits] = await Promise.all([
      db.select().from(rentCharges)
        .where(and(eq(rentCharges.organizationId, orgId), inArray(rentCharges.leaseId, leaseIds))),
      db.select().from(rentPayments)
        .where(and(eq(rentPayments.organizationId, orgId), inArray(rentPayments.leaseId, leaseIds))),
      db.select().from(rentPaymentAllocations)
        .where(and(eq(rentPaymentAllocations.organizationId, orgId), inArray(rentPaymentAllocations.leaseId, leaseIds))),
      db.select().from(securityDeposits)
        .where(and(eq(securityDeposits.organizationId, orgId), inArray(securityDeposits.leaseId, leaseIds))),
    ]);
    return { charges, payments, allocations, deposits };
  },
  /** Delete the rent ledger of the given (sample) leases, children first. */
  async deleteRentLedgerForLeases(this: DatabaseStorage, orgId: number, leaseIds: string[]): Promise<void> {
    if (leaseIds.length === 0) return;
    await db.delete(rentPaymentAllocations)
      .where(and(eq(rentPaymentAllocations.organizationId, orgId), inArray(rentPaymentAllocations.leaseId, leaseIds)));
    await db.delete(rentPayments)
      .where(and(eq(rentPayments.organizationId, orgId), inArray(rentPayments.leaseId, leaseIds)));
    await db.delete(rentCharges)
      .where(and(eq(rentCharges.organizationId, orgId), inArray(rentCharges.leaseId, leaseIds)));
    await db.delete(securityDeposits)
      .where(and(eq(securityDeposits.organizationId, orgId), inArray(securityDeposits.leaseId, leaseIds)));
  },

  // ── Property expenses (measured NOI ledger) ──────────────────────────
  async createPropertyExpense(this: DatabaseStorage, data: InsertPropertyExpense): Promise<PropertyExpense> {
    const [row] = await db.insert(propertyExpenses).values(data).returning();
    return row;
  },
  async getPropertyExpenses(this: DatabaseStorage, orgId: number, propertyId: number): Promise<PropertyExpense[]> {
    return db.select().from(propertyExpenses)
      .where(and(eq(propertyExpenses.organizationId, orgId), eq(propertyExpenses.propertyId, propertyId)))
      .orderBy(asc(propertyExpenses.incurredOn));
  },

  // ── Short-term-rental stays (STR-DEF-2) ──────────────────────────────
  async createReservation(this: DatabaseStorage, data: InsertReservation): Promise<Reservation> {
    const [row] = await db.insert(reservations).values(data).returning();
    return row;
  },
  async getReservations(this: DatabaseStorage, orgId: number, propertyId: number): Promise<Reservation[]> {
    return db.select().from(reservations)
      .where(and(eq(reservations.organizationId, orgId), eq(reservations.propertyId, propertyId)))
      .orderBy(asc(reservations.checkIn));
  },
  /** Hard-delete the recorded stays of the given (sample) properties. */
  async deleteReservationsForProperties(this: DatabaseStorage, orgId: number, propertyIds: number[]): Promise<void> {
    if (propertyIds.length === 0) return;
    await db.delete(reservations)
      .where(and(eq(reservations.organizationId, orgId), inArray(reservations.propertyId, propertyIds)));
  },

  // ── Commercial: CAM pools + rent-escalation steps (COM-DEF-1) ────────
  async createCamExpensePool(this: DatabaseStorage, data: InsertCamExpensePool): Promise<CamExpensePool> {
    const [row] = await db.insert(camExpensePools).values(data).returning();
    return row;
  },
  async getCamExpensePools(this: DatabaseStorage, orgId: number, propertyId: number): Promise<CamExpensePool[]> {
    return db.select().from(camExpensePools)
      .where(and(eq(camExpensePools.organizationId, orgId), eq(camExpensePools.propertyId, propertyId)))
      .orderBy(asc(camExpensePools.periodStart));
  },
  /** Hard-delete the CAM expense pools of the given (sample) properties. */
  async deleteCamExpensePoolsForProperties(this: DatabaseStorage, orgId: number, propertyIds: number[]): Promise<void> {
    if (propertyIds.length === 0) return;
    await db.delete(camExpensePools)
      .where(and(eq(camExpensePools.organizationId, orgId), inArray(camExpensePools.propertyId, propertyIds)));
  },
  async createLeaseRentScheduleStep(
    this: DatabaseStorage,
    data: InsertLeaseRentScheduleStep,
  ): Promise<LeaseRentScheduleStep> {
    const [row] = await db.insert(leaseRentSchedule).values(data).returning();
    return row;
  },
  async getLeaseRentSchedule(this: DatabaseStorage, orgId: number, leaseId: string): Promise<LeaseRentScheduleStep[]> {
    return db.select().from(leaseRentSchedule)
      .where(and(eq(leaseRentSchedule.organizationId, orgId), eq(leaseRentSchedule.leaseId, leaseId)))
      .orderBy(asc(leaseRentSchedule.effectiveMonth));
  },

  // ── Rehabs + line items ──────────────────────────────────────────────
  async createRehab(this: DatabaseStorage, data: InsertRehab): Promise<Rehab> {
    const [row] = await db.insert(rehabs).values(data).returning();
    return row;
  },
  async getRehabs(this: DatabaseStorage, orgId: number, propertyId: number): Promise<Rehab[]> {
    return db.select().from(rehabs)
      .where(and(eq(rehabs.organizationId, orgId), eq(rehabs.propertyId, propertyId)));
  },
  async createRehabLineItem(this: DatabaseStorage, data: InsertRehabLineItem): Promise<RehabLineItem> {
    const [row] = await db.insert(rehabLineItems).values(data).returning();
    return row;
  },
  async getRehabLineItems(this: DatabaseStorage, orgId: number, rehabId: string): Promise<RehabLineItem[]> {
    return db.select().from(rehabLineItems)
      .where(and(eq(rehabLineItems.organizationId, orgId), eq(rehabLineItems.rehabId, rehabId)))
      .orderBy(asc(rehabLineItems.sequence));
  },
  /** Hard-delete the rehabs of the given (sample) properties, line items first. */
  async deleteRehabsForProperties(this: DatabaseStorage, orgId: number, propertyIds: number[]): Promise<void> {
    if (propertyIds.length === 0) return;
    const rows = await db.select({ id: rehabs.id }).from(rehabs)
      .where(and(eq(rehabs.organizationId, orgId), inArray(rehabs.propertyId, propertyIds)));
    const rehabIds = rows.map((r) => r.id);
    if (rehabIds.length === 0) return;
    await db.delete(rehabLineItems)
      .where(and(eq(rehabLineItems.organizationId, orgId), inArray(rehabLineItems.rehabId, rehabIds)));
    await db.delete(rehabs)
      .where(and(eq(rehabs.organizationId, orgId), inArray(rehabs.id, rehabIds)));
  },

  // ── Permit checklists + gates ────────────────────────────────────────
  async createPermitChecklist(this: DatabaseStorage, data: InsertPermitChecklist): Promise<PermitChecklist> {
    const [row] = await db.insert(permitChecklists).values(data).returning();
    return row;
  },
  async getPermitChecklists(this: DatabaseStorage, orgId: number, parentParcelId: number): Promise<PermitChecklist[]> {
    return db.select().from(permitChecklists)
      .where(and(eq(permitChecklists.organizationId, orgId), eq(permitChecklists.parentParcelId, parentParcelId)))
      .orderBy(asc(permitChecklists.createdAt));
  },
  /** Hard-delete the permit checklists of the given (sample) parent parcels, gates first. */
  async deletePermitChecklistsForProperties(this: DatabaseStorage, orgId: number, propertyIds: number[]): Promise<void> {
    if (propertyIds.length === 0) return;
    const rows = await db.select({ id: permitChecklists.id }).from(permitChecklists)
      .where(and(eq(permitChecklists.organizationId, orgId), inArray(permitChecklists.parentParcelId, propertyIds)));
    const checklistIds = rows.map((r) => r.id);
    if (checklistIds.length === 0) return;
    await db.delete(permitGates)
      .where(and(eq(permitGates.organizationId, orgId), inArray(permitGates.checklistId, checklistIds)));
    await db.delete(permitChecklists)
      .where(and(eq(permitChecklists.organizationId, orgId), inArray(permitChecklists.id, checklistIds)));
  },
  async createPermitGate(this: DatabaseStorage, data: InsertPermitGate): Promise<PermitGate> {
    const [row] = await db.insert(permitGates).values(data).returning();
    return row;
  },
  async getPermitGates(this: DatabaseStorage, orgId: number, checklistId: string): Promise<PermitGate[]> {
    return db.select().from(permitGates)
      .where(and(eq(permitGates.organizationId, orgId), eq(permitGates.checklistId, checklistId)))
      .orderBy(asc(permitGates.sequence));
  },
  // ── Tax persona (tax_lien_deed): certificates, sale + lots, quiet title ──
  // Every row is marked by an APN starting "SAMPLE-" (the same marker sample
  // parcels use) and every read/delete below is org-scoped AND marker-scoped,
  // so a customer's own certificates can never be touched.
  async createTaxCertificate(this: DatabaseStorage, data: InsertTaxCertificate): Promise<TaxCertificate> {
    const [row] = await db.insert(taxCertificates).values(data).returning();
    return row;
  },
  async getSampleTaxCertificates(this: DatabaseStorage, orgId: number): Promise<TaxCertificate[]> {
    return db.select().from(taxCertificates)
      .where(and(eq(taxCertificates.organizationId, orgId), like(taxCertificates.apn, SAMPLE_APN_LIKE)));
  },
  async createSampleTaxAuction(this: DatabaseStorage, data: SampleTaxAuctionInsert): Promise<{ id: number }> {
    const [row] = await db.insert(taxSaleAuctions).values(data).returning({ id: taxSaleAuctions.id });
    return row;
  },
  async createSampleTaxListing(this: DatabaseStorage, data: SampleTaxListingInsert): Promise<{ id: number }> {
    const [row] = await db.insert(taxSaleListings).values(data).returning({ id: taxSaleListings.id });
    return row;
  },
  async getSampleTaxListings(this: DatabaseStorage, orgId: number): Promise<Array<{ id: number; apn: string; auctionId: number | null }>> {
    return db.select({ id: taxSaleListings.id, apn: taxSaleListings.apn, auctionId: taxSaleListings.auctionId })
      .from(taxSaleListings)
      .where(and(eq(taxSaleListings.organizationId, orgId), like(taxSaleListings.apn, SAMPLE_APN_LIKE)));
  },
  async createSampleQuietTitleCase(
    this: DatabaseStorage,
    data: SampleQuietTitleCaseInsert,
    steps: Array<{ stepKey: (typeof quietTitleSteps.$inferInsert)["stepKey"]; completedAt?: Date | null }>,
  ): Promise<{ id: string }> {
    const [c] = await db.insert(noteQuietTitleCases).values(data).returning({ id: noteQuietTitleCases.id });
    await db.insert(quietTitleSteps).values(steps.map((st) => ({
      organizationId: data.organizationId,
      caseId: c.id,
      stepKey: st.stepKey,
      requiredByDate: null,
      completedAt: st.completedAt ?? null,
    })));
    return c;
  },
  async getSampleQuietTitleCases(this: DatabaseStorage, orgId: number): Promise<Array<{ id: string }>> {
    return db.select({ id: noteQuietTitleCases.id }).from(noteQuietTitleCases)
      .where(and(eq(noteQuietTitleCases.organizationId, orgId), like(noteQuietTitleCases.apn, SAMPLE_APN_LIKE)));
  },
  async countSampleTaxRows(this: DatabaseStorage, orgId: number): Promise<SampleTaxCounts> {
    const certs = await this.getSampleTaxCertificates(orgId);
    const listings = await this.getSampleTaxListings(orgId);
    const cases = await this.getSampleQuietTitleCases(orgId);
    const auctionIds = [...new Set(listings.map((l) => l.auctionId).filter((x): x is number => x != null))];
    let steps = 0;
    if (cases.length > 0) {
      const [r] = await db.select({ n: count() }).from(quietTitleSteps)
        .where(and(eq(quietTitleSteps.organizationId, orgId), inArray(quietTitleSteps.caseId, cases.map((c) => c.id))));
      steps = Number(r?.n ?? 0);
    }
    return {
      taxCertificates: certs.length,
      taxSaleAuctions: auctionIds.length,
      taxSaleListings: listings.length,
      quietTitleCases: cases.length,
      quietTitleSteps: steps,
    };
  },
  /**
   * Remove exactly the sample tax rows. Order matters: steps → cases →
   * certificates → listings (bid-log cascades) → the sale itself, and a sale is
   * removed only when nothing but sample lots hung off it.
   */
  async deleteSampleTaxRows(this: DatabaseStorage, orgId: number): Promise<SampleTaxCounts> {
    const before = await this.countSampleTaxRows(orgId);
    const cases = await this.getSampleQuietTitleCases(orgId);
    if (cases.length > 0) {
      const ids = cases.map((c) => c.id);
      await db.delete(quietTitleSteps).where(and(eq(quietTitleSteps.organizationId, orgId), inArray(quietTitleSteps.caseId, ids)));
      await db.delete(noteQuietTitleCases).where(and(eq(noteQuietTitleCases.organizationId, orgId), inArray(noteQuietTitleCases.id, ids)));
    }
    await db.delete(taxCertificates)
      .where(and(eq(taxCertificates.organizationId, orgId), like(taxCertificates.apn, SAMPLE_APN_LIKE)));
    const listings = await this.getSampleTaxListings(orgId);
    if (listings.length > 0) {
      await db.delete(taxSaleListings)
        .where(and(eq(taxSaleListings.organizationId, orgId), inArray(taxSaleListings.id, listings.map((l) => l.id))));
    }
    const auctionIds = [...new Set(listings.map((l) => l.auctionId).filter((x): x is number => x != null))];
    for (const auctionId of auctionIds) {
      const [left] = await db.select({ n: count() }).from(taxSaleListings)
        .where(and(eq(taxSaleListings.organizationId, orgId), eq(taxSaleListings.auctionId, auctionId)));
      if (Number(left?.n ?? 0) === 0) {
        await db.delete(taxSaleAuctions)
          .where(and(eq(taxSaleAuctions.organizationId, orgId), eq(taxSaleAuctions.id, auctionId)));
      }
    }
    return before;
  },
};

export type SampleSeedRepo = typeof sampleSeedRepo;
