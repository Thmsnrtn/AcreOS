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
import { liveRehab } from "./liveRehabs";
import {
  rentalUnits, tenants, rentalLeases, leaseTenants, propertyExpenses, reservations,
  rentCharges, rentPayments, rentPaymentAllocations, securityDeposits,
  rehabs, rehabLineItems, permitChecklists, permitGates,
  camExpensePools, leaseRentSchedule, meterReads, utilityBills,
  subdivisionPlans, lotBasisAllocations, lotPricingRules, properties,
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
import { SAMPLE_APN_LIKE } from "../services/onboarding/sampleMarkers";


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
  /**
   * Hard-delete the given rental units (org-scoped). Used ONLY by the
   * sample clear path, with the ids the seeder recorded at seed time: a
   * unit is sample data because the seeder created it, never merely
   * because it sits on a sample property (STR-1 / COM-1 / audit N1 on
   * PR #1115). The clear additionally keeps any recorded unit a surviving
   * record still references, so this is only ever called with units
   * nothing surviving points at.
   */
  async deleteRentalUnitsByIds(this: DatabaseStorage, orgId: number, unitIds: string[]): Promise<void> {
    if (unitIds.length === 0) return;
    await db.delete(rentalUnits)
      .where(and(eq(rentalUnits.organizationId, orgId), inArray(rentalUnits.id, unitIds)));
  },
  /**
   * Which of the given units carry child records of their own — meter
   * reads (which CASCADE from the unit: a read has no meaning without its
   * meter) or utility bills. The sample clear keeps a recorded unit that
   * carries either: those rows are the customer's own records, written
   * against the unit after seeding, and no schema intent discards them.
   */
  async getUnitIdsWithChildRecords(this: DatabaseStorage, orgId: number, unitIds: string[]): Promise<string[]> {
    if (unitIds.length === 0) return [];
    const [reads, bills] = await Promise.all([
      db.select({ unitId: meterReads.unitId }).from(meterReads)
        .where(and(eq(meterReads.organizationId, orgId), inArray(meterReads.unitId, unitIds))),
      db.select({ unitId: utilityBills.unitId }).from(utilityBills)
        .where(and(eq(utilityBills.organizationId, orgId), inArray(utilityBills.unitId, unitIds))),
    ]);
    return [...new Set([...reads.map((r) => r.unitId), ...bills.map((b) => b.unitId).filter((id): id is string => id !== null)])];
  },
  /** Hard-delete the given property-expense rows (org-scoped), by recorded id only. */
  async deletePropertyExpensesByIds(this: DatabaseStorage, orgId: number, expenseIds: string[]): Promise<void> {
    if (expenseIds.length === 0) return;
    await db.delete(propertyExpenses)
      .where(and(eq(propertyExpenses.organizationId, orgId), inArray(propertyExpenses.id, expenseIds)));
  },
  async getTenants(this: DatabaseStorage, orgId: number): Promise<Tenant[]> {
    return db.select().from(tenants).where(eq(tenants.organizationId, orgId));
  },
  /**
   * Hard-delete a SAMPLE tenant: a row the sample seeder wrote itself
   * (source_channel 'sample_data'), never a real person. This is the one raw
   * tenant delete in the codebase. A real tenant is deleted only by erasure
   * (founder ruling 14; DELETE /api/tenants/:id), and the predicate below
   * makes this a no-op for any row the seeder did not mark.
   */
  async deleteSampleTenant(this: DatabaseStorage, id: string, orgId: number): Promise<void> {
    await db.delete(tenants).where(
      and(eq(tenants.id, id), eq(tenants.organizationId, orgId), eq(tenants.sourceChannel, "sample_data")),
    );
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
  /**
   * Hard-delete the given stays (org-scoped), by recorded id only: a
   * customer's own booking on a sample parcel is not sample data and is
   * never in the recorded set (STR-1).
   */
  async deleteReservationsByIds(this: DatabaseStorage, orgId: number, reservationIds: string[]): Promise<void> {
    if (reservationIds.length === 0) return;
    await db.delete(reservations)
      .where(and(eq(reservations.organizationId, orgId), inArray(reservations.id, reservationIds)));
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
  /** Hard-delete the given CAM expense pools (org-scoped), by recorded id only (COM-1). */
  async deleteCamExpensePoolsByIds(this: DatabaseStorage, orgId: number, poolIds: string[]): Promise<void> {
    if (poolIds.length === 0) return;
    await db.delete(camExpensePools)
      .where(and(eq(camExpensePools.organizationId, orgId), inArray(camExpensePools.id, poolIds)));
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
  /**
   * Hard-delete the given rehabs (org-scoped), line items first. Used ONLY by
   * the sample clear path, with the ids the seeder recorded at seed time
   * (FF-01): a rehab is sample data because the seeder created it, never
   * merely because it sits on a sample property — a customer's own rehab
   * project on a sample parcel is not in the recorded set and survives the
   * clear. The rehab's remaining children (bids, draws, holding entries,
   * change orders) cascade from the rehab delete exactly as they did when
   * this deletion was keyed by property. One the customer already deleted is
   * left: its row holds a status log the database never lets go of.
   */
  async deleteRehabsByIds(this: DatabaseStorage, orgId: number, rehabIds: string[]): Promise<void> {
    if (rehabIds.length === 0) return;
    await db.delete(rehabLineItems)
      .where(and(eq(rehabLineItems.organizationId, orgId), inArray(rehabLineItems.rehabId, rehabIds)));
    await db.delete(rehabs)
      .where(and(eq(rehabs.organizationId, orgId), inArray(rehabs.id, rehabIds), liveRehab()));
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
  /** Hard-delete the given permit checklists (org-scoped), gates first, by recorded id only. */
  async deletePermitChecklistsByIds(this: DatabaseStorage, orgId: number, checklistIds: string[]): Promise<void> {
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

  // ── Subdivision children of a parent parcel (DEV-3) ──────────────────
  /**
   * The subdivision working papers hanging off the given parent parcels:
   * plans, lot basis allocations and parent-scoped pricing rules — plus
   * the child-lot properties split off them. All three paper families
   * declare parentParcelId ON DELETE CASCADE in the schema: they are
   * attributes of the parent tract with no meaning once it is gone, and
   * they survive the sample clear today only because the property delete
   * is SOFT, so the cascade never fires and the org-wide economics
   * roll-up keeps counting them (DEV-3). Child lots are the opposite
   * design — properties.parentParcelId is ON DELETE SET NULL — so they
   * are reported here for the clear to log, never swept.
   */
  async getSubdivisionChildrenForParents(
    this: DatabaseStorage,
    orgId: number,
    parentIds: number[],
  ): Promise<{
    planIds: string[];
    basisAllocationIds: string[];
    pricingRuleIds: string[];
    childLots: Array<{ id: number; apn: string | null }>;
  }> {
    if (parentIds.length === 0) {
      return { planIds: [], basisAllocationIds: [], pricingRuleIds: [], childLots: [] };
    }
    const [plans, basis, pricing, lots] = await Promise.all([
      db.select({ id: subdivisionPlans.id }).from(subdivisionPlans)
        .where(and(eq(subdivisionPlans.organizationId, orgId), inArray(subdivisionPlans.parentParcelId, parentIds))),
      db.select({ id: lotBasisAllocations.id }).from(lotBasisAllocations)
        .where(and(eq(lotBasisAllocations.organizationId, orgId), inArray(lotBasisAllocations.parentParcelId, parentIds))),
      db.select({ id: lotPricingRules.id }).from(lotPricingRules)
        .where(and(eq(lotPricingRules.organizationId, orgId), inArray(lotPricingRules.parentParcelId, parentIds))),
      db.select({ id: properties.id, apn: properties.apn }).from(properties)
        .where(and(eq(properties.organizationId, orgId), inArray(properties.parentParcelId, parentIds))),
    ]);
    return {
      planIds: plans.map((r) => r.id),
      basisAllocationIds: basis.map((r) => r.id),
      pricingRuleIds: pricing.map((r) => r.id),
      childLots: lots,
    };
  },
  /**
   * Hard-delete the parent-cascade subdivision papers of the given
   * parent parcels (org-scoped): basis allocations, pricing rules and
   * plans. Child-lot properties are NOT touched — their parent link
   * SET-NULLs by schema design and the lots survive as standalone
   * parcels (DEV-3 adjudication, named in the seam PR).
   */
  async deleteSubdivisionChildrenForParents(this: DatabaseStorage, orgId: number, parentIds: number[]): Promise<void> {
    if (parentIds.length === 0) return;
    await db.delete(lotBasisAllocations)
      .where(and(eq(lotBasisAllocations.organizationId, orgId), inArray(lotBasisAllocations.parentParcelId, parentIds)));
    await db.delete(lotPricingRules)
      .where(and(eq(lotPricingRules.organizationId, orgId), inArray(lotPricingRules.parentParcelId, parentIds)));
    await db.delete(subdivisionPlans)
      .where(and(eq(subdivisionPlans.organizationId, orgId), inArray(subdivisionPlans.parentParcelId, parentIds)));
  },
};

export type SampleSeedRepo = typeof sampleSeedRepo;
