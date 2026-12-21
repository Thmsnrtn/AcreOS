/**
 * Consolidated sample-data seeder (server/services/onboarding/sampleSeeder.ts).
 *
 * Locks in the contract the onboarding rebuild converges on:
 *   1. ALL 15 registered business types (shared/business-types.ts) get a
 *      tailored fixture set — no persona lands in a blank or mismatched set.
 *   2. Marker convention: every lead source="sample_data" + "sample" tag;
 *      every property apn "SAMPLE-*"; deals/notes attach only to sample
 *      properties. Same markers the legacy demo-clear flow keyed on.
 *   3. IDEMPOTENT: seeding twice never duplicates — the second call reports
 *      seeded:false with the existing counts.
 *   4. CLEARABLE: clearSampleDataForOrg removes exactly what seeding created
 *      and nothing else (real customer rows survive).
 *   5. No fabricated values: fixed fixture figures, valid continental-US
 *      coordinates (the Map door filters out coordinate-less parcels).
 *
 * Storage is fully mocked in-memory (this environment has no DATABASE_URL).
 * The mock's deleteProperty / deleteLead are SOFT deletes, exactly as the real
 * repos are (propertyRepo.deleteProperty sets status='deleted' and soft-deletes
 * the parcel's deals; leadRepo.deleteLead sets deletedAt): the row leaves the
 * list reads and NOTHING cascades. An earlier version of this mock emulated an
 * ON DELETE CASCADE from the property, which hid every row the clear path left
 * behind — reservations, CAM pools, rehabs, permit checklists, notes.
 */

import { isDealStatus } from "@shared/lifecycle/pipeline-status";
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// The commission seam, mocked at the module boundary (the real
// removeCommissionsForDeals is pinned against its sealed store by
// commissionSampleClear.test.ts). Records are plain rows keyed by dealId,
// exactly the shape the clear keys on.
vi.mock("../../server/services/commissionService", () => ({
  removeCommissionsForDeals: async (_orgId: number, dealIds: readonly number[]) => {
    mem.commission.calls.push([...dealIds]);
    const doomed = new Set(dealIds);
    const before = mem.commission.records.length;
    mem.commission.records = mem.commission.records.filter(
      (r) => !doomed.has(r.dealId as number),
    );
    return before - mem.commission.records.length;
  },
}));

interface Row {
  id: number;
  organizationId: number;
  [key: string]: unknown;
}

const mem = vi.hoisted(() => ({
  nextId: 1,
  orgs: new Map<number, Record<string, unknown>>(),
  leads: [] as Row[],
  properties: [] as Row[],
  deals: [] as Row[],
  notes: [] as Row[],
  rentalUnits: [] as Row[],
  tenants: [] as Row[],
  rentalLeases: [] as Row[],
  leaseTenants: [] as Row[],
  propertyExpenses: [] as Row[],
  reservations: [] as Row[],
  rentCharges: [] as Row[],
  rentPayments: [] as Row[],
  rentAllocations: [] as Row[],
  securityDeposits: [] as Row[],
  rehabs: [] as Row[],
  rehabLineItems: [] as Row[],
  permitChecklists: [] as Row[],
  permitGates: [] as Row[],
  camPools: [] as Row[],
  rentSchedule: [] as Row[],
  // Ids of units carrying child records (meter reads / utility bills) —
  // the mock's stand-in for the two child tables. A Set, not an array, so
  // the per-persona sweep's table census (computed from `mem`) never sees
  // it as a table the seeder must populate.
  unitChildRefs: new Set<string>(),
  // Subdivision working papers (plans / basis allocations / pricing
  // rules). One container object, not top-level arrays, for the same
  // census reason: the seeder never creates these rows (they are written
  // through the subdivision routes), so the sweep must not demand them.
  subdivision: {
    plans: [] as Row[],
    basisAllocations: [] as Row[],
    pricingRules: [] as Row[],
  },
  // Rows a SOFT delete hid from the list reads. They still exist in their
  // tables — which is the whole point: no FK cascade fires from them.
  softDeleted: { leads: [] as Row[], properties: [] as Row[], deals: [] as Row[] },
  // recorded_by each createNote call was given, by note id (a Map, not a table).
  noteRecordedBy: new Map<number, unknown>(),
  taxCertificates: [] as Row[],
  taxAuctions: [] as Row[],
  taxListings: [] as Row[],
  quietTitleCases: [] as Row[],
  quietTitleSteps: [] as Row[],
  teamMembers: [] as Row[],
  // Commission records (AG5-3) — deliberately a nested object, NOT a
  // top-level array: the records live in commissionService's sealed blob,
  // not in a storage table, so the mem-derived table census below must not
  // demand the seeder populate them.
  commission: {
    records: [] as Array<Record<string, unknown>>,
    calls: [] as number[][],
    // Train-4 composition pin (audit #1133 N3): deal ids the mock property
    // delete must NOT cascade-delete, simulating the recorded-ids clear
    // keeping a customer's deal on a sample parcel. Nested here, NOT a
    // top-level array: it is a test control, not a seeded table, so the
    // mem-derived table census below must not demand the seeder populate
    // it (same reasoning as the records themselves). Empty by default —
    // every other test sees the shipped cascade behaviour.
    keepSampleParcelDealIds: [] as number[],
  },
}));

// The seeder reads its own rows WHOLE (DEFECT-0171) through sampleBookReads,
// not through the capped list getters. Same in-memory rows, same predicates:
// mem holds only live rows (deletes move a row to mem.softDeleted).
vi.mock("../../server/storage/sampleBookReads", () => ({
  async sampleLeadsInBook(orgId: number, source: string) {
    return mem.leads
      .filter((l) => l.organizationId === orgId && l.source === source)
      .map((l) => ({ id: l.id as number, email: (l.email as string | null) ?? null }));
  },
  async samplePropertiesInBook(orgId: number, prefix: string) {
    return mem.properties
      .filter((p) => p.organizationId === orgId && typeof p.apn === "string" && p.apn.startsWith(prefix))
      .map((p) => ({ id: p.id as number, apn: p.apn as string }));
  },
  async dealsOnParcels(orgId: number, propertyIds: number[]) {
    return mem.deals.filter((d) => d.organizationId === orgId && propertyIds.includes(d.propertyId as number));
  },
  async notesOnParcels(orgId: number, propertyIds: number[]) {
    return mem.notes.filter((n) => n.organizationId === orgId && propertyIds.includes(n.propertyId as number));
  },
  async listedDealIds(orgId: number, dealIds: number[]) {
    return new Set(
      mem.deals.filter((d) => d.organizationId === orgId && dealIds.includes(d.id as number)).map((d) => d.id as number),
    );
  },
}));

