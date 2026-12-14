/**
 * DEFECT-0258 (4) — "Clear sample data" must not take a customer's own deal
 * with the demo parcel it sits on. Against a REAL database. SYNTHETIC data.
 *
 * The clear path soft-deletes each sample parcel through
 * `propertyRepo.deleteProperty`, whose default soft-deletes every deal on the
 * parcel. The clear passes `{ cascadeDeals: false }` and deletes only the deal
 * ids the seed recorded (3027ee70d). `sampleSeeder.test.ts` proves the clear's
 * logic against an in-memory store that IMITATES the opt-out. This proves the
 * real repository honours it, and that the real clear never reaches the
 * customer's deal.
 *
 *   1. For EVERY registered business type that seeds a deal: seed, add the
 *      customer's own deal on a sample parcel, clear. Every seeded deal is
 *      deleted, and the customer's deal is untouched.
 *   2. Not vacuous: at least one type seeded deals, and the customer's deal
 *      really sat on a parcel the clear deleted.
 *   3. The opt-out is what saves it: the repository's default delete DOES
 *      take a deal on the parcel with it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("sampleClearKeepsCustomerDeal.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `sck${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const orgIds: number[] = [];

async function newOrg(suffix: string): Promise<number> {
  const { db } = await import("../../server/db");
  const { organizations } = await import("@shared/schema");
  const [org] = await db
    .insert(organizations)
    .values({ name: `${tag}${suffix}`, slug: `${tag}${suffix}`, ownerId: `${tag}-o${suffix}` } as never)
    .returning();
  orgIds.push(org.id);
  return org.id;
}

async function dealsOf(orgId: number) {
  const { db } = await import("../../server/db");
  const { deals } = await import("@shared/schema");
  const { eq } = await import("drizzle-orm");
  return db.select({ id: deals.id, propertyId: deals.propertyId, status: deals.status }).from(deals).where(eq(deals.organizationId, orgId));
}

async function insertCustomerDeal(orgId: number, propertyId: number): Promise<number> {
  const { db } = await import("../../server/db");
  const { deals } = await import("@shared/schema");
  const [d] = await db
    .insert(deals)
    .values({ organizationId: orgId, propertyId, type: "acquisition", status: "negotiating", notes: "my own offer" } as never)
    .returning();
  return d.id;
}

describe.runIf(realDbAvailable)("sample clear keeps the customer's own deal on a demo parcel — real database", () => {
  beforeAll(async () => {
    await import("../../server/db");
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { inArray } = await import("drizzle-orm");
    const t = await import("@shared/schema");
    const attempt = (p: Promise<unknown>) => p.catch(() => undefined);
    if (orgIds.length > 0) {
      await attempt(db.delete(t.notes).where(inArray(t.notes.organizationId, orgIds)));
      await attempt(db.delete(t.deals).where(inArray(t.deals.organizationId, orgIds)));
      await attempt(db.delete(t.properties).where(inArray(t.properties.organizationId, orgIds)));
      await attempt(db.delete(t.leads).where(inArray(t.leads.organizationId, orgIds)));
      await attempt(db.delete(t.organizations).where(inArray(t.organizations.id, orgIds)));
    }
    await pool.end();
  });

  it("every business type that seeds a deal: the seeded deals go, the customer's deal stays", async () => {
    const { db } = await import("../../server/db");
    const { properties } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    const { BUSINESS_TYPE_IDS } = await import("@shared/business-types");
    const { seedSampleDataForOrg, clearSampleDataForOrg, SAMPLE_APN_PREFIX } = await import(
      "../../server/services/onboarding/sampleSeeder"
    );

    let typesWithDeals = 0;
    for (const businessType of BUSINESS_TYPE_IDS) {
      const orgId = await newOrg(`-${businessType.replace(/_/g, "")}`);
      await seedSampleDataForOrg(String(orgId), businessType);

      const seeded = await dealsOf(orgId);
      if (seeded.length === 0) continue;
      typesWithDeals++;
      const parcel = seeded[0].propertyId!;
      const [p] = await db.select({ apn: properties.apn }).from(properties).where(eq(properties.id, parcel));
      expect(p.apn.startsWith(SAMPLE_APN_PREFIX), businessType).toBe(true);
      const mine = await insertCustomerDeal(orgId, parcel);

      await clearSampleDataForOrg(String(orgId));

      const after = new Map((await dealsOf(orgId)).map((d) => [d.id, d.status]));
      for (const d of seeded) expect(after.get(d.id), `${businessType}: seeded deal ${d.id}`).toBe("deleted");
      expect(after.get(mine), `${businessType}: the customer's deal`).toBe("negotiating");
      // Not vacuous: the parcel under the customer's deal really was deleted.
      const [gone] = await db.select({ status: properties.status }).from(properties).where(eq(properties.id, parcel));
      expect(gone.status, businessType).toBe("deleted");
    }
    // Population floor: every registered type seeds deals today (15/15 on
    // 2026-12-13). A type that stops seeding one drops out of this proof, so
    // lower the floor deliberately rather than let it shrink unseen.
    expect(typesWithDeals).toBe(BUSINESS_TYPE_IDS.length);
  }, 300_000);

  it("the opt-out is what saves it: the repository's default delete takes a deal on the parcel", async () => {
    const { db } = await import("../../server/db");
    const { properties } = await import("@shared/schema");
    const { storage } = await import("../../server/storage");
    const orgId = await newOrg("-control");
    const [p] = await db
      .insert(properties)
      .values({ organizationId: orgId, apn: `${tag}-ctl`, county: "Test", state: "AZ", sizeAcres: "1.00" } as never)
      .returning();
    const kept = await insertCustomerDeal(orgId, p.id);
    const [p2] = await db
      .insert(properties)
      .values({ organizationId: orgId, apn: `${tag}-ctl2`, county: "Test", state: "AZ", sizeAcres: "1.00" } as never)
      .returning();
    const taken = await insertCustomerDeal(orgId, p2.id);

    await storage.deleteProperty(p.id, orgId, { cascadeDeals: false });
    await storage.deleteProperty(p2.id, orgId);

    const after = new Map((await dealsOf(orgId)).map((d) => [d.id, d.status]));
    expect(after.get(kept)).toBe("negotiating");
    expect(after.get(taken)).toBe("deleted");
  });
});
