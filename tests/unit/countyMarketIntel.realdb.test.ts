/**
 * The nightly county market job against a REAL database built from this
 * repository: it selects the counties organizations put on record, reads
 * recorded sales only from the kept public-record parcels, and writes measured
 * statistics or NULLs with their provenance (migration 0322).
 *
 * Synthetic scope: state "ZZ" (no real state), counties named with a random
 * tag, and organizations named with the same tag. Everything is removed after.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("countyMarketIntel.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `cmi${Math.floor(Math.random() * 1e9)}`;
const measuredCounty = `Measured ${tag}`;
const thinCounty = `Thin ${tag}`;
const emptyCounty = `Empty ${tag}`;
const pausedCounty = `Paused ${tag}`;
const NOW = new Date("2026-12-07T23:30:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);

describe.runIf(realDbAvailable)("county market intelligence — real database", () => {
  const orgIds: number[] = [];

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, targetCounties, parcelSnapshots, taxSaleListings } = await import("@shared/schema");
    for (const k of ["a", "b"]) {
      const [org] = await db
        .insert(organizations)
        .values({ name: `${tag}-${k}`, slug: `${tag}-${k}`, ownerId: `${tag}-${k}-owner`, subscriptionStatus: "active" } as any)
        .returning();
      orgIds.push(org.id);
    }
    // Two orgs target the measured county (one spelled differently); one org
    // works the thin county only through an imported tax-sale list.
    await db.insert(targetCounties).values([
      { organizationId: orgIds[0], name: `${measuredCounty} County`, state: "zz", status: "active" },
      { organizationId: orgIds[1], name: measuredCounty.toUpperCase(), state: "ZZ", status: "researching" },
      { organizationId: orgIds[0], name: emptyCounty, state: "ZZ", status: "active" },
      { organizationId: orgIds[0], name: pausedCounty, state: "ZZ", status: "paused" },
    ]);
    await db.insert(taxSaleListings).values({
      organizationId: orgIds[1],
      apn: `${tag}-1`,
      county: thinCounty,
      state: "ZZ",
      saleType: "lien",
    } as any);

    const parcel = (county: string, i: number, price: number, acres: number, saleDays: number, orgId: number | null = null, source = "owned_pipeline") => ({
      organizationId: orgId,
      apn: `${tag}-${county.length}-${i}`,
      state: "ZZ",
      county: county.toLowerCase(),
      source,
      acres: String(acres),
      lastSalePrice: String(price),
      lastSaleDate: daysAgo(saleDays),
    });
    await db.insert(parcelSnapshots).values([
      // $/acre 1000, 1100, 1200, 1300, 1400 → median 1200.
      ...[10, 11, 12, 13, 14].map((k, i) => parcel(measuredCounty, i, k * 1000, 10, 30 + i * 20)),
      // A $10 family deed: excluded, never priced.
      parcel(measuredCounty, 9, 10, 10, 5),
      // NOT public record: an org's own row and a lookup-cache row. Neither
      // may feed a shared statistic.
      parcel(measuredCounty, 20, 900_000, 10, 15, orgIds[0]),
      parcel(measuredCounty, 21, 900_000, 10, 16, null, "regrid"),
      // Two sales only.
      parcel(thinCounty, 0, 30_000, 10, 40),
      parcel(thinCounty, 1, 32_000, 10, 50),
    ] as any);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    await db.execute(sql`DELETE FROM parcel_snapshots WHERE state = 'ZZ' AND apn LIKE ${tag + "%"}`);
    await db.execute(sql`DELETE FROM county_markets WHERE state = 'ZZ' AND county LIKE ${"%" + tag}`);
    await db.execute(sql`DELETE FROM tax_sale_listings WHERE apn LIKE ${tag + "%"}`);
    await db.execute(sql`DELETE FROM target_counties WHERE name ILIKE ${"%" + tag + "%"}`);
    for (const id of orgIds) await db.execute(sql`DELETE FROM organizations WHERE id = ${id}`);
    await pool.end();
  });

  it("selects the counties organizations work, merged across spellings, paused ones out", async () => {
    const { selectTargetCounties } = await import("../../server/jobs/countyAssessorIngest");
    const mine = (await selectTargetCounties(100_000)).filter((c) => c.state === "ZZ" && c.county.toLowerCase().endsWith(tag));
    const T = tag[0].toUpperCase() + tag.slice(1);
    expect(mine.map((c) => `${c.county}:${c.orgCount}`).sort()).toEqual([`Empty ${T}:1`, `Measured ${T}:2`, `Thin ${T}:1`]);
  });

  it("writes measured stats, insufficient data and no-source rows — never an estimate", async () => {
    const { runCountyMarketIntel, selectTargetCounties } = await import("../../server/jobs/countyAssessorIngest");
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const r = await runCountyMarketIntel({
      now: () => NOW,
      selectCounties: async () => (await selectTargetCounties(100_000)).filter((c) => c.state === "ZZ" && c.county.toLowerCase().endsWith(tag)),
    });
    expect(r).toMatchObject({ countiesSelected: 3, measured: 1, insufficientData: 1, noSource: 1, failed: 0 });

    const res = (await db.execute(sql`
      SELECT lower(county) AS county, median_price_per_acre, recent_sales_count, sales_last_90_days,
             price_change_percent, sample_size, stats_status, stats_source,
             avg_days_on_market, investor_demand_score
        FROM county_markets WHERE state = 'ZZ' AND lower(county) LIKE ${"%" + tag}
    `)) as unknown as { rows: Array<Record<string, unknown>> };
    const by = Object.fromEntries(res.rows.map((x) => [String(x.county).split(" ")[0], x]));

    expect(by.measured).toMatchObject({
      median_price_per_acre: "1200.00",
      recent_sales_count: 5,
      sample_size: 5,
      stats_status: "measured",
      stats_source: "owned_public_record",
      price_change_percent: null,
      avg_days_on_market: null,
      investor_demand_score: null,
    });
    expect(by.thin).toMatchObject({ median_price_per_acre: null, recent_sales_count: 2, stats_status: "insufficient_data" });
    expect(by.empty).toMatchObject({ median_price_per_acre: null, recent_sales_count: null, stats_status: "no_source", stats_source: null });
  });

  it("a run clears a pre-existing placeholder days-on-market and demand score", async () => {
    const { runCountyMarketIntel, selectTargetCounties } = await import("../../server/jobs/countyAssessorIngest");
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    await db.execute(sql`UPDATE county_markets SET avg_days_on_market = 90, investor_demand_score = 50 WHERE state = 'ZZ' AND lower(county) LIKE ${"%" + tag}`);
    await runCountyMarketIntel({
      now: () => NOW,
      selectCounties: async () => (await selectTargetCounties(100_000)).filter((c) => c.state === "ZZ" && c.county.toLowerCase().endsWith(tag)),
    });
    const res = (await db.execute(sql`
      SELECT avg_days_on_market, investor_demand_score FROM county_markets WHERE state = 'ZZ' AND lower(county) LIKE ${"%" + tag}
    `)) as unknown as { rows: Array<Record<string, unknown>> };
    expect(res.rows.length).toBe(3);
    for (const r of res.rows) expect(r).toEqual({ avg_days_on_market: null, investor_demand_score: null });
  });

  it("a later run with the sales gone overwrites the price with NULL, not the old number", async () => {
    const { runCountyMarketIntel, selectTargetCounties } = await import("../../server/jobs/countyAssessorIngest");
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    await db.execute(sql`DELETE FROM parcel_snapshots WHERE state = 'ZZ' AND apn LIKE ${tag + "%"} AND lower(county) LIKE 'measured%'`);
    await runCountyMarketIntel({
      now: () => NOW,
      selectCounties: async () => (await selectTargetCounties(100_000)).filter((c) => c.state === "ZZ" && c.county.toLowerCase().startsWith("measured") && c.county.toLowerCase().endsWith(tag)),
    });
    const res = (await db.execute(sql`
      SELECT median_price_per_acre, stats_status FROM county_markets WHERE state = 'ZZ' AND lower(county) = ${"measured " + tag}
    `)) as unknown as { rows: Array<Record<string, unknown>> };
    expect(res.rows).toEqual([{ median_price_per_acre: null, stats_status: "no_source" }]);
  });
});