vi.mock("../../server/storage", () => {
  const storage = {
    async getOrganization(id: number) {
      return mem.orgs.get(id);
    },
    async updateOrganization(id: number, updates: Record<string, unknown>) {
      const org = mem.orgs.get(id);
      if (!org) throw new Error("Organization not found");
      Object.assign(org, updates);
      return org;
    },
    async getLeads(orgId: number) {
      return mem.leads.filter((l) => l.organizationId === orgId);
    },
    async createLead(lead: Record<string, unknown>) {
      const row = { id: mem.nextId++, ...lead } as Row;
      mem.leads.push(row);
      return row;
    },
    async deleteLead(id: number, orgId?: number) {
      // Real: leadRepo.deleteLead sets deletedAt; getLeads filters it out.
      const gone = mem.leads.filter((l) => l.id === id && (orgId == null || l.organizationId === orgId));
      mem.softDeleted.leads.push(...gone);
      mem.leads = mem.leads.filter((l) => !gone.includes(l));
    },
    async getProperties(orgId: number) {
      return mem.properties.filter((p) => p.organizationId === orgId);
    },
    async createProperty(property: Record<string, unknown>) {
      const row = { id: mem.nextId++, ...property } as Row;
      mem.properties.push(row);
      return row;
    },
    async deleteProperty(id: number, orgId?: number, options?: { cascadeDeals?: boolean }) {
      // Real: propertyRepo.deleteProperty sets status='deleted' (getProperties
      // filters it out) and soft-deletes the parcel's deals. The property ROW
      // remains, so no ON DELETE CASCADE fires: units, leases, expenses,
      // stays, CAM pools, rehabs, permit checklists and notes are untouched
      // here, and the clear path must remove each of them by name.
      // The sample clear path passes { cascadeDeals: false } (TAX-03): it has
      // already soft-deleted the recorded sample deals via bulkDeleteDeals,
      // and a customer's own deal on the parcel must survive.
      const target = mem.properties.find(
        (p) => p.id === id && (orgId == null || p.organizationId === orgId),
      );
      if (!target) return;
      mem.properties = mem.properties.filter((p) => p !== target);
      mem.softDeleted.properties.push({ ...target, status: "deleted" });
      if (options?.cascadeDeals === false) return;
      const goneDeals = mem.deals.filter(
        (d) =>
          d.propertyId === id &&
          (orgId == null || d.organizationId === orgId) &&
          !mem.commission.keepSampleParcelDealIds.includes(d.id),
      );
      mem.softDeleted.deals.push(...goneDeals.map((d) => ({ ...d, status: "deleted" })));
      mem.deals = mem.deals.filter((d) => !goneDeals.includes(d));
    },
    async getTeamMembers(orgId: number) {
      return mem.teamMembers.filter((m) => m.organizationId === orgId);
    },
    async bulkDeleteDeals(orgId: number, ids: number[]) {
      // Real: dealRepo.bulkDeleteDeals soft-deletes by id (org-scoped) and
      // retracts closed-deal comps; returns the id count.
      const gone = mem.deals.filter((d) => d.organizationId === orgId && ids.includes(d.id));
      mem.softDeleted.deals.push(...gone.map((d) => ({ ...d, status: "deleted" })));
      mem.deals = mem.deals.filter((d) => !gone.includes(d));
      return ids.length;
    },
    async getDeals(orgId: number) {
      return mem.deals.filter((d) => d.organizationId === orgId);
    },
    async createDeal(deal: Record<string, unknown>) {
      const row = { id: mem.nextId++, ...deal } as Row;
      mem.deals.push(row);
      return row;
    },
    async getNotes(orgId: number) {
      return mem.notes.filter((n) => n.organizationId === orgId);
    },
    async createNote(note: Record<string, unknown>, opts?: { recordedBy?: string }) {
      const row = { id: mem.nextId++, ...note } as Row;
      mem.notes.push(row);
      mem.noteRecordedBy.set(row.id as number, opts?.recordedBy);
      return row;
    },
    async purgeSampleNote(id: number, orgId: number) {
      mem.notes = mem.notes.filter(
        (n) => !(n.id === id && n.organizationId === orgId),
      );
    },
    // ── Vertical-deep rows (sampleSeedRepo shape) ──────────────────────
    async createRentalUnit(data: Record<string, unknown>) {
      const row = { id: `unit-${mem.nextId++}`, ...data } as unknown as Row;
      mem.rentalUnits.push(row);
      return row;
    },
    async getRentalUnits(orgId: number, propertyId: number) {
      return mem.rentalUnits.filter((u) => u.organizationId === orgId && u.propertyId === propertyId);
    },
    async createTenant(data: Record<string, unknown>) {
      const row = { id: `tenant-${mem.nextId++}`, ...data } as unknown as Row;
      mem.tenants.push(row);
      return row;
    },
    async getTenants(orgId: number) {
      return mem.tenants.filter((t) => t.organizationId === orgId);
    },
    // Mirrors the real predicate: only a row the seeder marked is removed.
    async deleteSampleTenant(id: string, orgId: number) {
      mem.tenants = mem.tenants.filter(
        (t) =>
          !(
            t.id === (id as unknown as number) &&
            t.organizationId === orgId &&
            (t as { sourceChannel?: unknown }).sourceChannel === "sample_data"
          ),
      );
    },
    async createRentalLease(data: Record<string, unknown>) {
      const row = { id: `lease-${mem.nextId++}`, ...data } as unknown as Row;
      mem.rentalLeases.push(row);
      return row;
    },
    async getRentalLeases(orgId: number, propertyId: number) {
      return mem.rentalLeases.filter((l) => l.organizationId === orgId && l.propertyId === propertyId);
    },
    async createLeaseTenant(data: Record<string, unknown>) {
      const row = { id: `lt-${mem.nextId++}`, ...data } as unknown as Row;
      mem.leaseTenants.push(row);
      return row;
    },
    async getLeaseTenants(orgId: number) {
      return mem.leaseTenants.filter((lt) => lt.organizationId === orgId);
    },
    async deleteLeaseTenantsByLease(orgId: number, leaseId: string) {
      mem.leaseTenants = mem.leaseTenants.filter(
        (lt) => !(lt.organizationId === orgId && lt.leaseId === (leaseId as unknown as number)),
      );
    },
    async createCamExpensePool(data: Record<string, unknown>) {
      const row = { id: `pool-${mem.nextId++}`, ...data } as unknown as Row;
      mem.camPools.push(row);
      return row;
    },
    async getCamExpensePools(orgId: number, propertyId: number) {
      return mem.camPools.filter((c) => c.organizationId === orgId && c.propertyId === propertyId);
    },
    async createLeaseRentScheduleStep(data: Record<string, unknown>) {
      const row = { id: `step-${mem.nextId++}`, ...data } as unknown as Row;
      mem.rentSchedule.push(row);
      return row;
    },
    async getLeaseRentSchedule(orgId: number, leaseId: string) {
      return mem.rentSchedule.filter((st) => st.organizationId === orgId && st.leaseId === leaseId);
    },
    // The rent ledger keys on the lease id with no FK: a property delete (a SOFT
    // delete in the real repo) never reaches it, so this mock does not cascade it.
    async createRentCharge(data: Record<string, unknown>) {
      const row = { id: `charge-${mem.nextId++}`, ...data } as unknown as Row;
      mem.rentCharges.push(row);
      return row;
    },
    async createRentPayment(data: Record<string, unknown>) {
      const row = { id: `payment-${mem.nextId++}`, ...data } as unknown as Row;
      mem.rentPayments.push(row);
      return row;
    },
    async createRentPaymentAllocation(data: Record<string, unknown>) {
      const row = { id: `alloc-${mem.nextId++}`, ...data } as unknown as Row;
      mem.rentAllocations.push(row);
      return row;
    },
    async createSecurityDeposit(data: Record<string, unknown>) {
      const row = { id: `deposit-${mem.nextId++}`, ...data } as unknown as Row;
      mem.securityDeposits.push(row);
      return row;
    },
    async getRentLedgerForLeases(orgId: number, leaseIds: string[]) {
      const mine = (r: Row) => r.organizationId === orgId && leaseIds.includes(String(r.leaseId));
      return {
        charges: mem.rentCharges.filter(mine),
        payments: mem.rentPayments.filter(mine),
        allocations: mem.rentAllocations.filter(mine),
        deposits: mem.securityDeposits.filter(mine),
      };
    },
    async deleteRentLedgerForLeases(orgId: number, leaseIds: string[]) {
      const keep = (r: Row) => !(r.organizationId === orgId && leaseIds.includes(String(r.leaseId)));
      mem.rentCharges = mem.rentCharges.filter(keep);
      mem.rentPayments = mem.rentPayments.filter(keep);
      mem.rentAllocations = mem.rentAllocations.filter(keep);
      mem.securityDeposits = mem.securityDeposits.filter(keep);
    },
    async deleteRentalLeases(orgId: number, leaseIds: string[]) {
      mem.rentalLeases = mem.rentalLeases.filter(
        (l) => !(l.organizationId === orgId && leaseIds.includes(String(l.id))),
      );
      // Real: sampleSeedRepo.deleteRentalLeases deletes the leases' rent-escalation
      // steps by name before the leases themselves.
      mem.rentSchedule = mem.rentSchedule.filter((st) => !leaseIds.includes(String(st.leaseId)));
    },
    async deleteRentalUnitsByIds(orgId: number, unitIds: string[]) {
      // Real: sampleSeedRepo.deleteRentalUnitsByIds hard-deletes by id
      // (org-scoped) — the seeder's recorded units only.
      mem.rentalUnits = mem.rentalUnits.filter(
        (u) => !(u.organizationId === orgId && unitIds.includes(String(u.id))),
      );
    },
    async getUnitIdsWithChildRecords(_orgId: number, unitIds: string[]) {
      // Real: sampleSeedRepo.getUnitIdsWithChildRecords reads meterReads +
      // utilityBills; the mock stands both tables in with one Set of unit ids.
      return unitIds.filter((id) => mem.unitChildRefs.has(id));
    },
    async deleteReservationsByIds(orgId: number, reservationIds: string[]) {
      mem.reservations = mem.reservations.filter(
        (r) => !(r.organizationId === orgId && reservationIds.includes(String(r.id))),
      );
    },
    async deleteCamExpensePoolsByIds(orgId: number, poolIds: string[]) {
      mem.camPools = mem.camPools.filter(
        (c) => !(c.organizationId === orgId && poolIds.includes(String(c.id))),
      );
    },
    async deleteRehabsByIds(orgId: number, rehabIds: string[]) {
      // Real: sampleSeedRepo.deleteRehabsByIds hard-deletes by id
      // (org-scoped), line items first.
      const gone = mem.rehabs.filter(
        (r) => r.organizationId === orgId && rehabIds.includes(r.id as unknown as string),
      );
      const goneIds = gone.map((r) => r.id);
      mem.rehabLineItems = mem.rehabLineItems.filter((li) => !goneIds.includes(li.rehabId as number));
      mem.rehabs = mem.rehabs.filter((r) => !gone.includes(r));
    },
    async deletePermitChecklistsByIds(orgId: number, checklistIds: string[]) {
      const gone = mem.permitChecklists.filter(
        (c) => c.organizationId === orgId && checklistIds.includes(String(c.id)),
      );
      const goneIds = gone.map((c) => c.id);
      mem.permitGates = mem.permitGates.filter((g) => !goneIds.includes(g.checklistId as number));
      mem.permitChecklists = mem.permitChecklists.filter((c) => !gone.includes(c));
    },
    async deletePropertyExpensesByIds(orgId: number, expenseIds: string[]) {
      mem.propertyExpenses = mem.propertyExpenses.filter(
        (e) => !(e.organizationId === orgId && expenseIds.includes(String(e.id))),
      );
    },
    async getSubdivisionChildrenForParents(orgId: number, parentIds: number[]) {
      const mine = (r: Row) =>
        r.organizationId === orgId && parentIds.includes(r.parentParcelId as number);
      return {
        planIds: mem.subdivision.plans.filter(mine).map((r) => String(r.id)),
        basisAllocationIds: mem.subdivision.basisAllocations.filter(mine).map((r) => String(r.id)),
        pricingRuleIds: mem.subdivision.pricingRules.filter(mine).map((r) => String(r.id)),
        childLots: mem.properties
          .filter((p) => p.organizationId === orgId && p.parentParcelId != null && parentIds.includes(p.parentParcelId as number))
          .map((p) => ({ id: p.id, apn: (p.apn as string | null) ?? null })),
      };
    },
    async deleteSubdivisionChildrenForParents(orgId: number, parentIds: number[]) {
      const mine = (r: Row) =>
        r.organizationId === orgId && parentIds.includes(r.parentParcelId as number);
      mem.subdivision.plans = mem.subdivision.plans.filter((r) => !mine(r));
      mem.subdivision.basisAllocations = mem.subdivision.basisAllocations.filter((r) => !mine(r));
      mem.subdivision.pricingRules = mem.subdivision.pricingRules.filter((r) => !mine(r));
    },
    async createPropertyExpense(data: Record<string, unknown>) {
      const row = { id: `exp-${mem.nextId++}`, ...data } as unknown as Row;
      mem.propertyExpenses.push(row);
      return row;
    },
    async getPropertyExpenses(orgId: number, propertyId: number) {
      return mem.propertyExpenses.filter((e) => e.organizationId === orgId && e.propertyId === propertyId);
    },
    async createReservation(data: Record<string, unknown>) {
      const row = { id: `stay-${mem.nextId++}`, ...data } as unknown as Row;
      mem.reservations.push(row);
      return row;
    },
    async getReservations(orgId: number, propertyId: number) {
      return mem.reservations.filter((r) => r.organizationId === orgId && r.propertyId === propertyId);
    },
    async createRehab(data: Record<string, unknown>) {
      const row = { id: `rehab-${mem.nextId++}`, ...data } as unknown as Row;
      mem.rehabs.push(row);
      return row;
    },
    async getRehabs(orgId: number, propertyId: number) {
      return mem.rehabs.filter((r) => r.organizationId === orgId && r.propertyId === propertyId);
    },
    async createRehabLineItem(data: Record<string, unknown>) {
      const row = { id: `line-${mem.nextId++}`, ...data } as unknown as Row;
      mem.rehabLineItems.push(row);
      return row;
    },
    async getRehabLineItems(orgId: number, rehabId: string) {
      return mem.rehabLineItems.filter((li) => li.organizationId === orgId && li.rehabId === (rehabId as unknown as number));
    },
    async createPermitChecklist(data: Record<string, unknown>) {
      const row = { id: `checklist-${mem.nextId++}`, ...data } as unknown as Row;
      mem.permitChecklists.push(row);
      return row;
    },
    async getPermitChecklists(orgId: number, parentParcelId: number) {
      return mem.permitChecklists.filter((c) => c.organizationId === orgId && c.parentParcelId === parentParcelId);
    },
    async createPermitGate(data: Record<string, unknown>) {
      const row = { id: `gate-${mem.nextId++}`, ...data } as unknown as Row;
      mem.permitGates.push(row);
      return row;
    },
    async getPermitGates(orgId: number, checklistId: string) {
      return mem.permitGates.filter((g) => g.organizationId === orgId && g.checklistId === (checklistId as unknown as number));
    },
    // ── Tax persona rows (sampleSeedRepo shape). Marker + org scoping mirror the
    // real SQL: apn LIKE 'SAMPLE-%' AND organization_id = org. ────────────────
    async createTaxCertificate(data: Record<string, unknown>) {
      const row = { id: `cert-${mem.nextId++}`, ...data } as unknown as Row;
      mem.taxCertificates.push(row);
      return row;
    },
    async getSampleTaxCertificates(orgId: number) {
      return mem.taxCertificates.filter((c) => c.organizationId === orgId && String(c.apn).startsWith("SAMPLE-"));
    },
    async createSampleTaxAuction(data: Record<string, unknown>) {
      const row = { id: mem.nextId++, ...data } as Row;
      mem.taxAuctions.push(row);
      return row;
    },
    async createSampleTaxListing(data: Record<string, unknown>) {
      const row = { id: mem.nextId++, ...data } as Row;
      mem.taxListings.push(row);
      return row;
    },
    async getSampleTaxListings(orgId: number) {
      return mem.taxListings.filter((l) => l.organizationId === orgId && String(l.apn).startsWith("SAMPLE-"));
    },
    async createSampleQuietTitleCase(data: Record<string, unknown>, steps: Array<Record<string, unknown>>) {
      const row = { id: `qt-${mem.nextId++}`, ...data } as unknown as Row;
      mem.quietTitleCases.push(row);
      for (const st of steps) mem.quietTitleSteps.push({ id: mem.nextId++, organizationId: data.organizationId as number, caseId: row.id, requiredByDate: null, ...st } as unknown as Row);
      return row;
    },
    async getSampleQuietTitleCases(orgId: number) {
      return mem.quietTitleCases.filter((c) => c.organizationId === orgId && String(c.apn).startsWith("SAMPLE-"));
    },
    async countSampleTaxRows(orgId: number) {
      const listings = mem.taxListings.filter((l) => l.organizationId === orgId && String(l.apn).startsWith("SAMPLE-"));
      const cases = mem.quietTitleCases.filter((c) => c.organizationId === orgId && String(c.apn).startsWith("SAMPLE-"));
      return {
        taxCertificates: mem.taxCertificates.filter((c) => c.organizationId === orgId && String(c.apn).startsWith("SAMPLE-")).length,
        taxSaleAuctions: new Set(listings.map((l) => l.auctionId).filter((x) => x != null)).size,
        taxSaleListings: listings.length,
        quietTitleCases: cases.length,
        quietTitleSteps: mem.quietTitleSteps.filter((st) => cases.some((c) => c.id === st.caseId)).length,
      };
    },
    async deleteSampleTaxRows(orgId: number) {
      const before = await (storage as any).countSampleTaxRows(orgId);
      const sampleCaseIds = new Set<unknown>(mem.quietTitleCases.filter((c) => c.organizationId === orgId && String(c.apn).startsWith("SAMPLE-")).map((c) => c.id));
      mem.quietTitleSteps = mem.quietTitleSteps.filter((st) => !sampleCaseIds.has(st.caseId));
      mem.quietTitleCases = mem.quietTitleCases.filter((c) => !sampleCaseIds.has(c.id));
      mem.taxCertificates = mem.taxCertificates.filter((c) => !(c.organizationId === orgId && String(c.apn).startsWith("SAMPLE-")));
      const gone = mem.taxListings.filter((l) => l.organizationId === orgId && String(l.apn).startsWith("SAMPLE-"));
      mem.taxListings = mem.taxListings.filter((l) => !gone.includes(l));
      for (const aId of new Set(gone.map((l) => l.auctionId))) {
        if (!mem.taxListings.some((l) => l.auctionId === aId)) mem.taxAuctions = mem.taxAuctions.filter((a) => a.id !== aId);
      }
      return before;
    },
  };
  return { storage };
});

import {
  seedSampleDataForOrg,
  clearSampleDataForOrg,
  buildSampleFixtures,
  SAMPLE_LEAD_SOURCE,
  SAMPLE_APN_PREFIX,
  SAMPLE_SEEDER_RECORDED_BY,
} from "../../server/services/onboarding/sampleSeeder";
import { BUSINESS_TYPE_IDS } from "../../shared/business-types";
import { effectiveBaseRentForMonth, type RentScheduleStepInput } from "../../shared/rental/rentEscalation";
import { computeCamReconciliation } from "../../shared/rental/camReconciliation";
import { STATE_REDEMPTION_RULES, computeRedemptionDeadline } from "../../server/services/redemptionClock";
import {
  summarizeMeasuredOpEx,
  decideOperatingExpense,
  computeNoi,
} from "../../shared/rental/noi";
import { computeStrMetrics, windowNights } from "../../shared/rental/strMetrics";

const ORG = 7;

