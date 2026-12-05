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
 * Storage is fully mocked in-memory (this environment has no DATABASE_URL);
 * deleteProperty emulates the DB's ON DELETE CASCADE for deals/notes, which
 * is the same mechanism the production clear path relies on.
 */

import { isDealStatus } from "@shared/lifecycle/pipeline-status";
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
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
  rentCharges: [] as Row[],
  rentPayments: [] as Row[],
  rentAllocations: [] as Row[],
  securityDeposits: [] as Row[],
  rehabs: [] as Row[],
  rehabLineItems: [] as Row[],
  permitChecklists: [] as Row[],
  permitGates: [] as Row[],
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
      mem.leads = mem.leads.filter(
        (l) => !(l.id === id && (orgId == null || l.organizationId === orgId)),
      );
    },
    async getProperties(orgId: number) {
      return mem.properties.filter((p) => p.organizationId === orgId);
    },
    async createProperty(property: Record<string, unknown>) {
      const row = { id: mem.nextId++, ...property } as Row;
      mem.properties.push(row);
      return row;
    },
    async deleteProperty(id: number, orgId?: number) {
      const target = mem.properties.find(
        (p) => p.id === id && (orgId == null || p.organizationId === orgId),
      );
      if (!target) return;
      mem.properties = mem.properties.filter((p) => p !== target);
      // Emulate DB ON DELETE CASCADE — the mechanism the clear path relies on.
      mem.deals = mem.deals.filter((d) => d.propertyId !== id);
      mem.notes = mem.notes.filter((n) => n.propertyId !== id);
      mem.rentalUnits = mem.rentalUnits.filter((u) => u.propertyId !== id);
      mem.rentalLeases = mem.rentalLeases.filter((l) => l.propertyId !== id);
      mem.propertyExpenses = mem.propertyExpenses.filter((e) => e.propertyId !== id);
      const goneRehabs = mem.rehabs.filter((r) => r.propertyId === id).map((r) => r.id);
      mem.rehabs = mem.rehabs.filter((r) => r.propertyId !== id);
      mem.rehabLineItems = mem.rehabLineItems.filter((li) => !goneRehabs.includes(li.rehabId as number));
      const goneChecklists = mem.permitChecklists.filter((c) => c.parentParcelId === id).map((c) => c.id);
      mem.permitChecklists = mem.permitChecklists.filter((c) => c.parentParcelId !== id);
      mem.permitGates = mem.permitGates.filter((g) => !goneChecklists.includes(g.checklistId as number));
      // Tenants + lease-tenants deliberately NOT cascaded here: tenants
      // carry no property FK in the real schema, so the clear path must
      // remove them explicitly — this mock keeps that honest.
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
    async createNote(note: Record<string, unknown>) {
      const row = { id: mem.nextId++, ...note } as Row;
      mem.notes.push(row);
      return row;
    },
    async deleteNote(id: number, orgId?: number) {
      mem.notes = mem.notes.filter(
        (n) => !(n.id === id && (orgId == null || n.organizationId === orgId)),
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
    async deleteTenant(id: string, orgId: number) {
      mem.tenants = mem.tenants.filter((t) => !(t.id === (id as unknown as number) && t.organizationId === orgId));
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
    },
    async deleteRentalUnitsForProperties(orgId: number, propertyIds: number[]) {
      mem.rentalUnits = mem.rentalUnits.filter(
        (u) => !(u.organizationId === orgId && propertyIds.includes(u.propertyId as number)),
      );
    },
    async deletePropertyExpensesForProperties(orgId: number, propertyIds: number[]) {
      mem.propertyExpenses = mem.propertyExpenses.filter(
        (e) => !(e.organizationId === orgId && propertyIds.includes(e.propertyId as number)),
      );
    },
    async createPropertyExpense(data: Record<string, unknown>) {
      const row = { id: `exp-${mem.nextId++}`, ...data } as unknown as Row;
      mem.propertyExpenses.push(row);
      return row;
    },
    async getPropertyExpenses(orgId: number, propertyId: number) {
      return mem.propertyExpenses.filter((e) => e.organizationId === orgId && e.propertyId === propertyId);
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
  };
  return { storage };
});

import {
  seedSampleDataForOrg,
  clearSampleDataForOrg,
  buildSampleFixtures,
  SAMPLE_LEAD_SOURCE,
  SAMPLE_APN_PREFIX,
} from "../../server/services/onboarding/sampleSeeder";
import { BUSINESS_TYPE_IDS } from "../../shared/business-types";
import {
  summarizeMeasuredOpEx,
  decideOperatingExpense,
  computeNoi,
} from "../../shared/rental/noi";

const ORG = 7;

function resetMem() {
  mem.nextId = 1;
  mem.orgs.clear();
  mem.leads = [];
  mem.properties = [];
  mem.deals = [];
  mem.notes = [];
  mem.rentalUnits = [];
  mem.tenants = [];
  mem.rentalLeases = [];
  mem.leaseTenants = [];
  mem.propertyExpenses = [];
  mem.rentCharges = [];
  mem.rentPayments = [];
  mem.rentAllocations = [];
  mem.securityDeposits = [];
  mem.rehabs = [];
  mem.rehabLineItems = [];
  mem.permitChecklists = [];
  mem.permitGates = [];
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
    expect(again).toMatchObject({ seeded: true, repaired: true, counts: { deals: 0, notes: 0 } });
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

  it("seed → clear → seed works again (fully re-seedable)", async () => {
    const first = await seedSampleDataForOrg(String(ORG), "subdivider");
    await clearSampleDataForOrg(String(ORG));
    const again = await seedSampleDataForOrg(String(ORG), "subdivider");
    expect(again.seeded).toBe(true);
    expect(again.counts).toEqual(first.counts);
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
