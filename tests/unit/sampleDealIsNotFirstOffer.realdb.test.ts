/**
 * DEFECT-0265 (2) — `isSampleLineageDeal`, the read that keeps a demo deal
 * dragged to offer_sent from counting as the customer's first offer, against
 * a REAL Postgres. The unit tests mock the read; this proves the SQL: a deal
 * on a `SAMPLE-` parcel is sample lineage, a deal on a real parcel is not,
 * and another org's sample deal says nothing about this org.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("sampleDealIsNotFirstOffer");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("a sample deal is not the customer's first offer (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  const orgIds: number[] = [];
  let sampleDealId = 0;
  let realDealId = 0;

  const makeOrg = async (tag: string) => {
    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Sample lineage ${tag} ${suffix}`, slug: `sample-lineage-${tag}-${suffix}`, ownerId: `sl-owner-${tag}-${suffix}` })
      .returning();
    orgIds.push(org.id);
    return org.id as number;
  };
  const makeDeal = async (orgId: number, apn: string) => {
    const [property] = await db
      .insert(schema.properties)
      .values({ organizationId: orgId, apn, county: "Test", state: "AZ", sizeAcres: "1.00" } as any)
      .returning();
    const [deal] = await db
      .insert(schema.deals)
      .values({ organizationId: orgId, propertyId: property.id, type: "acquisition", status: "negotiating" } as any)
      .returning();
    return deal.id as number;
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    const { SAMPLE_APN_PREFIX } = await import("../../server/services/onboarding/sampleSeeder");
    const orgId = await makeOrg("a");
    sampleDealId = await makeDeal(orgId, `${SAMPLE_APN_PREFIX}${suffix}`);
    realDealId = await makeDeal(orgId, `123-45-${suffix}`);
    await makeOrg("b");
  });

  afterAll(async () => {
    const { inArray } = drizzle;
    if (orgIds.length === 0) return;
    await db.delete(schema.deals).where(inArray(schema.deals.organizationId, orgIds));
    await db.delete(schema.properties).where(inArray(schema.properties.organizationId, orgIds));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgIds));
  });

  it("a deal on a SAMPLE- parcel is sample lineage", async () => {
    const { isSampleLineageDeal } = await import("../../server/services/dealLifecycleEvents");
    expect(await isSampleLineageDeal(orgIds[0], sampleDealId)).toBe(true);
  });

  it("a deal on a real parcel is not", async () => {
    const { isSampleLineageDeal } = await import("../../server/services/dealLifecycleEvents");
    expect(await isSampleLineageDeal(orgIds[0], realDealId)).toBe(false);
  });

  it("asked as another org, the sample deal is not that org's — the read is org-scoped", async () => {
    const { isSampleLineageDeal } = await import("../../server/services/dealLifecycleEvents");
    expect(await isSampleLineageDeal(orgIds[1], sampleDealId)).toBe(false);
  });
});