function resetMem() {
  mem.nextId = 1;
  mem.orgs.clear();
  mem.leads = [];
  mem.properties = [];
  mem.deals = [];
  mem.notes = [];
  mem.teamMembers = [];
  mem.rentalUnits = [];
  mem.tenants = [];
  mem.rentalLeases = [];
  mem.leaseTenants = [];
  mem.propertyExpenses = [];
  mem.reservations = [];
  mem.rentCharges = [];
  mem.rentPayments = [];
  mem.rentAllocations = [];
  mem.securityDeposits = [];
  mem.rehabs = [];
  mem.rehabLineItems = [];
  mem.permitChecklists = [];
  mem.permitGates = [];
  mem.camPools = [];
  mem.rentSchedule = [];
  mem.unitChildRefs.clear();
  mem.subdivision = { plans: [], basisAllocations: [], pricingRules: [] };
  mem.softDeleted = { leads: [], properties: [], deals: [] };
  mem.noteRecordedBy.clear();
  mem.taxCertificates = [];
  mem.taxAuctions = [];
  mem.taxListings = [];
  mem.quietTitleCases = [];
  mem.quietTitleSteps = [];
  mem.commission = { records: [], calls: [], keepSampleParcelDealIds: [] };
  mem.orgs.set(ORG, { id: ORG, onboardingData: {} });
}

beforeEach(resetMem);

describe("seedSampleDataForOrg — all 15 registered business types", () => {
  for (const businessType of BUSINESS_TYPE_IDS) {
    it(`'${businessType}': seeds a marked, tailored, coordinate-carrying set`, async () => {
      const result = await seedSampleDataForOrg(String(ORG), businessType);
      expect(result.seeded).toBe(true);
      expect(result.counts.leads).toBeGreaterThan(0);
      expect(result.counts.properties).toBeGreaterThan(0);
      expect(result.counts.deals).toBeGreaterThan(0);

      // Reported counts match what actually landed in storage.
      expect(mem.leads.length).toBe(result.counts.leads);
      expect(mem.properties.length).toBe(result.counts.properties);
      expect(mem.deals.length).toBe(result.counts.deals);
      expect(mem.notes.length).toBe(result.counts.notes);

      // Marker convention — same one the legacy demo-clear flow keys on.
      for (const lead of mem.leads) {
        expect(lead.source).toBe(SAMPLE_LEAD_SOURCE);
        expect(lead.tags as string[]).toContain("sample");
        expect(lead.organizationId).toBe(ORG);
      }
      const propIds = new Set<number>();
      for (const prop of mem.properties) {
        expect(String(prop.apn).startsWith(SAMPLE_APN_PREFIX)).toBe(true);
        expect(String(prop.description).startsWith("Sample")).toBe(true);
        propIds.add(prop.id);
        // Continental-US coordinate sanity (Map door filters out
        // coordinate-less parcels; catches swapped lat/lng and 0,0).
        const lat = Number(prop.latitude);
        const lng = Number(prop.longitude);
        expect(lat).toBeGreaterThan(24);
        expect(lat).toBeLessThan(50);
        expect(lng).toBeGreaterThan(-125);
        expect(lng).toBeLessThan(-66);
      }
      // Deals/notes carry no flag column — they MUST anchor to a sample
      // property (that is how the clear path cascades them away) and label
      // themselves in free text.
      for (const deal of mem.deals) {
        expect(propIds.has(deal.propertyId as number)).toBe(true);
        expect(String(deal.notes).startsWith("Sample")).toBe(true);
      }
      for (const note of mem.notes) {
        expect(propIds.has(note.propertyId as number)).toBe(true);
        expect(String(note.notes_text).startsWith("Sample")).toBe(true);
        expect(note.atrExemptionCode).toBe("business_purpose");
      }

      // Org flag set (parity with the legacy flow).
      const org = mem.orgs.get(ORG)!;
      expect((org.onboardingData as Record<string, unknown>).sampleDataLoaded).toBe(true);
    });
  }

  it("every business type gets a DEDICATED builder (no two types share the same apn set), except the deliberate land fallback", () => {
    const apnSets = new Map<string, string>();
    for (const businessType of BUSINESS_TYPE_IDS) {
      const f = buildSampleFixtures(ORG, businessType);
      for (const deal of f.deals) expect(isDealStatus(deal.status)).toBe(true);
      const key = f.properties.map((p) => p.apn).join("|");
      const prior = apnSets.get(key);
      // land_flipper is the canonical set; nothing else may collide with it
      // or with each other.
      expect(prior, `${businessType} shares fixtures with ${prior}`).toBeUndefined();
      apnSets.set(key, businessType);
    }
  });
});

describe("seedSampleDataForOrg — agent_investor own-book deal", () => {
  it("tags the deal own_investment and assigns it to the org's first ACTIVE member", async () => {
    mem.teamMembers.push(
      { id: 901, organizationId: ORG, isActive: false },
      { id: 902, organizationId: ORG, isActive: true },
      { id: 903, organizationId: ORG + 1, isActive: true },
    );
    await seedSampleDataForOrg(String(ORG), "agent_investor");
    expect(mem.deals).toHaveLength(1);
    expect(mem.deals[0].dealBook).toBe("own_investment");
    expect(mem.deals[0].assignedTo).toBe(902);
  });

  it("never invents an assignee: an org with no active member gets an unassigned deal", async () => {
    mem.teamMembers.push({ id: 901, organizationId: ORG, isActive: false });
    await seedSampleDataForOrg(String(ORG), "agent_investor");
    expect(mem.deals[0].dealBook).toBe("own_investment");
    expect(mem.deals[0].assignedTo).toBeUndefined();
  });
});

describe("seedSampleDataForOrg — idempotency", () => {
  it("seeding twice never duplicates; second call reports existing counts", async () => {
    const first = await seedSampleDataForOrg(String(ORG), "note_investor");
    expect(first.seeded).toBe(true);
    const snapshot = {
      leads: mem.leads.length,
      properties: mem.properties.length,
      deals: mem.deals.length,
      notes: mem.notes.length,
    };

    const second = await seedSampleDataForOrg(String(ORG), "note_investor");
    expect(second.seeded).toBe(false);
    expect(second.counts).toEqual(first.counts);
    expect(mem.leads.length).toBe(snapshot.leads);
    expect(mem.properties.length).toBe(snapshot.properties);
    expect(mem.deals.length).toBe(snapshot.deals);
    expect(mem.notes.length).toBe(snapshot.notes);
  });

  it("skips even when the business type differs on the second call (markers, not memory, are the guard)", async () => {
    await seedSampleDataForOrg(String(ORG), "land_flipper");
    const before = mem.properties.map((p) => p.apn);
    const again = await seedSampleDataForOrg(String(ORG), "fix_and_flip");
    expect(again.seeded).toBe(false);
    expect(mem.properties.map((p) => p.apn)).toEqual(before);
  });
});

describe("seedSampleDataForOrg — a partial seed can be finished (quality directive 2026-09-29)", () => {
  it("a failure after the first write leaves markers but no completion flag; the retry repairs to the exact full set", async () => {
    const { storage } = (await import("../../server/storage")) as unknown as {
      storage: { createDeal: (d: Record<string, unknown>) => Promise<unknown> };
    };
    const realCreateDeal = storage.createDeal;
    storage.createDeal = async () => {
      throw new Error("connection reset");
    };
    await expect(seedSampleDataForOrg(String(ORG), "land_flipper")).rejects.toThrow();
    expect(mem.leads.length).toBeGreaterThan(0); // a partial fixture was left
    storage.createDeal = realCreateDeal;

    const retry = await seedSampleDataForOrg(String(ORG), "land_flipper");
    expect(retry).toMatchObject({ seeded: true, repaired: true });
    // Exactly one full set — the missing rows were created, nothing duplicated.
    const clean = buildSampleFixtures(ORG, "land_flipper");
    // The leads and properties the failed attempt left were matched, not
    // re-created; the deals it never wrote were. `counts` is the whole set.
    expect(retry.created).toMatchObject({ leads: 0, properties: 0, deals: clean.deals.length });
    expect(retry.counts).toMatchObject({ leads: clean.leads.length, properties: clean.properties.length, deals: clean.deals.length, notes: mem.notes.length });
    expect(mem.leads.length).toBe(clean.leads.length);
    expect(mem.properties.length).toBe(clean.properties.length);
    expect(mem.orgs.get(ORG)?.onboardingData).toMatchObject({ sampleDataLoaded: true });
  });

  it("the resume deletes nothing — a real row, and any row it cannot match, stay (audit of 224a5c0)", async () => {
    mem.leads.push({ id: 999, organizationId: ORG, source: "referral", firstName: "Real" });
    mem.leads.push({ id: 998, organizationId: ORG, source: SAMPLE_LEAD_SOURCE, firstName: "Partial" });
    await seedSampleDataForOrg(String(ORG), "land_flipper");
    expect(mem.leads.find((l) => l.id === 999)).toBeTruthy();
    expect(mem.leads.find((l) => l.id === 998)).toBeTruthy();
  });

  it("a finished set whose flag was lost (a reset nulls onboardingData) is not duplicated", async () => {
    await seedSampleDataForOrg(String(ORG), "land_flipper");
    const before = { leads: mem.leads.length, properties: mem.properties.length, deals: mem.deals.length, notes: mem.notes.length };
    mem.orgs.set(ORG, { ...mem.orgs.get(ORG)!, onboardingData: null });
    const again = await seedSampleDataForOrg(String(ORG), "land_flipper");
    // `counts` is the set present after the call, the same thing the skip path
    // reports; `created` is what this call wrote: nothing (DEFECT-0265 (5) —
    // this case used to pin counts.deals/notes at 0 beside a full set).
    expect(again).toMatchObject({
      seeded: true,
      repaired: true,
      counts: { leads: before.leads, properties: before.properties, deals: before.deals, notes: before.notes },
      created: { leads: 0, properties: 0, deals: 0, notes: 0 },
    });
    expect({ leads: mem.leads.length, properties: mem.properties.length, deals: mem.deals.length, notes: mem.notes.length }).toEqual(before);
    expect(mem.orgs.get(ORG)?.onboardingData).toMatchObject({ sampleDataLoaded: true });
  });

  it("a demo deal whose notes the customer edited is not duplicated by the resume (audit of 7cc7345)", async () => {
    await seedSampleDataForOrg(String(ORG), "land_flipper");
    const dealCount = mem.deals.length;
    expect(dealCount).toBeGreaterThan(0);
    mem.deals[0] = { ...mem.deals[0], notes: "My notes now" };
    mem.orgs.set(ORG, { ...mem.orgs.get(ORG)!, onboardingData: null });
    await seedSampleDataForOrg(String(ORG), "land_flipper");
    expect(mem.deals.length).toBe(dealCount);
  });

  it("a deal the customer added to a demo parcel survives the resume", async () => {
    await seedSampleDataForOrg(String(ORG), "land_flipper");
    const demoParcel = mem.properties[0];
    mem.deals.push({ id: 5000, organizationId: ORG, propertyId: demoParcel.id, type: "acquisition", notes: "My own offer on this parcel" });
    mem.orgs.set(ORG, { ...mem.orgs.get(ORG)!, onboardingData: null });
    await seedSampleDataForOrg(String(ORG), "land_flipper");
    expect(mem.deals.find((d) => d.id === 5000)).toMatchObject({ notes: "My own offer on this parcel" });
    expect((mem.deals.find((d) => d.id === 5000) as { status?: string }).status).not.toBe("deleted");
  });
});

