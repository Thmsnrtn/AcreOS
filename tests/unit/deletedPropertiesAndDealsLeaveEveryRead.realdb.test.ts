/**
 * A property or deal deleted through the product leaves the reads that
 * trusted `deleted_at`.
 *
 * Deletion sets `status = 'deleted'` (storage.deleteProperty, which cascades
 * the property's deals, and storage.bulkDeleteDeals) and never writes
 * `deleted_at`. The reads below excluded deleted rows with `deleted_at IS
 * NULL`, which every row satisfies, so each one treated a deleted row as live:
 *
 *   - the subdivision rollup listed a deleted lot as one of the parent's lots;
 *   - the subdivider dashboard counted it, and counted a parent whose only
 *     lots were deleted as a subdivision in progress;
 *   - global search (ranked and fallback) found deleted properties and deals;
 *   - the offline map pack shipped deleted parcels;
 *   - first-value read a deleted, priced deal as "you have underwritten a deal";
 *   - the wire-fraud check ran against a deleted deal.
 *
 * Every row is deleted through storage, the way the product deletes, never
 * by writing the status directly. Skips without ACREOS_REAL_DATABASE_URL.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: any, _res: any, next: any) => next() }));

useRealDb("deletedBookLeavesReads");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const token = `Qzv${Math.random().toString(36).slice(2, 8)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("deleted properties and deals leave every read that trusted deleted_at (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let storage: typeof import("../../server/storage").storage;
  let org = 0;
  let deletedOnlyOrg = 0;
  let otherOrg = 0;
  let parent = 0;
  let orphanParent = 0;
  const liveLots: number[] = [];
  let deletedLot = 0;
  let liveSearchProperty = 0;
  let deletedSearchProperty = 0;
  let liveDeal = 0;
  let deletedDeal = 0;
  let deletedOnlyDeal = 0;

  const app = (orgId: number, register: (a: express.Express) => void) => {
    const a = express();
    a.use(express.json());
    a.use((req: any, _res, next) => {
      req.organization = { id: orgId, name: "Deleted book", settings: {} };
      req.organizationId = orgId;
      req.user = { id: `deleted-book-${suffix}` };
      next();
    });
    register(a);
    return a;
  };
  const subdivisionApp = async (orgId: number) => {
    const { registerSubdivisionRoutes } = await import("../../server/routes-subdivisions");
    return app(orgId, registerSubdivisionRoutes);
  };

  beforeAll(async () => {
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    const newOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Deleted book ${tag} ${suffix}`, slug: `deleted-book-${tag}-${suffix}`, ownerId: `deleted-book-${tag}-${suffix}` })
          .returning()
      )[0].id as number;
    org = await newOrg("book");
    deletedOnlyOrg = await newOrg("deleted-only");
    otherOrg = await newOrg("other");

    let n = 0;
    const newProperty = async (orgId: number, extra: Record<string, unknown> = {}) =>
      (
        await db
          .insert(schema.properties)
          .values({ organizationId: orgId, apn: `DB-${suffix}-${++n}`, state: "TX", county: "Travis", sizeAcres: "5", status: "owned", ...extra } as any)
          .returning()
      )[0].id as number;
    const newDeal = async (orgId: number, propertyId: number, extra: Record<string, unknown> = {}) =>
      (
        await db
          .insert(schema.deals)
          .values({ organizationId: orgId, propertyId, type: "acquisition", status: "negotiating", ...extra } as any)
          .returning()
      )[0].id as number;

    // A parent with three lots; lot 3 is deleted.
    parent = await newProperty(org, { purchasePrice: "90000", address: "1 Parent Rd" });
    for (const lot of [1, 2, 3]) {
      const id = await newProperty(org, { parentParcelId: parent, childLotNumber: lot, sizeAcres: "1" });
      if (lot === 3) deletedLot = id;
      else liveLots.push(id);
    }
    // A second parent whose only lot is deleted: not a subdivision in progress.
    orphanParent = await newProperty(org, { purchasePrice: "40000", address: "2 Orphan Rd" });
    const orphanLot = await newProperty(org, { parentParcelId: orphanParent, childLotNumber: 1 });
    // A third parent, itself deleted, whose lots are still live: not a subdivision either.
    const deletedParent = await newProperty(org, { purchasePrice: "55000", address: "3 Deleted Parent Rd" });
    await newProperty(org, { parentParcelId: deletedParent, childLotNumber: 1 });
    await newProperty(org, { parentParcelId: deletedParent, childLotNumber: 2 });

    // Search and map: two properties that match the same token, at the same spot.
    liveSearchProperty = await newProperty(org, { address: `${token} Live Lane`, latitude: "30.2500", longitude: "-97.7500" });
    deletedSearchProperty = await newProperty(org, { address: `${token} Gone Lane`, latitude: "30.2501", longitude: "-97.7501" });
    // Deals that match the token by escrow number, priced so first-value would count them.
    liveDeal = await newDeal(org, liveSearchProperty, { escrowNumber: `${token}-LIVE`, offerAmount: "5000" });
    deletedDeal = await newDeal(org, parent, { escrowNumber: `${token}-GONE`, offerAmount: "7000" });

    // An org whose only priced deal is deleted.
    const lonely = await newProperty(deletedOnlyOrg, { address: "3 Lonely Rd" });
    deletedOnlyDeal = await newDeal(deletedOnlyOrg, lonely, { offerAmount: "9000" });

    // Another org with a live lot under its own parent and a matching property.
    const otherParent = await newProperty(otherOrg, { purchasePrice: "10000" });
    await newProperty(otherOrg, { parentParcelId: otherParent, childLotNumber: 1 });
    await newProperty(otherOrg, { address: `${token} Other Lane`, latitude: "30.2502", longitude: "-97.7502" });

    // Delete the way the product deletes.
    await storage.deleteProperty(deletedLot, org);
    await storage.deleteProperty(orphanLot, org);
    await storage.deleteProperty(deletedParent, org);
    await storage.deleteProperty(deletedSearchProperty, org);
    await storage.bulkDeleteDeals(org, [deletedDeal]);
    await storage.bulkDeleteDeals(deletedOnlyOrg, [deletedOnlyDeal]);

    // The premise: deletion set status and left deleted_at empty.
    const { inArray } = await import("drizzle-orm");
    const gone = await db.select().from(schema.properties).where(inArray(schema.properties.id, [deletedLot, orphanLot, deletedSearchProperty]));
    expect(gone.map((p: any) => [p.status, p.deletedAt])).toEqual([["deleted", null], ["deleted", null], ["deleted", null]]);
    const goneDeals = await db.select().from(schema.deals).where(inArray(schema.deals.id, [deletedDeal, deletedOnlyDeal]));
    expect(goneDeals.map((d: any) => [d.status, d.deletedAt])).toEqual([["deleted", null], ["deleted", null]]);
  });

  afterAll(async () => {
    if (!db) return;
    const { inArray } = await import("drizzle-orm");
    const orgs = [org, deletedOnlyOrg, otherOrg].filter(Boolean);
    await db.delete(schema.deals).where(inArray(schema.deals.organizationId, orgs));
    await db.delete(schema.properties).where(inArray(schema.properties.organizationId, orgs));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgs));
  });

  it("the subdivision rollup lists only the parent's live lots", async () => {
    const res = await request(await subdivisionApp(org)).get(`/api/parcels/${parent}/subdivision`);
    expect(res.status).toBe(200);
    expect(res.body.children.map((c: any) => c.id).sort((a: number, b: number) => a - b)).toEqual([...liveLots].sort((a, b) => a - b));
  });

  it("the subdivider dashboard counts live lots under live parents with live lots", async () => {
    // Three parents exist: one live with two live lots, one whose only lot is
    // deleted, one itself deleted with two live lots. Only the first counts.
    const res = await request(await subdivisionApp(org)).get("/api/subdivider/dashboard");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ hasData: true, parentCount: 1, totalChildLots: 2, totalParentBasisCents: 9_000_000 });
  });

  it("an org whose only lots are deleted has no subdivider dashboard", async () => {
    // deletedOnlyOrg has no lots at all; build one whose lots are all deleted.
    const p = (await db.insert(schema.properties).values({ organizationId: deletedOnlyOrg, apn: `DB-${suffix}-solo-parent`, state: "TX", county: "Travis", sizeAcres: "5", purchasePrice: "1000", status: "owned" } as any).returning())[0].id;
    const c = (await db.insert(schema.properties).values({ organizationId: deletedOnlyOrg, apn: `DB-${suffix}-solo-lot`, state: "TX", county: "Travis", sizeAcres: "1", parentParcelId: p, childLotNumber: 1, status: "owned" } as any).returning())[0].id;
    await storage.deleteProperty(c, deletedOnlyOrg);
    const res = await request(await subdivisionApp(deletedOnlyOrg)).get("/api/subdivider/dashboard");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ hasData: false });
  });

  it("global search finds the live property and deal, never the deleted ones", async () => {
    const { fullTextSearch } = await import("../../server/services/fullTextSearch");
    for (const run of [() => fullTextSearch.search(org, token, 30), () => fullTextSearch.fallbackSearch(org, token, 30)]) {
      const results = await run();
      const ids = (type: string) => results.filter((r) => r.type === type).map((r) => r.id);
      expect(ids("property")).toContain(liveSearchProperty);
      expect(ids("property")).not.toContain(deletedSearchProperty);
      expect(ids("deal")).not.toContain(deletedDeal);
    }
    const ranked = await fullTextSearch.search(org, token, 30);
    expect(ranked.filter((r) => r.type === "deal").map((r) => r.id)).toEqual([liveDeal]);
  });

  it("the offline map pack ships live parcels only, and only this org's", async () => {
    const { registerGrowthRoutes } = await import("../../server/routes-growth");
    const res = await request(app(org, registerGrowthRoutes))
      .get("/api/maps/offline-pack")
      .query({ west: -97.76, south: 30.24, east: -97.74, north: 30.26 });
    expect(res.status).toBe(200);
    expect(res.body.parcels.map((p: any) => p.id)).toEqual([liveSearchProperty]);
  });

  it("first value does not read a deleted deal as an underwritten one", async () => {
    const { firstValueStatusForOrg } = await import("../../server/services/growth/firstValue");
    expect((await firstValueStatusForOrg(deletedOnlyOrg, `deleted-book-${suffix}`)).hasUnderwrittenDeal).toBe(false);
    expect((await firstValueStatusForOrg(org, `deleted-book-${suffix}`)).hasUnderwrittenDeal).toBe(true);
  });

  it("the wire-fraud check does not run against a deleted deal", async () => {
    const { fraudCheckForDeal } = await import("../../server/services/trust/fraudCheck");
    expect(await fraudCheckForDeal(org, deletedDeal)).toBeNull();
    expect(await fraudCheckForDeal(org, liveDeal)).not.toBeNull();
  });
});
