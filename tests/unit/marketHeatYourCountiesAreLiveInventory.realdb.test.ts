/**
 * The Map door's "Your counties" (GET /api/market-heat/my-counties) lists the
 * counties of the org's LIVE inventory, most-held first, and says how many
 * there are.
 *
 * It took an unordered DISTINCT of every property row's county and cut it at
 * 50. So a deleted parcel's county still showed as "yours" (deleteProperty
 * only sets status "deleted"), an org whose parcels were all deleted got
 * county cards instead of the "No counties in your inventory yet" empty
 * state, and a book spread over more than 50 counties saw an arbitrary 50
 * with nothing saying the rest existed.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: any, _res: any, next: any) => next() }));

useRealDb("marketHeatMyCounties");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const countyName = (n: number) => `MH${suffix} C${String(n).padStart(2, "0")}`;

type MyCounties = { counties: { state: string; county: string; hasData: boolean }[]; totalCounties: number };

describeReal("market heat: your counties are your live inventory (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let storage: typeof import("../../server/storage").storage;
  let bookOrg = 0;
  let deletedOnlyOrg = 0;
  let otherOrg = 0;
  let smallOrg = 0;
  const GHOST = `MH${suffix} Ghost`;

  const myCounties = async (org: number): Promise<MyCounties> => {
    const { registerMarketHeatRoutes } = await import("../../server/routes-market-heat");
    const app = express();
    app.use((req: any, _res, next) => {
      req.organization = { id: org, name: "Market heat", settings: {} };
      req.organizationId = org;
      req.user = { id: "market-heat-user" };
      next();
    });
    registerMarketHeatRoutes(app);
    const res = await request(app).get("/api/market-heat/my-counties");
    expect(res.status).toBe(200);
    return res.body as MyCounties;
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    const newOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Market heat ${tag} ${suffix}`, slug: `market-heat-${tag}-${suffix}`, ownerId: `market-heat-${tag}-${suffix}` })
          .returning()
      )[0].id;
    bookOrg = await newOrg("book");
    deletedOnlyOrg = await newOrg("deleted-only");
    otherOrg = await newOrg("other");
    smallOrg = await newOrg("small");

    let apn = 0;
    const parcel = (org: number, county: string) => ({
      organizationId: org,
      apn: `MH-${suffix}-${++apn}`,
      state: "TX",
      county,
      sizeAcres: "1",
      status: "owned",
    });

    // 52 live counties. The alphabetically LAST two hold the most parcels —
    // C52 holds 4, C51 holds 3, C01–C50 hold one each — so the 50 listed are
    // C52, C51, then C01..C48 alphabetically, and C49 + C50 are left off. An
    // alphabetical (or DISTINCT-sorted) cut would list C01..C50 instead.
    const rows: any[] = [];
    for (let n = 1; n <= 52; n++) {
      const parcels = n === 52 ? 4 : n === 51 ? 3 : 1;
      for (let i = 0; i < parcels; i++) rows.push(parcel(bookOrg, countyName(n)));
    }
    await db.insert(schema.properties).values(rows);

    // Five parcels in a county the book org no longer holds — deleted through
    // the product's own path. Five would make it the top county if counted.
    const ghosts = await db
      .insert(schema.properties)
      .values(Array.from({ length: 5 }, () => parcel(bookOrg, GHOST)))
      .returning();
    for (const g of ghosts) await storage.deleteProperty(g.id, bookOrg);

    const onlyGhost = await db.insert(schema.properties).values(parcel(deletedOnlyOrg, GHOST)).returning();
    await storage.deleteProperty(onlyGhost[0].id, deletedOnlyOrg);

    await db.insert(schema.properties).values(parcel(otherOrg, `MH${suffix} Other`));

    // A small book, well under the cap: one live county, one held only by
    // deleted parcels. Nothing can push the deleted one off the list but its
    // status.
    await db.insert(schema.properties).values(parcel(smallOrg, `MH${suffix} Small`));
    const smallGhosts = await db
      .insert(schema.properties)
      .values([parcel(smallOrg, GHOST), parcel(smallOrg, GHOST)])
      .returning();
    for (const g of smallGhosts) await storage.deleteProperty(g.id, smallOrg);
  });

  afterAll(async () => {
    if (!db) return;
    const orgs = [bookOrg, deletedOnlyOrg, otherOrg, smallOrg].filter(Boolean);
    await db.delete(schema.properties).where(drizzle.inArray(schema.properties.organizationId, orgs));
    await db.delete(schema.organizations).where(drizzle.inArray(schema.organizations.id, orgs));
  });

  it("a deleted parcel's county is not listed", async () => {
    const small = await myCounties(smallOrg);
    expect(small.counties.map((c) => c.county)).toEqual([`MH${suffix} Small`]);
    expect(small.totalCounties).toBe(1);
    const r = await myCounties(bookOrg);
    expect(r.counties.map((c) => c.county)).not.toContain(GHOST);
  });

  it("an org whose parcels are all deleted has no counties", async () => {
    const r = await myCounties(deletedOnlyOrg);
    expect(r.counties).toEqual([]);
    expect(r.totalCounties).toBe(0);
  });

  it("says how many counties there are when it lists fewer", async () => {
    const r = await myCounties(bookOrg);
    expect(r.counties).toHaveLength(50);
    expect(r.totalCounties).toBe(52);
  });

  it("lists the counties holding the most parcels first, ties alphabetical", async () => {
    const r = await myCounties(bookOrg);
    const expected = [countyName(52), countyName(51), ...Array.from({ length: 48 }, (_, i) => countyName(i + 1))];
    expect(r.counties.map((c) => c.county)).toEqual(expected);
  });

  it("reads one org", async () => {
    const r = await myCounties(otherOrg);
    expect(r.counties.map((c) => c.county)).toEqual([`MH${suffix} Other`]);
    expect(r.totalCounties).toBe(1);
  });
});