describe("clearSampleDataForOrg — removes exactly what seeding created", () => {
  it("clears the full sample set and reports honest counts, leaving real rows untouched", async () => {
    // Real (non-sample) customer rows that must survive.
    const realLead = await (await import("../../server/storage")).storage.createLead({
      organizationId: ORG,
      firstName: "Real",
      lastName: "Customer",
      source: "website",
      tags: [],
    });
    const realProp = await (await import("../../server/storage")).storage.createProperty({
      organizationId: ORG,
      apn: "123-45-678",
      state: "TX",
      county: "Llano",
      sizeAcres: "10",
      description: "A real customer parcel",
    });
    await (await import("../../server/storage")).storage.createDeal({
      organizationId: ORG,
      propertyId: realProp.id,
      type: "acquisition",
      notes: "A real customer deal",
    });

    const seeded = await seedSampleDataForOrg(String(ORG), "creative_finance");
    expect(seeded.seeded).toBe(true);

    const { cleared } = await clearSampleDataForOrg(String(ORG));
    expect(cleared).toEqual(seeded.counts);

    // Everything sample is gone; everything real survives.
    expect(mem.leads.map((l) => l.id)).toEqual([realLead.id]);
    expect(mem.properties.map((p) => p.id)).toEqual([realProp.id]);
    expect(mem.deals.length).toBe(1);
    expect(mem.deals[0].notes).toBe("A real customer deal");
    expect(mem.notes.length).toBe(0);
    expect(
      (mem.orgs.get(ORG)!.onboardingData as Record<string, unknown>).sampleDataLoaded,
    ).toBe(false);
  });

  it("clearing an org with no sample data is a safe no-op reporting zeros", async () => {
    const { cleared } = await clearSampleDataForOrg(String(ORG));
    expect(cleared).toEqual({ leads: 0, properties: 0, deals: 0, notes: 0 });
  });

  // The population: every table the seeder writes, for every persona. A soft
  // property delete cascades to none of them, so anything the clear path does
  // not delete by name is still here afterwards.
  const liveTables = () => ({
    leads: mem.leads, properties: mem.properties, deals: mem.deals, notes: mem.notes,
    rentalUnits: mem.rentalUnits, tenants: mem.tenants, rentalLeases: mem.rentalLeases,
    leaseTenants: mem.leaseTenants, propertyExpenses: mem.propertyExpenses, reservations: mem.reservations,
    rentCharges: mem.rentCharges, rentPayments: mem.rentPayments, rentAllocations: mem.rentAllocations,
    securityDeposits: mem.securityDeposits, rehabs: mem.rehabs, rehabLineItems: mem.rehabLineItems,
    permitChecklists: mem.permitChecklists, permitGates: mem.permitGates, camPools: mem.camPools,
    rentSchedule: mem.rentSchedule,
    taxCertificates: mem.taxCertificates, taxAuctions: mem.taxAuctions, taxListings: mem.taxListings,
    quietTitleCases: mem.quietTitleCases, quietTitleSteps: mem.quietTitleSteps,
  });

  it("the table list above is every array the mock holds (a new seeded table cannot be left out of the sweep)", () => {
    // teamMembers is the one mock array that is NOT a seeded table: it holds
    // the org's real members, which the seeder only reads (it assigns sample
    // rows to the first active member) and never writes — the clear must never
    // delete them, so they are not part of the sweep population.
    const held = Object.keys(mem).filter((k) => k !== "teamMembers" && Array.isArray((mem as Record<string, unknown>)[k])).sort();
    expect(Object.keys(liveTables()).sort()).toEqual(held);
  });

  const seededSomewhere = new Set<string>();
  for (const businessType of BUSINESS_TYPE_IDS) {
    it(`'${businessType}': clear leaves ZERO rows in every table the seed wrote — with a soft property delete and no cascade`, async () => {
      await seedSampleDataForOrg(String(ORG), businessType);
      for (const [name, rows] of Object.entries(liveTables())) if (rows.length > 0) seededSomewhere.add(name);
      const sampleParcels = mem.properties.length;
      expect(sampleParcels).toBeGreaterThan(0);

      await clearSampleDataForOrg(String(ORG));

      const leftover = Object.fromEntries(
        Object.entries(liveTables()).filter(([, rows]) => rows.length > 0).map(([name, rows]) => [name, rows.length]),
      );
      expect(leftover).toEqual({});
      // The parcels were soft-deleted, not removed: the rows are still in the
      // table, which is why nothing above could have cascaded away.
      expect(mem.softDeleted.properties).toHaveLength(sampleParcels);
      expect(mem.softDeleted.properties.every((p) => p.status === "deleted")).toBe(true);
    });
  }

  it("across the personas the sweep saw rows in EVERY table (no table is vacuously clean)", () => {
    expect([...seededSomewhere].sort()).toEqual(Object.keys(liveTables()).sort());
  });

  it("a real row under a real parcel survives the clear in every by-property table", async () => {
    const { storage } = (await import("../../server/storage")) as unknown as {
      storage: Record<string, (d: Record<string, unknown>) => Promise<Row>>;
    };
    const realProp = await storage.createProperty({ organizationId: ORG, apn: "555-00-111", state: "TX" });
    await storage.createReservation({ organizationId: ORG, propertyId: realProp.id });
    await storage.createCamExpensePool({ organizationId: ORG, propertyId: realProp.id });
    const rehab = await storage.createRehab({ organizationId: ORG, propertyId: realProp.id });
    await storage.createRehabLineItem({ organizationId: ORG, rehabId: rehab.id });
    const checklist = await storage.createPermitChecklist({ organizationId: ORG, parentParcelId: realProp.id });
    await storage.createPermitGate({ organizationId: ORG, checklistId: checklist.id });
    await storage.createNote({ organizationId: ORG, propertyId: realProp.id });
    // The same rows in ANOTHER org, on a parcel id that will collide with nothing here.
    await storage.createReservation({ organizationId: ORG + 1, propertyId: realProp.id });

    for (const businessType of ["short_term_rental", "commercial", "fix_and_flip", "developer", "creative_finance"] as const) {
      await seedSampleDataForOrg(String(ORG), businessType);
      await clearSampleDataForOrg(String(ORG));
    }

    expect(mem.properties.map((p) => p.id)).toEqual([realProp.id]);
    expect(mem.reservations).toHaveLength(2);
    expect(mem.camPools).toHaveLength(1);
    expect(mem.rehabs).toHaveLength(1);
    expect(mem.rehabLineItems).toHaveLength(1);
    expect(mem.permitChecklists).toHaveLength(1);
    expect(mem.permitGates).toHaveLength(1);
    expect(mem.notes).toHaveLength(1);
  });

  it("a sample note the database refuses to delete is kept, and not reported as cleared", async () => {
    const { storage } = (await import("../../server/storage")) as unknown as {
      storage: { purgeSampleNote: (id: number, orgId: number) => Promise<void> };
    };
    const seeded = await seedSampleDataForOrg(String(ORG), "creative_finance");
    expect(seeded.counts.notes).toBeGreaterThan(0);
    const realPurgeSampleNote = storage.purgeSampleNote;
    storage.purgeSampleNote = async () => {
      throw new Error("update or delete on table \"notes\" violates foreign key constraint");
    };
    try {
      const { cleared } = await clearSampleDataForOrg(String(ORG));
      expect(cleared.notes).toBe(0);
      expect(mem.notes).toHaveLength(seeded.counts.notes);
      expect(mem.properties).toHaveLength(0); // the clear still finished
    } finally {
      storage.purgeSampleNote = realPurgeSampleNote;
    }
  });

  it("a lease the customer built on a sample parcel survives the clear, with its ledger (BH-3)", async () => {
    const { storage } = (await import("../../server/storage")) as unknown as {
      storage: Record<string, (d: Record<string, unknown>) => Promise<Row>>;
    };
    const seeded = await seedSampleDataForOrg(String(ORG), "buy_and_hold");
    expect(seeded.counts.rentalLeases).toBe(1);

    // The customer takes the sample house for real: their own tenant, their
    // own lease on the SAMPLE parcel, and a rent ledger of their own.
    const sampleParcel = mem.properties.find((p) => String(p.apn).startsWith("SAMPLE-"))!;
    const realTenant = await storage.createTenant({
      organizationId: ORG, firstName: "Real", lastName: "Tenant",
      email: "real.tenant@example.com", status: "active", sourceChannel: "website",
    });
    const realLease = await storage.createRentalLease({
      organizationId: ORG, propertyId: sampleParcel.id, unitId: mem.rentalUnits[0].id,
      status: "active", startDate: "2026-01-01", endDate: "2026-12-31",
      monthlyRentCents: 140000, rentDueDayOfMonth: 1, securityDepositCents: 140000, state: "TX",
    });
    await storage.createLeaseTenant({
      organizationId: ORG, leaseId: realLease.id, tenantId: realTenant.id, rentSharePct: "1", isPrimary: true,
    });
    const charge = await storage.createRentCharge({
      organizationId: ORG, leaseId: realLease.id, amountCents: 140000, paidCents: 140000, balanceCents: 0,
    });
    const payment = await storage.createRentPayment({
      organizationId: ORG, leaseId: realLease.id, rentChargeId: charge.id, amountCents: 140000,
    });
    await storage.createRentPaymentAllocation({
      organizationId: ORG, paymentId: payment.id, rentChargeId: charge.id, leaseId: realLease.id, appliedCents: 140000,
    });
    await storage.createSecurityDeposit({
      organizationId: ORG, leaseId: realLease.id, tenantId: realTenant.id, heldCents: 140000,
    });
    await storage.createLeaseRentScheduleStep({
      organizationId: ORG, leaseId: realLease.id, stepType: "fixed_amount", amountCents: 145000,
    });

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    // The seeder's lease, tenant and ledger are gone...
    expect(mem.rentalLeases.map((l) => l.id)).toEqual([realLease.id]);
    expect(mem.tenants.map((t) => t.id)).toEqual([realTenant.id]);
    // ...and the customer's lease survives WITH its ledger, link and step.
    expect(mem.leaseTenants.map((lt) => lt.leaseId)).toEqual([realLease.id]);
    expect(mem.rentCharges.map((c) => c.id)).toEqual([charge.id]);
    expect(mem.rentPayments.map((p) => p.id)).toEqual([payment.id]);
    expect(mem.rentAllocations.map((a) => a.leaseId)).toEqual([realLease.id]);
    expect(mem.securityDeposits.map((d) => d.leaseId)).toEqual([realLease.id]);
    expect(mem.rentSchedule.map((s) => s.leaseId)).toEqual([realLease.id]);
    // The report counts only what the seeder wrote: the customer's rows were
    // never the seeder's to clear, so cleared == seeded exactly — with ONE
    // composed-train exception: the seeded unit the customer's surviving
    // lease sits on is kept with that lease (the recorded-ids unit-protection
    // rule, PR #1120's N1 adjudication), so rentalUnits clears 0, not 1.
    expect(cleared).toEqual({ ...seeded.counts, rentalUnits: 0 });
    expect(mem.rentalUnits).toHaveLength(1);
    // And the kept lease was warn-logged, like a kept note.
    const { logger } = (await import("../../server/utils/logger")) as unknown as {
      logger: { warn: ReturnType<typeof vi.fn> };
    };
    expect(logger.warn.mock.calls.some((c) => String(c[0]).includes("not sample-marked"))).toBe(true);
  });

  it("a sample lease the customer built on (their own tenant linked) is kept with its ledger (BH-3)", async () => {
    const { storage } = (await import("../../server/storage")) as unknown as {
      storage: Record<string, (d: Record<string, unknown>) => Promise<Row>>;
    };
    const seeded = await seedSampleDataForOrg(String(ORG), "buy_and_hold");
    const sampleLease = mem.rentalLeases[0];
    const sampleTenantId = mem.tenants[0].id;

    // The customer moves their own tenant into the demo lease: from here the
    // lease is carrying the customer's real tenancy, not just the seeder's.
    const realTenant = await storage.createTenant({
      organizationId: ORG, firstName: "Real", lastName: "Tenant",
      email: "real.tenant@example.com", status: "active", sourceChannel: "referral",
    });
    await storage.createLeaseTenant({
      organizationId: ORG, leaseId: sampleLease.id, tenantId: realTenant.id, rentSharePct: "0", isPrimary: false,
    });

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    // The lease and its whole seeded ledger survive; both tenants survive
    // (the sample tenant is linked to a surviving lease, so it stays too).
    expect(mem.rentalLeases.map((l) => l.id)).toEqual([sampleLease.id]);
    expect(mem.rentCharges).toHaveLength(seeded.counts.rentCharges);
    expect(mem.rentPayments).toHaveLength(seeded.counts.rentPayments);
    expect(mem.securityDeposits).toHaveLength(1);
    expect(new Set(mem.tenants.map((t) => t.id))).toEqual(new Set([sampleTenantId, realTenant.id]));
    expect(mem.leaseTenants).toHaveLength(2);
    // And the report does not claim them: the lease family clears zero.
    expect(cleared.rentalLeases).toBe(0);
    expect(cleared.rentCharges).toBe(0);
    expect(cleared.rentPayments).toBe(0);
    expect(cleared.securityDeposits).toBe(0);
    expect(cleared.tenants).toBe(0);
  });

  it("seed → clear → seed works again (fully re-seedable)", async () => {
    const first = await seedSampleDataForOrg(String(ORG), "subdivider");
    await clearSampleDataForOrg(String(ORG));
    const again = await seedSampleDataForOrg(String(ORG), "subdivider");
    expect(again.seeded).toBe(true);
    expect(again.counts).toEqual(first.counts);
  });
});

