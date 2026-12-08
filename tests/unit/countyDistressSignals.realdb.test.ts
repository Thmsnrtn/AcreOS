/**
 * County distress signals against a REAL database: only the asking org's own
 * tax-sale lists count, an amount no list stated is null (never 0), county
 * spellings merge, and the upcoming-sale window is today..+90 days.
 * Synthetic scope: state "ZZ", a random county name, two synthetic orgs.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("countyDistressSignals.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `cds${Math.floor(Math.random() * 1e9)}`;
const NOW = new Date("2026-12-07T12:00:00Z");
const day = (d: number) => new Date(NOW.getTime() + d * 86_400_000).toISOString().slice(0, 10);

describe.runIf(realDbAvailable)("county distress signals — real database", () => {
  const orgIds: number[] = [];

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, taxSaleListings } = await import("@shared/schema");
    for (const k of ["a", "b"]) {
      const [org] = await db
        .insert(organizations)
        .values({ name: `${tag}-${k}`, slug: `${tag}-${k}`, ownerId: `${tag}-${k}-owner`, subscriptionStatus: "active" } as any)
        .returning();
      orgIds.push(org.id);
    }
    const row = (orgId: number, i: number, county: string, extra: Record<string, unknown>) => ({
      organizationId: orgId,
      apn: `${tag}-${orgId}-${i}`,
      county,
      state: i % 2 ? "zz" : "ZZ",
      saleType: "lien",
      ...extra,
    });
    await db.insert(taxSaleListings).values([
      row(orgIds[0], 1, `${tag} County`, { taxYearsDelinquent: ["2023", "2024"], totalTaxOwed: "100.50", saleDate: day(10) }),
      row(orgIds[0], 2, tag.toUpperCase(), { taxYearsDelinquent: ["2024"], totalTaxOwed: "300.00", saleDate: day(200) }),
      row(orgIds[0], 3, `  ${tag}  `, { saleDate: day(-5) }), // nothing stated, sale already past, stored padded
      // Another org's list for the same county: never counted for org A.
      row(orgIds[1], 4, tag, { taxYearsDelinquent: ["2020", "2021", "2022"], totalTaxOwed: "99999.00", saleDate: day(1) }),
    ] as any);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    await db.execute(sql`DELETE FROM tax_sale_listings WHERE apn LIKE ${tag + "%"}`);
    for (const id of orgIds) await db.execute(sql`DELETE FROM organizations WHERE id = ${id}`);
    await pool.end();
  });

  it("counts only the asking org's lists, merging county spellings", async () => {
    const { getCountyDistressSignals } = await import("../../server/services/countyDistressSignals");
    expect(await getCountyDistressSignals(orgIds[0], "zz", `${tag} county`, NOW)).toEqual({
      state: "ZZ",
      county: `${tag} county`,
      sources: ["org_tax_sale_lists"],
      parcelsListed: 3,
      multiYearDelinquent: 1,
      amountOwedStated: 2,
      totalOwedCents: 40050,
      medianOwedCents: 20025,
      upcomingSales90d: 1,
      nextSaleDate: day(10),
    });
  });

  it("matches a padded spelling, and a long whitespace run returns promptly", async () => {
    const { getCountyDistressSignals } = await import("../../server/services/countyDistressSignals");
    expect((await getCountyDistressSignals(orgIds[0], "ZZ", `  ${tag}   County  `, NOW)).parcelsListed).toBe(3);
    const t0 = Date.now();
    await getCountyDistressSignals(orgIds[0], "ZZ", `${tag}${"\t".repeat(50_000)}x`, NOW);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it("the other org sees only its own row", async () => {
    const { getCountyDistressSignals } = await import("../../server/services/countyDistressSignals");
    const b = await getCountyDistressSignals(orgIds[1], "ZZ", tag, NOW);
    expect(b).toMatchObject({ parcelsListed: 1, multiYearDelinquent: 1, totalOwedCents: 9999900, upcomingSales90d: 1, nextSaleDate: day(1) });
  });

  it("the next sale date stays inside the 90-day window", async () => {
    const { db } = await import("../../server/db");
    const { taxSaleListings } = await import("@shared/schema");
    const { getCountyDistressSignals } = await import("../../server/services/countyDistressSignals");
    await db.insert(taxSaleListings).values({ organizationId: orgIds[0], apn: `${tag}-far`, county: `${tag}-far`, state: "ZZ", saleType: "lien", saleDate: day(150) } as any);
    expect(await getCountyDistressSignals(orgIds[0], "ZZ", `${tag}-far`, NOW)).toMatchObject({ parcelsListed: 1, upcomingSales90d: 0, nextSaleDate: null });
  });

  it("no list on record: zero counts, and amounts NOT STATED rather than $0", async () => {
    const { getCountyDistressSignals } = await import("../../server/services/countyDistressSignals");
    expect(await getCountyDistressSignals(orgIds[0], "ZZ", `${tag}-nowhere`, NOW)).toMatchObject({
      parcelsListed: 0,
      amountOwedStated: 0,
      totalOwedCents: null,
      medianOwedCents: null,
      upcomingSales90d: 0,
      nextSaleDate: null,
    });
  });
});
