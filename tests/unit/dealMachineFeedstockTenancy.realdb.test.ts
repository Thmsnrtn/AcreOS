/**
 * dealMachineFeedstockTenancy.realdb.test.ts — against a real Postgres, the
 * deal machine's feedstock for org A is org A's alone.
 *
 * Two orgs target the same county and each imports a listing there; org B
 * also holds a lead whose APN matches org A's listing. Then:
 *   - org A's matches contain its own listing and never org B's;
 *   - org B's lead does not dedup org A's listing (dedup is per org);
 *   - a listing with no organization (a platform row) is never a candidate;
 *   - org A's own lead on a listing removes that listing from A's matches.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("dealMachineFeedstockTenancy.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const tag = `dmf-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const ids = { orgA: 0, orgB: 0, listings: [] as number[] };
const COUNTY = `Feedstock${tag.slice(-6)}`;

describe.runIf(realDbAvailable)("deal machine feedstock tenancy (real database)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, targetCounties, taxSaleListings, leads } = await import("@shared/schema");
    for (const key of ["orgA", "orgB"] as const) {
      const [org] = await db
        .insert(organizations)
        .values({ name: `${tag}-${key}`, slug: `${tag}-${key}`, ownerId: `${tag}-${key}-owner`, subscriptionStatus: "active" } as never)
        .returning();
      ids[key] = org.id;
      await db.insert(targetCounties).values({ organizationId: org.id, name: COUNTY, state: "AZ", status: "active" });
    }
    const rows = await db
      .insert(taxSaleListings)
      .values([
        { organizationId: ids.orgA, apn: `${tag}-A1`, county: COUNTY, state: "AZ", saleType: "deed", status: "available", taxYearsDelinquent: ["2024"] },
        { organizationId: ids.orgA, apn: `${tag}-A2`, county: COUNTY, state: "AZ", saleType: "deed", status: "available" },
        { organizationId: ids.orgB, apn: `${tag}-B1`, county: COUNTY, state: "AZ", saleType: "deed", status: "available" },
        { organizationId: null, apn: `${tag}-P1`, county: COUNTY, state: "AZ", saleType: "deed", status: "available" },
      ])
      .returning({ id: taxSaleListings.id });
    ids.listings = rows.map((r) => r.id);
    // Org B holds a lead on A1's APN (must NOT dedup A's listing);
    // org A holds a lead on A2 (MUST dedup it).
    await db.insert(leads).values([
      { organizationId: ids.orgB, firstName: "B", lastName: "Lead", apn: `${tag}-A1`, county: COUNTY, state: "AZ", status: "new" } as never,
      { organizationId: ids.orgA, firstName: "A", lastName: "Lead", apn: `${tag}-A2`, county: COUNTY, state: "AZ", status: "new" } as never,
    ]);
  });

  afterAll(async () => {
    if (!ids.orgA) return;
    const { db } = await import("../../server/db");
    const { organizations, targetCounties, taxSaleListings, leads } = await import("@shared/schema");
    const { inArray } = await import("drizzle-orm");
    const orgs = [ids.orgA, ids.orgB];
    if (ids.listings.length) await db.delete(taxSaleListings).where(inArray(taxSaleListings.id, ids.listings));
    await db.delete(leads).where(inArray(leads.organizationId, orgs));
    await db.delete(targetCounties).where(inArray(targetCounties.organizationId, orgs));
    await db.delete(organizations).where(inArray(organizations.id, orgs));
  });

  it("org A matches only its own listing, deduped by its own leads alone", async () => {
    const { matchOrgTaxListings } = await import("../../server/services/dealMachineFeedstock");
    const a = await matchOrgTaxListings(ids.orgA);
    expect(a.ok).toBe(true);
    const apns = a.ok ? a.matches.map((m) => m.apn) : [];
    expect(apns).toEqual([`${tag}-A1`]);
  });

  it("org B matches only its own listing; the platform row is nobody's candidate", async () => {
    const { matchOrgTaxListings } = await import("../../server/services/dealMachineFeedstock");
    const b = await matchOrgTaxListings(ids.orgB);
    const apns = b.ok ? b.matches.map((m) => m.apn) : [];
    expect(apns).toEqual([`${tag}-B1`]);
  });
});