describe("clearSampleDataForOrg — commissions follow the deals the clear deletes (AG5-3)", () => {
  it("removes the records of deals the clear deleted; a surviving deal's record is never touched", async () => {
    const { storage } = (await import("../../server/storage")) as unknown as {
      storage: Record<string, (d: Record<string, unknown>) => Promise<Row>>;
    };
    await seedSampleDataForOrg(String(ORG), "agent_investor");
    const sampleParcel = mem.properties[0];
    const seededDeal = mem.deals[0];

    // A customer's REAL deal built on the sample parcel, and one on their
    // own parcel. On the composed tree (recorded-ids clear, PR #1120) the
    // clear deletes ONLY the seeded deal: both customer deals survive,
    // including the one on the sample parcel.
    const realOnSample = await storage.createDeal({
      organizationId: ORG,
      propertyId: sampleParcel.id,
      type: "acquisition",
      notes: "A real customer deal on the sample parcel",
    });
    const realProp = await storage.createProperty({
      organizationId: ORG,
      apn: "123-45-678",
      state: "NC",
      county: "Wake",
      description: "A real customer parcel",
    });
    const realDeal = await storage.createDeal({
      organizationId: ORG,
      propertyId: realProp.id,
      type: "acquisition",
      notes: "A real customer deal",
    });

    // Commissions are recorded when a deal closes, not at seed time: one
    // per deal above.
    mem.commission.records = [
      { id: "comm-seeded", dealId: seededDeal.id, totalOwedCents: 100_00, paidCents: 0 },
      { id: "comm-real-on-sample", dealId: realOnSample.id, totalOwedCents: 200_00, paidCents: 0 },
      { id: "comm-real", dealId: realDeal.id, totalOwedCents: 300_00, paidCents: 50_00 },
    ];

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    // The sweep was handed exactly the deals this clear deleted: the
    // seeded deal only — the customer's sample-parcel deal survived the
    // recorded-ids clear, so its record is never the sweep's to take.
    expect(mem.commission.calls).toEqual([[seededDeal.id]]);
    expect(mem.commission.calls[0]).toHaveLength(1);
    expect(mem.commission.calls[0]).not.toContain(realDeal.id);
    expect(mem.commission.calls[0]).not.toContain(realOnSample.id);

    // The seeded deal's record is gone; both surviving deals' records are
    // byte-identical, and the YTD-style roll-up over what remains is
    // exactly the two customer records.
    expect(mem.commission.records).toEqual([
      { id: "comm-real-on-sample", dealId: realOnSample.id, totalOwedCents: 200_00, paidCents: 0 },
      { id: "comm-real", dealId: realDeal.id, totalOwedCents: 300_00, paidCents: 50_00 },
    ]);
    const ytdOwed = mem.commission.records.reduce(
      (sum, r) => sum + (r.totalOwedCents as number),
      0,
    );
    expect(ytdOwed).toBe(500_00);
    expect(cleared.commissions).toBe(1);
    expect(cleared.deals).toBe(1);
  });

  it("an org with no commission records clears with the unchanged counts shape (no commissions key, no removal call)", async () => {
    const seeded = await seedSampleDataForOrg(String(ORG), "agent_investor");
    const { cleared } = await clearSampleDataForOrg(String(ORG));
    expect(cleared).toEqual(seeded.counts);
    expect(cleared).not.toHaveProperty("commissions");
    // The sample deal WAS deleted, so the sweep ran — against an empty
    // record set it removed nothing and reported nothing.
    expect(mem.commission.calls).toHaveLength(1);
    expect(mem.commission.records).toEqual([]);
  });

  it("a deal the clear KEEPS on a sample parcel keeps its commission (Train-4 pin, audit #1133 N3)", async () => {
    const { storage } = (await import("../../server/storage")) as unknown as {
      storage: Record<string, (d: Record<string, unknown>) => Promise<Row>>;
    };
    await seedSampleDataForOrg(String(ORG), "agent_investor");
    const sampleParcel = mem.properties[0];
    const seededDeal = mem.deals[0];

    // A customer's real deal on the sample parcel that the clear keeps —
    // the recorded-ids world the derivation is written for, simulated by
    // exempting this deal from the mock property cascade. On the pre-clear
    // derivation (candidates, no survivor subtraction) this deal's record
    // would be swept with the seeded deal's; the post-clear derivation
    // must hand the sweep exactly the seeded deal and nothing else.
    const keptDeal = await storage.createDeal({
      organizationId: ORG,
      propertyId: sampleParcel.id,
      type: "acquisition",
      notes: "A real customer deal the clear keeps",
    });
    mem.commission.keepSampleParcelDealIds = [keptDeal.id];

    mem.commission.records = [
      { id: "comm-seeded", dealId: seededDeal.id, totalOwedCents: 100_00, paidCents: 0 },
      { id: "comm-kept", dealId: keptDeal.id, totalOwedCents: 250_00, paidCents: 25_00 },
    ];

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    expect(mem.commission.calls).toEqual([[seededDeal.id]]);
    expect(mem.commission.records).toEqual([
      { id: "comm-kept", dealId: keptDeal.id, totalOwedCents: 250_00, paidCents: 25_00 },
    ]);
    expect(cleared.commissions).toBe(1);
  });
});

describe("clearSampleDataForOrg — recorded ids only (TAX-03 / LF-1 / FF-01)", () => {
  // Deals, notes and rehabs carry no sample marker, and a customer can build
  // their own on a sample parcel. The seed records the ids it creates; the
  // clear deletes ONLY those. Each test pins both halves: the seeded record
  // is deleted, the customer's record on the SAME sample parcel survives.

  it("deals: the seeded deals are deleted; a customer's own deal on a sample parcel survives untouched", async () => {
    const seeded = await seedSampleDataForOrg(String(ORG), "land_flipper");
    expect(seeded.counts.deals).toBeGreaterThan(0);
    const { storage } = await import("../../server/storage");
    const customerDeal = await storage.createDeal({
      organizationId: ORG,
      propertyId: mem.properties[0].id,
      type: "acquisition",
      status: "negotiating",
      notes: "My own offer on this parcel",
    });

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    expect(cleared.deals).toBe(seeded.counts.deals);
    expect(mem.deals.map((d) => d.id)).toEqual([customerDeal.id]);
    expect(mem.deals[0].status).toBe("negotiating");
    // The seeded deals were soft-deleted, not cascaded away by the parcel.
    expect(mem.softDeleted.deals).toHaveLength(seeded.counts.deals);
  });

  it("notes: the seeded note is deleted; a customer's own note on the same sample parcel survives", async () => {
    const seeded = await seedSampleDataForOrg(String(ORG), "land_flipper");
    expect(seeded.counts.notes).toBe(1);
    const { storage } = await import("../../server/storage");
    const customerNote = await storage.createNote({
      organizationId: ORG,
      propertyId: mem.notes[0].propertyId as number,
      originalPrincipal: "45000",
      currentBalance: "45000",
      interestRate: "9.9",
      termMonths: 120,
      monthlyPayment: "587.44",
      startDate: new Date("2025-01-01"),
      firstPaymentDate: new Date("2025-02-01"),
    });

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    expect(cleared.notes).toBe(1);
    expect(mem.notes.map((n) => n.id)).toEqual([customerNote.id]);
  });

  it("rehabs: the seeded rehab and its lines are deleted; a customer's rehab on the same parcel survives with its lines", async () => {
    const seeded = await seedSampleDataForOrg(String(ORG), "fix_and_flip");
    expect(seeded.counts.rehabs).toBe(1);
    const { storage } = await import("../../server/storage");
    const customerRehab = await storage.createRehab({
      organizationId: ORG,
      propertyId: mem.rehabs[0].propertyId as number,
      name: "My own flip on this parcel",
    });
    await storage.createRehabLineItem({
      organizationId: ORG,
      rehabId: customerRehab.id,
      sequence: 1,
      category: "roof",
      scope: "Roof — full replacement",
      budgetCents: 850000,
      committedCents: 0,
      spentCents: 0,
    });

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    expect(cleared.rehabs).toBe(1);
    expect(cleared.rehabLineItems).toBe(seeded.counts.rehabLineItems);
    expect(mem.rehabs.map((r) => r.id)).toEqual([customerRehab.id]);
    expect(mem.rehabLineItems).toHaveLength(1);
    expect(mem.rehabLineItems[0].rehabId).toBe(customerRehab.id);
  });

  it("an org seeded before the record existed keeps every deal/note on its sample parcels — nothing is deleted by inference", async () => {
    await seedSampleDataForOrg(String(ORG), "land_flipper");
    // Simulate a pre-cure seed: completion flag present, the record absent.
    mem.orgs.get(ORG)!.onboardingData = { sampleDataLoaded: true };
    const dealCount = mem.deals.length;
    const noteCount = mem.notes.length;
    expect(dealCount).toBeGreaterThan(0);
    expect(noteCount).toBeGreaterThan(0);
    const { logger } = (await import("../../server/utils/logger")) as unknown as {
      logger: { warn: ReturnType<typeof vi.fn> };
    };
    logger.warn.mockClear();

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    expect(cleared.deals).toBe(0);
    expect(cleared.notes).toBe(0);
    expect(mem.deals).toHaveLength(dealCount);
    expect(mem.notes).toHaveLength(noteCount);
    // The marker-carrying rows still clear.
    expect(cleared.leads).toBeGreaterThan(0);
    expect(cleared.properties).toBeGreaterThan(0);
    expect(mem.properties).toHaveLength(0);
    // And every keep was reported, not silent.
    const keptWarnings = (logger.warn.mock.calls as unknown[][]).filter((c) =>
      String(c[0]).includes("not a recorded sample"),
    );
    expect(keptWarnings).toHaveLength(dealCount + noteCount);
  });

  it("demo data (seedDemoDataForOrg) is on the record too: its deals and notes clear", async () => {
    const { seedDemoDataForOrg } = await import(
      "../../server/services/onboarding/demoDataSeeder"
    );
    const counts = await seedDemoDataForOrg(ORG);
    expect(counts.deals).toBeGreaterThan(0);
    expect(counts.notes).toBeGreaterThan(0);

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    expect(cleared.deals).toBe(counts.deals);
    expect(cleared.notes).toBe(counts.notes);
    expect(mem.deals).toHaveLength(0);
    expect(mem.notes).toHaveLength(0);
  });

  it("demo notes are signed with the sample seeder's recorded_by (N1 fold-in from the PR #1114 audit)", async () => {
    const { seedDemoDataForOrg } = await import(
      "../../server/services/onboarding/demoDataSeeder"
    );
    const { storage } = await import("../../server/storage");
    const seenOpts: unknown[] = [];
    const realCreateNote = storage.createNote.bind(storage);
    storage.createNote = (async (note: Parameters<typeof storage.createNote>[0], opts?: { recordedBy?: string }) => {
      seenOpts.push(opts);
      return realCreateNote(note);
    }) as typeof storage.createNote;
    let counts: { notes: number };
    try {
      counts = await seedDemoDataForOrg(ORG);
    } finally {
      storage.createNote = realCreateNote;
    }
    expect(counts.notes).toBeGreaterThan(0);
    expect(seenOpts).toHaveLength(counts.notes);
    for (const opts of seenOpts) {
      expect(opts).toEqual({ recordedBy: SAMPLE_SEEDER_RECORDED_BY });
    }
  });

  it("hybrid: the seeded deals and notes are deleted; a customer's own deal and note on the sample parcels survive", async () => {
    const seeded = await seedSampleDataForOrg(String(ORG), "hybrid");
    expect(seeded.counts.deals).toBeGreaterThan(0);
    expect(seeded.counts.notes).toBeGreaterThan(0);
    const { storage } = await import("../../server/storage");
    const customerDeal = await storage.createDeal({
      organizationId: ORG,
      propertyId: mem.deals[0].propertyId as number,
      type: "acquisition",
      status: "negotiating",
      notes: "My own hybrid deal on this parcel",
    });
    const customerNote = await storage.createNote({
      organizationId: ORG,
      propertyId: mem.notes[0].propertyId as number,
      originalPrincipal: "72000",
      currentBalance: "72000",
      interestRate: "9.9",
      termMonths: 120,
      monthlyPayment: "939.90",
      startDate: new Date("2025-01-01"),
      firstPaymentDate: new Date("2025-02-01"),
    });

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    expect(cleared.deals).toBe(seeded.counts.deals);
    expect(cleared.notes).toBe(seeded.counts.notes);
    expect(mem.deals.map((d) => d.id)).toEqual([customerDeal.id]);
    expect(mem.notes.map((n) => n.id)).toEqual([customerNote.id]);
  });

  it("short-term rental: the seeded stays are deleted; a customer's own booking on the sample cabin survives", async () => {
    const seeded = await seedSampleDataForOrg(String(ORG), "short_term_rental");
    expect(seeded.counts.reservations).toBe(9);
    expect(seeded.counts.rentalUnits).toBe(1);
    const { storage } = await import("../../server/storage");
    const customerStay = await storage.createReservation({
      organizationId: ORG,
      propertyId: mem.reservations[0].propertyId as number,
      unitId: null,
      guestName: "Real Guest",
      channel: "direct",
      checkIn: "2027-01-10",
      checkOut: "2027-01-14",
      status: "booked",
      notes: "A real booking the customer took on this cabin",
    });

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    expect(cleared.reservations).toBe(seeded.counts.reservations);
    expect(cleared.rentalUnits).toBe(seeded.counts.rentalUnits);
    expect(mem.reservations.map((r) => r.id)).toEqual([customerStay.id]);
    expect(mem.rentalUnits).toHaveLength(0);
  });

  it("short-term rental: a recorded unit referenced by a surviving booking survives with it", async () => {
    const seeded = await seedSampleDataForOrg(String(ORG), "short_term_rental");
    const seededUnit = mem.rentalUnits[0];
    const { storage } = await import("../../server/storage");
    const customerStay = await storage.createReservation({
      organizationId: ORG,
      propertyId: mem.reservations[0].propertyId as number,
      unitId: String(seededUnit.id),
      guestName: "Real Guest",
      channel: "direct",
      checkIn: "2027-02-06",
      checkOut: "2027-02-09",
      status: "booked",
      notes: "A real booking in the seeded unit",
    });

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    expect(cleared.reservations).toBe(seeded.counts.reservations);
    expect(cleared.rentalUnits).toBe(0);
    expect(mem.reservations.map((r) => r.id)).toEqual([customerStay.id]);
    expect(mem.rentalUnits.map((u) => u.id)).toEqual([seededUnit.id]);
  });

  it("units: a recorded unit carrying child records (meter reads / utility bills) survives the clear", async () => {
    const seeded = await seedSampleDataForOrg(String(ORG), "multifamily");
    expect(seeded.counts.rentalUnits).toBe(12);
    const meteredUnit = mem.rentalUnits[0];
    mem.unitChildRefs.add(String(meteredUnit.id));

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    expect(cleared.rentalUnits).toBe(seeded.counts.rentalUnits - 1);
    expect(mem.rentalUnits.map((u) => u.id)).toEqual([meteredUnit.id]);
  });

  it("property expenses: the seeded ledger is deleted; a customer's own expense on the sample property survives", async () => {
    const seeded = await seedSampleDataForOrg(String(ORG), "multifamily");
    expect(seeded.counts.propertyExpenses).toBe(84);
    const { storage } = await import("../../server/storage");
    const customerExpense = await storage.createPropertyExpense({
      organizationId: ORG,
      propertyId: mem.propertyExpenses[0].propertyId as number,
      category: "repairs",
      amountCents: 123456,
      incurredOn: "2026-11-15",
      isOperating: true,
      source: "manual",
      description: "My own roof repair",
    });

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    expect(cleared.propertyExpenses).toBe(seeded.counts.propertyExpenses);
    expect(mem.propertyExpenses.map((e) => e.id)).toEqual([customerExpense.id]);
  });

  it("commercial: the seeded CAM pool and suites are deleted; a customer's own pool and unit on the sample property survive", async () => {
    const seeded = await seedSampleDataForOrg(String(ORG), "commercial");
    expect(seeded.counts.camPools).toBe(1);
    expect(seeded.counts.rentalUnits).toBe(3);
    const { storage } = await import("../../server/storage");
    const propertyId = mem.camPools[0].propertyId as number;
    const customerPool = await storage.createCamExpensePool({
      organizationId: ORG,
      propertyId,
      poolKind: "cam",
      periodStart: "2025-12-01",
      periodEnd: "2026-11-30",
      recoverableCategories: ["utilities", "insurance", "taxes"],
      status: "draft",
    });
    const customerUnit = await storage.createRentalUnit({
      organizationId: ORG,
      propertyId,
      label: "Suite 400 — my own tenant",
      kind: "suite",
      status: "active",
    });

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    expect(cleared.camPools).toBe(seeded.counts.camPools);
    expect(cleared.rentalUnits).toBe(seeded.counts.rentalUnits);
    expect(mem.camPools.map((p) => p.id)).toEqual([customerPool.id]);
    expect(mem.rentalUnits.map((u) => u.id)).toEqual([customerUnit.id]);
  });

  it("permit checklists: the seeded checklist and gates are deleted; a customer's own checklist on the sample tract survives with its gates", async () => {
    const seeded = await seedSampleDataForOrg(String(ORG), "developer");
    expect(seeded.counts.permitChecklists).toBe(1);
    const { storage } = await import("../../server/storage");
    const customerChecklist = await storage.createPermitChecklist({
      organizationId: ORG,
      parentParcelId: mem.permitChecklists[0].parentParcelId as number,
      countyState: "TX",
      countyName: "Hays",
      templateKey: "generic_residential_subdivision_v1",
      title: "My own permit checklist",
    });
    const customerGate = await storage.createPermitGate({
      organizationId: ORG,
      checklistId: customerChecklist.id,
      gateKey: "my_gate",
      label: "My own gate",
      status: "in_review",
      sequence: 1,
    });

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    expect(cleared.permitChecklists).toBe(seeded.counts.permitChecklists);
    expect(cleared.permitGates).toBe(seeded.counts.permitGates);
    expect(mem.permitChecklists.map((c) => c.id)).toEqual([customerChecklist.id]);
    expect(mem.permitGates.map((g) => g.id)).toEqual([customerGate.id]);
  });

  it("creative finance (CF-1): the seeded wrap note is deleted; the customer's own carried note on the same parcel survives", async () => {
    const seeded = await seedSampleDataForOrg(String(ORG), "creative_finance");
    expect(seeded.counts.notes).toBe(1);
    expect(seeded.counts.deals).toBeGreaterThan(0);
    const { storage } = await import("../../server/storage");
    // The Close & Carry shape: the customer carries a REAL note on the
    // seeded closed deal's parcel, then clears the sample data.
    const carriedNote = await storage.createNote({
      organizationId: ORG,
      propertyId: mem.notes[0].propertyId as number,
      originalPrincipal: "231500",
      currentBalance: "231500",
      interestRate: "7.5",
      termMonths: 360,
      monthlyPayment: "1618.68",
      startDate: new Date("2025-01-01"),
      firstPaymentDate: new Date("2025-02-01"),
    });

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    expect(cleared.notes).toBe(1);
    expect(cleared.deals).toBe(seeded.counts.deals);
    expect(mem.notes.map((n) => n.id)).toEqual([carriedNote.id]);
  });

  it("developer (DEV-3): the sample tract's subdivision papers are swept with it and counted; papers on a real parcel and a child lot split off the tract survive", async () => {
    await seedSampleDataForOrg(String(ORG), "developer");
    const { storage } = await import("../../server/storage");
    const tract = mem.properties[0];
    // Working papers written on the sample tract through the subdivision
    // surfaces (the seeder creates none of these — the routes do).
    mem.subdivision.plans.push(
      { id: "plan-sample" as unknown as number, organizationId: ORG, parentParcelId: tract.id, name: "Plan A — 40 lots" } as Row,
      { id: "plan-real" as unknown as number, organizationId: ORG, parentParcelId: 9999, name: "Real project plan" } as Row,
    );
    mem.subdivision.basisAllocations.push(
      { id: "basis-sample" as unknown as number, organizationId: ORG, parentParcelId: tract.id, childParcelId: 555 } as Row,
    );
    mem.subdivision.pricingRules.push(
      { id: "pricing-sample" as unknown as number, organizationId: ORG, parentParcelId: tract.id, name: "Tract pricing" } as Row,
      { id: "pricing-org-default" as unknown as number, organizationId: ORG, parentParcelId: null, name: "Org default" } as Row,
    );
    // A child lot split off the tract: a real parcel with a non-sample
    // APN, linked by parentParcelId (SET NULL by schema design).
    const childLot = await storage.createProperty({
      organizationId: ORG,
      apn: "220-14-001",
      parentParcelId: tract.id,
      address: "Lot 1, Hwy 290 Tract",
      state: "TX",
      county: "Hays",
      sizeAcres: "0.25",
      status: "owned",
    });

    const { cleared } = await clearSampleDataForOrg(String(ORG));

    expect(cleared.subdivisionPlans).toBe(1);
    expect(cleared.lotBasisAllocations).toBe(1);
    expect(cleared.lotPricingRules).toBe(1);
    expect(mem.subdivision.plans.map((p) => p.id)).toEqual(["plan-real"]);
    expect(mem.subdivision.basisAllocations).toHaveLength(0);
    expect(mem.subdivision.pricingRules.map((p) => p.id)).toEqual(["pricing-org-default"]);
    // The child lot survives as a standalone parcel; the tract is gone.
    expect(mem.properties.map((p) => p.id)).toEqual([childLot.id]);
  });
});

