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

import { and, asc, eq } from "drizzle-orm";
import { db } from "../db";
import {
  rentalUnits, tenants, rentalLeases, leaseTenants, propertyExpenses, reservations,
  rehabs, rehabLineItems, permitChecklists, permitGates,
  camExpensePools, leaseRentSchedule,
  type CamExpensePool, type InsertCamExpensePool,
  type LeaseRentScheduleStep, type InsertLeaseRentScheduleStep,
  type RentalUnit, type InsertRentalUnit,
  type Tenant, type InsertTenant,
  type RentalLease, type InsertRentalLease,
  type LeaseTenant, type InsertLeaseTenant,
  type PropertyExpense, type InsertPropertyExpense,
  type Reservation, type InsertReservation,
  type Rehab, type InsertRehab,
  type RehabLineItem, type InsertRehabLineItem,
  type PermitChecklist, type InsertPermitChecklist,
  type PermitGate, type InsertPermitGate,
} from "@shared/schema";
import type { DatabaseStorage } from "../storage";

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
  async createPermitGate(this: DatabaseStorage, data: InsertPermitGate): Promise<PermitGate> {
    const [row] = await db.insert(permitGates).values(data).returning();
    return row;
  },
  async getPermitGates(this: DatabaseStorage, orgId: number, checklistId: string): Promise<PermitGate[]> {
    return db.select().from(permitGates)
      .where(and(eq(permitGates.organizationId, orgId), eq(permitGates.checklistId, checklistId)))
      .orderBy(asc(permitGates.sequence));
  },
};

export type SampleSeedRepo = typeof sampleSeedRepo;