describe("alignment with the legacy demo-clear flow", () => {
  it("uses exactly the markers the shipped clear endpoint keys on", () => {
    // The legacy flow (DELETE /api/onboarding/sample-data → clearSampleData)
    // filters leads on source === "sample_data" and properties on
    // apn.startsWith("SAMPLE-"). These constants ARE that convention.
    expect(SAMPLE_LEAD_SOURCE).toBe("sample_data");
    expect(SAMPLE_APN_PREFIX).toBe("SAMPLE-");
  });

  it("no seeded lead ever masquerades under a real acquisition source (the old completeOnboarding bug)", () => {
    for (const businessType of BUSINESS_TYPE_IDS) {
      const f = buildSampleFixtures(ORG, businessType);
      for (const lead of f.leads) {
        expect(lead.source).toBe(SAMPLE_LEAD_SOURCE);
        expect(["direct_mail", "cold_call", "referral", "expired_listing"]).not.toContain(
          lead.source,
        );
      }
    }
  });
});

describe("CF-DEF-1: a seeded carried note links to the deal it came from", () => {
  it("creative_finance note's originatingDealId is the persisted closed disposition on its parcel", async () => {
    await seedSampleDataForOrg(String(ORG), "creative_finance");
    expect(mem.notes.length).toBe(1);
    const note = mem.notes[0];
    const deal = mem.deals.find((d) => d.id === note.originatingDealId);
    expect(deal, "originatingDealId resolves to a seeded deal").toBeDefined();
    expect(deal?.type).toBe("disposition");
    expect(deal?.propertyId).toBe(note.propertyId);
  });
});

describe("per-business-type shaping", () => {
  const noteExpectations: Record<string, number> = {
    land_flipper: 1,
    note_investor: 3,
    hybrid: 1,
    creative_finance: 1,
    mobile_home: 1,
    residential_wholesaler: 0,
    fix_and_flip: 0,
    buy_and_hold: 0,
    short_term_rental: 0,
    commercial: 0,
    developer: 0,
    subdivider: 0,
    tax_lien_deed: 0,
    multifamily: 0,
    agent_investor: 0,
  };

  it("note books appear only where the vertical genuinely carries paper", () => {
    for (const businessType of BUSINESS_TYPE_IDS) {
      const f = buildSampleFixtures(ORG, businessType);
      expect(f.notes.length, businessType).toBe(noteExpectations[businessType]);
    }
  });

  it("wholesaler ships an assignment; subdivider a lot sale; tax vertical a quiet-title-bound exit", () => {
    expect(buildSampleFixtures(ORG, "residential_wholesaler").deals.map((d) => d.type)).toContain(
      "assignment",
    );
    const sub = buildSampleFixtures(ORG, "subdivider");
    expect(sub.deals.some((d) => d.type === "disposition" && d.status === "in_escrow")).toBe(true);
    const tax = buildSampleFixtures(ORG, "tax_lien_deed");
    expect(tax.deals.some((d) => d.notes.toLowerCase().includes("quiet title"))).toBe(true);
  });

  it("unknown / future business types fall back to the land flipper set (never blank)", () => {
    const fallback = buildSampleFixtures(ORG, "some_future_vertical");
    const land = buildSampleFixtures(ORG, "land_flipper");
    expect(fallback.properties.map((p) => p.apn)).toEqual(land.properties.map((p) => p.apn));
  });

  it("no fabricated values: every monetary field is a fixed finite string", () => {
    for (const businessType of BUSINESS_TYPE_IDS) {
      const f = buildSampleFixtures(ORG, businessType);
      for (const p of f.properties) {
        for (const field of [p.assessedValue, p.marketValue, p.purchasePrice, p.listPrice]) {
          expect(typeof field).toBe("string");
          expect(Number.isFinite(Number(field)), `${businessType} ${p.apn}`).toBe(true);
        }
      }
      for (const n of f.notes) {
        expect(Number.isFinite(Number(n.currentBalance))).toBe(true);
        expect(Number.isFinite(Number(n.monthlyPayment))).toBe(true);
      }
    }
  });
});

describe("vertical-deep sample rows — MF-DEF-2 / DEV-DEF-2 / FF-DEF-4", () => {
  it("mobile_home (MH-DEF-1): seeds a small sample park of pads with BOTH park-owned and tenant-owned homes, leases on the occupied ones, and clearly labelled sample data", async () => {
    const result = await seedSampleDataForOrg(String(ORG), "mobile_home");
    const pads = mem.rentalUnits.filter((u) => u.kind === "pad");
    expect(pads.length).toBe(8);
    expect(result.counts.rentalUnits).toBe(8);
    expect(new Set(pads.map((p) => p.homeOwnership).filter(Boolean))).toEqual(new Set(["park_owned", "tenant_owned"]));
    expect(pads.filter((p) => p.homeOwnership === "park_owned").length).toBe(3);
    expect(pads.filter((p) => p.homeOwnership === "tenant_owned").length).toBe(4);
    // One vacant pad: no recorded home, no lease.
    expect(pads.filter((p) => p.homeOwnership === undefined).length).toBe(1);
    expect(result.counts.rentalLeases).toBe(7);
    expect(result.counts.tenants).toBe(7);
    for (const p of pads) expect(String(p.notes)).toMatch(/^Sample pad/);
    // The pads sit on a seeded SAMPLE property (so the clear path removes them)
    // that says it is sample data.
    const parkId = new Set(pads.map((p) => p.propertyId));
    expect(parkId.size).toBe(1);
    const park = mem.properties.find((p) => p.id === [...parkId][0]);
    expect(String(park?.apn).startsWith("SAMPLE-")).toBe(true);
    expect(String(park?.description)).toMatch(/sample/i);
    // No lot/home component charges are invented: the split is left for the operator.
    expect(mem.rentalUnits.every((u) => !("rentComponent" in u))).toBe(true);
  });

  it("multifamily: 12 units, 11 leases + tenants, and a trailing-12 expense ledger whose MEASURED NOI (via shared/rental/noi.ts) is ≈ $62k/yr", async () => {
    const result = await seedSampleDataForOrg(String(ORG), "multifamily");
    expect(result.counts.rentalUnits).toBe(12);
    expect(result.counts.rentalLeases).toBe(11);
    expect(result.counts.tenants).toBe(11);
    expect(result.counts.propertyExpenses).toBe(84); // 7 categories × 12 months
    expect(mem.rentalUnits.length).toBe(12);
    expect(mem.tenants.length).toBe(11);
    expect(mem.leaseTenants.length).toBe(11);

    // The NOI proof runs the product's own computation over the seeded
    // rows, exactly as routes-investor-analytics' snapshot does:
    // collections = Σ active lease rent; op-ex = measured ledger ÷ 12.
    const monthlyRentCollectedCents = mem.rentalLeases
      .filter((l) => l.status === "active")
      .reduce((s, l) => s + Number(l.monthlyRentCents), 0);
    expect(monthlyRentCollectedCents).toBe(905000); // 6×$800 + 5×$850

    const measured = summarizeMeasuredOpEx(
      mem.propertyExpenses.map((e) => ({
        category: e.category as never,
        amountCents: Number(e.amountCents),
        isOperating: Boolean(e.isOperating),
        incurredOn: String(e.incurredOn),
      })),
    );
    expect(measured.rowCount).toBe(84);
    expect(measured.monthsCovered).toBe(12); // full trailing-12 coverage
    expect(measured.sumCents).toBe(4660000); // $46,600/yr of operating expenses

    const decision = decideOperatingExpense({
      hasMeasured: measured.rowCount > 0,
      measuredOpExMonthlyCents: Math.round(measured.sumCents / 12),
      opExBps: undefined,
      isCommercial: false,
      monthlyRentCollectedCents,
    });
    expect(decision.opExSource).toBe("measured_expenses");
    const { noiAnnualCents } = computeNoi({
      monthlyRentCollectedCents,
      opExMonthlyCents: decision.opExMonthlyCents,
    });
    // The property copy promises "current NOI $62k" — the seeded books
    // must measure to it (within the monthly-rounding the product does).
    expect(noiAnnualCents).not.toBeNull();
    expect(Math.abs((noiAnnualCents as number) - 6200000)).toBeLessThanOrEqual(25000);
  });

  it("developer: the Hwy 290 tract carries a permit checklist with gates in mixed states", async () => {
    const result = await seedSampleDataForOrg(String(ORG), "developer");
    expect(result.counts.permitChecklists).toBe(1);
    expect(result.counts.permitGates).toBeGreaterThan(0);
    expect(mem.permitChecklists.length).toBe(1);
    expect(mem.permitChecklists[0].templateKey).toBe("generic_residential_subdivision_v1");
    const gates = mem.permitGates.filter((g) => g.checklistId === mem.permitChecklists[0].id);
    expect(gates.length).toBe(result.counts.permitGates);
    expect(gates.filter((g) => g.status === "approved").length).toBe(1);
    const inReview = gates.filter((g) => g.status === "in_review");
    expect(inReview.length).toBe(1);
    expect(inReview[0].expectedReturnAt).toBeTruthy();
    expect(gates.filter((g) => g.status === "not_started").length).toBe(gates.length - 2);
  });

  it("subdivider: the parent tract carries the SAME 7-gate checklist as developer, filed under its own county", async () => {
    const sub = await seedSampleDataForOrg(String(ORG), "subdivider");
    expect(sub.counts.permitChecklists).toBe(1);
    const subGates = mem.permitGates.map((g) => `${g.gateKey}:${g.status}`);
    expect(subGates.length).toBe(7);
    expect(mem.permitChecklists[0].templateKey).toBe("generic_residential_subdivision_v1");
    // Attached to the parent parcel (the tract mid-split), not the lot.
    const parent = mem.properties.find((p) => String(p.apn) === "SAMPLE-SD1-141");
    expect(mem.permitChecklists[0].parentParcelId).toBe(parent?.id);
    // County follows the property, never a hard-coded Hays.
    expect(mem.permitChecklists[0].countyName).toBe("Burnet");

    resetMem();
    await seedSampleDataForOrg(String(ORG), "developer");
    expect(mem.permitChecklists[0].countyName).toBe("Hays");
    expect(mem.permitGates.map((g) => `${g.gateKey}:${g.status}`)).toEqual(subGates);
  });

  it("fix_and_flip: SAMPLE-F01 carries a rehab — $165k purchase, ~$285k ARV, priced lines summing to ~$38k with kitchen + 2 baths in progress", async () => {
    const result = await seedSampleDataForOrg(String(ORG), "fix_and_flip");
    expect(result.counts.rehabs).toBe(1);
    expect(result.counts.rehabLineItems).toBeGreaterThan(0);
    expect(mem.rehabs.length).toBe(1);
    const rehab = mem.rehabs[0];
    expect(rehab.purchasePriceCents).toBe(16500000);
    expect(rehab.arvCents).toBe(28500000);
    expect(rehab.budgetTotalCents).toBe(3800000);
    const lines = mem.rehabLineItems.filter((li) => li.rehabId === rehab.id);
    expect(lines.reduce((s, li) => s + Number(li.budgetCents), 0)).toBe(3800000);
    const inProgress = lines.filter((li) => li.startedAt != null && li.completedAt == null);
    expect(inProgress.map((li) => li.category).sort()).toEqual(["bathroom", "bathroom", "kitchen"]);
  });

  it("verticals without deep rows keep byte-identical counts — no extended keys leak into them", async () => {
    const land = await seedSampleDataForOrg(String(ORG), "land_flipper");
    expect(land.counts).toEqual({ leads: 5, properties: 3, deals: 2, notes: 1 });
    expect(mem.rentCharges.length).toBe(0);
    expect(mem.rentalLeases.length).toBe(0);
  });

  it("buy_and_hold carries the rental job its 'Leased' stage promises: one unit, one ACTIVE lease, a posted-and-paid year, one open charge, a deposit, a year of expenses", async () => {
    const result = await seedSampleDataForOrg(String(ORG), "buy_and_hold");
    expect(result.counts).toMatchObject({
      leads: 2, properties: 2, deals: 2, notes: 0,
      rentalUnits: 1, rentalLeases: 1, tenants: 1,
      rentCharges: 11, rentPayments: 10, securityDeposits: 1,
    });
    const lease = mem.rentalLeases[0];
    expect(lease).toMatchObject({ status: "active", monthlyRentCents: 115000, securityDepositCents: 115000, rentDueDayOfMonth: 1, unitLabel: null });
    // The lease sits on the OWNED sample house — the one the closed deal is on.
    const house = mem.properties.find((p) => p.id === lease.propertyId)!;
    expect(house).toMatchObject({ apn: "SAMPLE-BH1-611", status: "owned" });
    expect(mem.deals.find((d) => d.propertyId === house.id)).toMatchObject({ status: "closed" });
    // Every charge is one month's rent, due the 1st; exactly one is open, and it
    // is NEWER than every paid one (a payment goes to the oldest open charge first).
    expect(mem.rentCharges.every((c) => c.amountCents === 115000 && String(c.dueDate).endsWith("-01"))).toBe(true);
    const open = mem.rentCharges.filter((c) => (c.balanceCents as number) > 0);
    const paid = mem.rentCharges.filter((c) => c.balanceCents === 0);
    expect(open).toHaveLength(1);
    expect(paid).toHaveLength(10);
    expect(open[0].paidCents).toBe(0);
    expect(paid.every((c) => String(c.dueDate) < String(open[0].dueDate))).toBe(true);
    // Every payment clears exactly the charge it names, in full, with one allocation line,
    // and was received on or before today.
    const today = new Date().toISOString().slice(0, 10);
    for (const pay of mem.rentPayments) {
      const charge = mem.rentCharges.find((c) => c.id === pay.rentChargeId)!;
      expect(pay).toMatchObject({ amountCents: charge.amountCents, allocatedCents: charge.amountCents, unappliedCents: 0, isPartial: false, payorType: "tenant" });
      expect(String(pay.receivedAt) <= today).toBe(true);
      expect(String(pay.receivedAt) >= String(charge.dueDate)).toBe(true);
      const lines = mem.rentAllocations.filter((a) => a.paymentId === pay.id);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ rentChargeId: charge.id, appliedCents: charge.amountCents, balanceBeforeCents: charge.amountCents, balanceAfterCents: 0 });
    }
    // The tenant has no contact details; the payments no processor reference.
    expect(mem.tenants[0]).toMatchObject({ email: null, phone: null, sourceChannel: "sample_data" });
    expect(mem.rentPayments.every((p) => p.stripePaymentIntentId == null && p.referenceNumber == null)).toBe(true);
    expect(mem.securityDeposits[0]).toMatchObject({ heldCents: 115000, leaseId: lease.id });
    // The unit's asking rent is the lease rent, and the label is the product's SFR label.
    expect(mem.rentalUnits[0]).toMatchObject({ label: "Whole property", marketRentCents: 115000, status: "active" });
    // A year of operating expenses, every month covered, none non-operating.
    expect(new Set(mem.propertyExpenses.map((e) => e.incurredOn?.toString().slice(0, 7))).size).toBe(12);
    expect(mem.propertyExpenses.every((e) => e.isOperating === true)).toBe(true);
  });

  it("clearing buy_and_hold removes every row the seed added, ledger and deposit included", async () => {
    const seeded = await seedSampleDataForOrg(String(ORG), "buy_and_hold");
    const { cleared } = await clearSampleDataForOrg(String(ORG));
    expect(cleared).toEqual(seeded.counts);
    for (const table of [mem.rentalUnits, mem.rentalLeases, mem.leaseTenants, mem.tenants, mem.propertyExpenses, mem.rentCharges, mem.rentPayments, mem.rentAllocations, mem.securityDeposits]) {
      expect(table.length).toBe(0);
    }
  });

  it("clearing a multifamily org removes the deep rows too — tenants included — and reports the same counts it seeded", async () => {
    const seeded = await seedSampleDataForOrg(String(ORG), "multifamily");
    const { cleared } = await clearSampleDataForOrg(String(ORG));
    expect(cleared).toEqual(seeded.counts);
    expect(mem.rentalUnits.length).toBe(0);
    expect(mem.rentalLeases.length).toBe(0);
    expect(mem.leaseTenants.length).toBe(0);
    expect(mem.tenants.length).toBe(0);
    expect(mem.propertyExpenses.length).toBe(0);
  });

  it("seeding multifamily twice never duplicates the deep rows", async () => {
    const first = await seedSampleDataForOrg(String(ORG), "multifamily");
    const second = await seedSampleDataForOrg(String(ORG), "multifamily");
    expect(second.seeded).toBe(false);
    expect(second.counts).toEqual(first.counts);
    expect(mem.rentalUnits.length).toBe(12);
    expect(mem.propertyExpenses.length).toBe(84);
  });
});

describe("short_term_rental sample stays — STR-DEF-2", () => {
  const isoOffset = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

  it("the owned sample cabin gets one unit and recorded stays, all marked as sample data", async () => {
    const result = await seedSampleDataForOrg(String(ORG), "short_term_rental");
    expect(result.counts.reservations).toBe(9);
    expect(result.counts.rentalUnits).toBe(1);
    expect(mem.reservations.length).toBe(9);
    const owned = mem.properties.find((p) => p.apn === "SAMPLE-ST2-722")!;
    const prospect = mem.properties.find((p) => p.apn === "SAMPLE-ST1-711")!;
    // Stays live on the owned cabin only — never on the acquisition prospect.
    expect(mem.reservations.every((r) => r.propertyId === owned.id)).toBe(true);
    expect(mem.reservations.some((r) => r.propertyId === prospect.id)).toBe(false);
    for (const r of mem.reservations) {
      expect(String(r.guestName)).toMatch(/^Sample guest/);
      expect(String(r.notes)).toMatch(/^Sample stay/);
      expect(r.unitId).toBe(mem.rentalUnits[0].id);
    }
    // A mix of channels, one cancelled, and upcoming stays.
    expect(new Set(mem.reservations.map((r) => r.channel))).toEqual(new Set(["airbnb", "vrbo", "direct"]));
    expect(mem.reservations.filter((r) => r.status === "cancelled").length).toBe(1);
    expect(mem.reservations.filter((r) => r.status === "booked").length).toBe(2);
  });

  it("the product's own metrics engine reads real occupancy, ADR and RevPAR over the default 30-day window", async () => {
    await seedSampleDataForOrg(String(ORG), "short_term_rental");
    const windowStart = isoOffset(-30);
    const windowEnd = isoOffset(0);
    const nights = windowNights(windowStart, windowEnd)!;
    const m = computeStrMetrics({
      windowStart,
      windowEnd,
      availableUnitNights: mem.rentalUnits.length * nights,
      reservations: mem.reservations.map((r) => ({
        checkIn: String(r.checkIn),
        checkOut: String(r.checkOut),
        status: String(r.status),
        grossBookingCents: r.grossBookingCents as number,
        cleaningFeeCents: r.cleaningFeeCents as number,
        taxesCents: r.taxesCents as number,
      })),
    } as Parameters<typeof computeStrMetrics>[0]);
    expect(m.bookedNights).toBe(20); // cancelled + upcoming stays excluded
    expect(m.occupancyBps).toBe(Math.round((20 / nights) * 10000));
    expect(m.adrCents).not.toBeNull();
    // ADR is the room revenue per booked night: every fixture rate is $175–$210.
    expect(m.adrCents!).toBeGreaterThan(17500);
    expect(m.adrCents!).toBeLessThan(21000);
    expect(m.revparCents).not.toBeNull();
  });

  it("each stay's recorded money is internally consistent (payout = gross − channel fee; direct pays no fee)", async () => {
    await seedSampleDataForOrg(String(ORG), "short_term_rental");
    for (const r of mem.reservations) {
      expect(Number(r.payoutCents)).toBe(Number(r.grossBookingCents) - Number(r.channelFeeCents));
      expect(Number(r.cleaningFeeCents)).toBeGreaterThan(0);
      expect(Number(r.nights)).toBe(
        Math.round((Date.parse(String(r.checkOut)) - Date.parse(String(r.checkIn))) / 86_400_000),
      );
      if (r.channel === "direct") expect(Number(r.channelFeeCents)).toBe(0);
    }
  });

  it("seeding twice never duplicates the stays, and clearing removes them with the property", async () => {
    const first = await seedSampleDataForOrg(String(ORG), "short_term_rental");
    const second = await seedSampleDataForOrg(String(ORG), "short_term_rental");
    expect(second.seeded).toBe(false);
    expect(second.counts).toEqual(first.counts);
    expect(mem.reservations.length).toBe(9);
    const { cleared } = await clearSampleDataForOrg(String(ORG));
    expect(cleared).toEqual(first.counts);
    expect(mem.reservations.length).toBe(0);
    expect(mem.rentalUnits.length).toBe(0);
  });

  it("other verticals seed no stays", async () => {
    await seedSampleDataForOrg(String(ORG), "buy_and_hold");
    expect(mem.reservations.length).toBe(0);
  });
});

describe("commercial sample rows — COM-DEF-1", () => {
  it("a commercial seed lands 3 leases carrying commercial terms, rent steps and a CAM pool (it used to land none)", async () => {
    const result = await seedSampleDataForOrg(String(ORG), "commercial");
    expect(result.counts.rentalLeases).toBe(3);
    expect(result.counts.tenants).toBe(3);
    expect(result.counts.camPools).toBe(1);
    expect(result.counts.rentScheduleSteps).toBe(3);
    expect(mem.rentalUnits.map((u) => u.kind)).toEqual(["suite", "suite", "suite"]);

    // Commercial terms are present on every lease (the Commercial tab's
    // rows are keyed on them) and the shares fit the building.
    for (const lease of mem.rentalLeases) {
      expect(lease.leaseType).toBe("nnn");
      expect(Number(lease.rentableSqft)).toBeGreaterThan(0);
      expect(Number(lease.camEstimateMonthlyCents)).toBeGreaterThan(0);
    }
    const sqft = mem.rentalLeases.reduce((n, l) => n + Number(l.rentableSqft), 0);
    expect(sqft).toBe(mem.camPools[0].totalRentableSqft);
    // Base rents: $12,350/mo = $148,200/yr — what the property copy states.
    const annual = mem.rentalLeases.reduce((n, l) => n + Number(l.monthlyRentCents), 0) * 12;
    expect(annual).toBe(14820000);
    expect(mem.properties[0].description).toContain("$148,200/yr");
    // Percentage rent and a contractual late fee are recorded TERMS; no tenant
    // sales were invented to go with them.
    expect(mem.rentalLeases.filter((l) => l.pctRentBps != null).length).toBe(1);
    expect(mem.rentalLeases.filter((l) => l.lateFeeType === "flat").length).toBe(2);
    expect(mem.rentSchedule.every((st) => ["fixed_pct", "fixed_amount"].includes(String(st.stepType)))).toBe(true);
  });

  it("the seeded rows run through the product's own engines: rent steps escalate, and the CAM reconciliation computes (not refuses) from the pool's actuals", async () => {
    await seedSampleDataForOrg(String(ORG), "commercial");
    const pool = mem.camPools[0];
    // Exactly the route's window filter (POST /api/cam-pools/:id/reconciliations/generate):
    // only expenses incurred inside the pool's period count as actuals.
    const rows = mem.propertyExpenses
      .filter((e) => String(e.incurredOn) >= String(pool.periodStart) && String(e.incurredOn) <= String(pool.periodEnd))
      .map((e) => ({
        category: e.category as never,
        amountCents: Number(e.amountCents),
        isOperating: Boolean(e.isOperating),
        incurredOn: String(e.incurredOn),
      }));

    for (const lease of mem.rentalLeases) {
      // Escalation: rent today is the base; after the step it is higher.
      const steps: RentScheduleStepInput[] = mem.rentSchedule
        .filter((st) => st.leaseId === lease.id)
        .map((st) => ({
          effectiveMonth: String(st.effectiveMonth),
          stepType: st.stepType as RentScheduleStepInput["stepType"],
          amountCents: (st.amountCents as number | null) ?? null,
          pctBps: (st.pctBps as number | null) ?? null,
          cpiIndexBase: null,
          cpiIndexCurrent: null,
          floorPctBps: null,
          ceilingPctBps: null,
        }));
      const base = Number(lease.monthlyRentCents);
      const now = new Date();
      const todayKey = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
      const laterKey = String(steps[0].effectiveMonth).slice(0, 7);
      expect(effectiveBaseRentForMonth(base, steps, todayKey)).toBe(base);
      expect(effectiveBaseRentForMonth(base, steps, laterKey)).toBeGreaterThan(base);

      // CAM: engine accepts the lease's pro-rata from sqft and the pool's
      // 12 complete months. The billed figure is the operator's, passed in.
      const result = computeCamReconciliation({
        pool: {
          recoverableCategories: pool.recoverableCategories as never,
          totalRentableSqft: pool.totalRentableSqft as number,
          adminFeeBps: pool.adminFeeBps as number,
          grossUpPct: null,
          periodStart: String(pool.periodStart),
          periodEnd: String(pool.periodEnd),
        },
        lease: {
          camProRataBps: null,
          rentableSqft: lease.rentableSqft as number,
          camBaseYearStopCents: null,
          leaseType: lease.leaseType as never,
          termStart: String(lease.startDate),
          termEnd: String(lease.endDate),
        },
        rows,
        estimatedBilledCents: Number(lease.camEstimateMonthlyCents) * 12,
      });
      expect(result.refusedReason, `${lease.unitLabel}`).toBeNull();
      expect(result.coverageComplete).toBe(true);
      expect(result.poolActualCents).toBe(2970000); // $29,700 of recoverable spend
    }
  });

  it("clearing removes the commercial rows (leases, tenants, steps, pool) and reports what it seeded; reseeding never duplicates", async () => {
    const first = await seedSampleDataForOrg(String(ORG), "commercial");
    const second = await seedSampleDataForOrg(String(ORG), "commercial");
    expect(second.seeded).toBe(false);
    expect(second.counts).toEqual(first.counts);
    expect(mem.rentalLeases.length).toBe(3);
    expect(mem.camPools.length).toBe(1);
    expect(mem.rentSchedule.length).toBe(3);

    const { cleared } = await clearSampleDataForOrg(String(ORG));
    expect(cleared).toEqual(first.counts);
    expect(mem.rentalLeases.length).toBe(0);
    expect(mem.tenants.length).toBe(0);
    expect(mem.camPools.length).toBe(0);
    expect(mem.rentSchedule.length).toBe(0);
  });

  it("no other vertical's seed grows commercial rows", async () => {
    for (const businessType of BUSINESS_TYPE_IDS) {
      if (businessType === "commercial") continue;
      resetMem();
      await seedSampleDataForOrg(String(ORG), businessType);
      expect(mem.camPools.length, businessType).toBe(0);
      expect(mem.rentSchedule.length, businessType).toBe(0);
    }
  });
});

describe("tax_lien_deed — the persona's own screens carry sample rows", () => {
  const TODAY = () => new Date().toISOString().slice(0, 10);

  it("seeds certificates across two states, a sale with lots, and a quiet-title case, all marked sample", async () => {
    const r = await seedSampleDataForOrg(String(ORG), "tax_lien_deed");
    expect(r.counts).toMatchObject({ taxCertificates: 3, taxSaleAuctions: 1, taxSaleListings: 3, quietTitleCases: 1, quietTitleSteps: 10 });
    const certs = mem.taxCertificates;
    expect(new Set(certs.map((c) => c.state)).size).toBe(2);
    // Different interest models, read from the encoded rules — not typed here.
    const models = new Set(certs.map((c) => STATE_REDEMPTION_RULES[c.state as string].interestModel));
    expect(models.size).toBe(2);
    for (const row of [...certs, ...mem.taxListings, ...mem.quietTitleCases]) {
      expect(String(row.apn).startsWith(SAMPLE_APN_PREFIX)).toBe(true);
      expect(row.organizationId).toBe(ORG);
    }
    // Exactly one active certificate inside 30 days of its deadline.
    const soon = certs.filter((c) => c.status === "active" && (Date.parse(c.redemptionDeadline as string) - Date.parse(TODAY())) / 86_400_000 <= 30 && (Date.parse(c.redemptionDeadline as string) - Date.parse(TODAY())) / 86_400_000 >= 0);
    expect(soon).toHaveLength(1);
  });

  it("uses only encoded state rules: every deadline is COMPUTED from the sale date, every sale type is the rule's", async () => {
    await seedSampleDataForOrg(String(ORG), "tax_lien_deed");
    expect(mem.taxCertificates.length).toBeGreaterThan(0);
    for (const c of mem.taxCertificates) {
      const rule = STATE_REDEMPTION_RULES[c.state as string];
      expect(rule, `no encoded rule for ${c.state}`).toBeTruthy();
      expect(rule.interestModel).not.toBe("no_redemption");
      expect(c.saleType).toBe(rule.saleType);
      expect(c.redemptionDeadline).toBe(computeRedemptionDeadline({ state: c.state as string, saleDate: c.saleDate as string }));
    }
    for (const l of mem.taxListings) {
      expect(STATE_REDEMPTION_RULES[l.state as string]).toBeTruthy();
      expect(l.saleType).toBe(STATE_REDEMPTION_RULES[l.state as string].saleType);
      expect(l.redemptionPeriodMonths).toBe(STATE_REDEMPTION_RULES[l.state as string].redemptionPeriodMonths);
    }
  });

  it("the quiet-title case sits on a certificate the route's own gate would accept (deed, redemption expired)", async () => {
    await seedSampleDataForOrg(String(ORG), "tax_lien_deed");
    const [c] = mem.quietTitleCases;
    const cert = mem.taxCertificates.find((x) => x.id === c.certificateId)!;
    expect(cert).toBeTruthy();
    expect(["redeemed", "cancelled"]).not.toContain(cert.status);
    expect((cert.redemptionDeadline as string) < TODAY()).toBe(true);
    expect(cert.apn).toBe(c.apn);
    // Step dates are never invented (founder decision 2026-10-28).
    expect(mem.quietTitleSteps.every((st) => st.requiredByDate === null)).toBe(true);
  });

  it("seeding twice never duplicates the tax rows", async () => {
    await seedSampleDataForOrg(String(ORG), "tax_lien_deed");
    const again = await seedSampleDataForOrg(String(ORG), "tax_lien_deed");
    expect(again.seeded).toBe(false);
    expect([mem.taxCertificates.length, mem.taxListings.length, mem.taxAuctions.length, mem.quietTitleCases.length]).toEqual([3, 3, 1, 1]);
    // ...including when the completion flag was lost and the seed resumes.
    mem.orgs.set(ORG, { id: ORG, onboardingData: {} });
    await seedSampleDataForOrg(String(ORG), "tax_lien_deed");
    expect([mem.taxCertificates.length, mem.taxListings.length, mem.taxAuctions.length, mem.quietTitleCases.length, mem.quietTitleSteps.length]).toEqual([3, 3, 1, 1, 10]);
  });

  it("the wipe leaves ZERO sample tax rows, reports what it removed, and never touches the customer's own rows or another org's", async () => {
    await seedSampleDataForOrg(String(ORG), "tax_lien_deed");
    const OTHER = 99;
    mem.orgs.set(OTHER, { id: OTHER, onboardingData: {} });
    await seedSampleDataForOrg(String(OTHER), "tax_lien_deed");
    // The customer's own rows, same org.
    mem.taxCertificates.push({ id: "real-cert", organizationId: ORG, apn: "12-34-567", state: "FL" } as unknown as Row);
    mem.taxListings.push({ id: 9001, organizationId: ORG, apn: "12-34-568", auctionId: null } as unknown as Row);
    mem.quietTitleCases.push({ id: "real-qt", organizationId: ORG, apn: "12-34-567", certificateId: "real-cert" } as unknown as Row);

    const { cleared } = await clearSampleDataForOrg(String(ORG));
    expect(cleared).toMatchObject({ taxCertificates: 3, taxSaleAuctions: 1, taxSaleListings: 3, quietTitleCases: 1, quietTitleSteps: 10 });
    const mine = (rows: Row[]) => rows.filter((r) => r.organizationId === ORG);
    expect(mine(mem.taxCertificates).map((c) => c.id)).toEqual(["real-cert"]);
    expect(mine(mem.taxListings).map((l) => l.id)).toEqual([9001]);
    expect(mine(mem.quietTitleCases).map((c) => c.id)).toEqual(["real-qt"]);
    expect(mine(mem.taxAuctions)).toHaveLength(0);
    expect(mem.quietTitleSteps.filter((st) => st.organizationId === ORG)).toHaveLength(0);
    // The other org still has its full set.
    expect(mem.taxCertificates.filter((c) => c.organizationId === OTHER)).toHaveLength(3);
    expect(mem.quietTitleSteps.filter((st) => st.organizationId === OTHER)).toHaveLength(10);
  });

  it("no other persona is given tax rows", async () => {
    for (const t of BUSINESS_TYPE_IDS.filter((x) => x !== "tax_lien_deed")) {
      resetMem();
      await seedSampleDataForOrg(String(ORG), t);
      expect(mem.taxCertificates, t).toHaveLength(0);
      expect(mem.taxListings, t).toHaveLength(0);
    }
  });
});

describe("the seeder signs the compliance records it causes", () => {
  // An active sample note passes the activation gate, which writes an
  // append-only record. Once the clear deletes the note, that record is all
  // that is left, and the seller-finance counter would read it as a real deal
  // unless it says who wrote it (sampleClearIsNotADeal.realdb.test.ts proves
  // the counter side against a database).
  it("every sample note, for every business type, is created with the seeder's recorded_by", async () => {
    let notesSeen = 0;
    for (const businessType of BUSINESS_TYPE_IDS) {
      resetMem();
      await seedSampleDataForOrg(String(ORG), businessType);
      expect(mem.noteRecordedBy.size, businessType).toBe(mem.notes.length);
      for (const [, recordedBy] of mem.noteRecordedBy) {
        expect(recordedBy, businessType).toBe(SAMPLE_SEEDER_RECORDED_BY);
        notesSeen++;
      }
    }
    expect(notesSeen).toBeGreaterThan(0);
  });
});

describe("input validation", () => {
  it("rejects a non-numeric org id", async () => {
    await expect(seedSampleDataForOrg("not-an-id", "land_flipper")).rejects.toThrow(
      /Invalid organization id/,
    );
    await expect(clearSampleDataForOrg("not-an-id")).rejects.toThrow(/Invalid organization id/);
  });

  it("rejects a missing organization", async () => {
    await expect(seedSampleDataForOrg("999", "land_flipper")).rejects.toThrow(
      /Organization not found/,
    );
    await expect(clearSampleDataForOrg("999")).rejects.toThrow(/Organization not found/);
  });
});
