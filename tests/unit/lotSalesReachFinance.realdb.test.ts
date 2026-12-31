/**
 * A lot marked sold on its own property is sold everywhere.
 *
 * GET /api/lots/economics-summary (the subdivider's Finance hero) and the
 * Sale / Gain columns of the Subdivision tab read only the realized columns of
 * lot_basis_allocations, and no screen calls the one route that writes them. Ten
 * lots with three sold at $30,000 showed "0 sold" in Finance while the rollup on
 * the same tab said three sold for $90,000. Both now read `lotSale`, and this
 * file holds them to one answer. Skips without ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_r: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_r: unknown, _s: unknown, next: () => void) => next() }));

useRealDb("lotSalesReachFinance.realdb.test.ts");
const tag = `lsf-${Math.random().toString(36).slice(2, 10)}`;

describe.runIf(realDbAvailable)("lot sales reach Finance (real database)", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("@shared/schema");
  let storage: typeof import("../../server/storage").storage;
  const orgs: number[] = [];
  let n = 0;

  const newOrg = async () => {
    const [o] = await db.insert(schema.organizations).values({ name: `${tag} ${++n}`, slug: `${tag}-${n}`, ownerId: `${tag}-${n}` }).returning();
    orgs.push(o.id);
    return o.id;
  };
  const parcel = async (org: number, extra: Partial<typeof schema.properties.$inferInsert> = {}) =>
    (await db.insert(schema.properties).values({ organizationId: org, apn: `${tag}-${++n}`, county: "Llano", state: "TX", sizeAcres: "1", status: "owned", ...extra }).returning())[0].id;
  const lotsOn = async (org: number, parent: number, count: number, extra: Partial<typeof schema.properties.$inferInsert> = {}) => {
    const ids: number[] = [];
    for (let i = 1; i <= count; i++) ids.push(await parcel(org, { parentParcelId: parent, childLotNumber: String(++n), ...extra }));
    return ids;
  };
  // What the property edit dialog saves.
  const markSold = (org: number, lot: number, soldPrice: string | null) =>
    storage.updateProperty(lot, { status: "sold", soldPrice, soldDate: new Date("2026-12-10T00:00:00.000Z") }, org);

  const app = async (org: number) => {
    const { registerLotBasisRoutes } = await import("../../server/routes-lot-basis");
    const { registerSubdivisionRoutes } = await import("../../server/routes-subdivisions");
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => {
      Object.assign(req, { organization: { id: org, name: tag, settings: {} }, organizationId: org, user: { id: `${tag}-user` } });
      next();
    });
    registerLotBasisRoutes(a);
    registerSubdivisionRoutes(a);
    return a;
  };
  const allocate = async (org: number, parent: number, body: object = { method: "acreage" }) =>
    expect((await request(await app(org)).post(`/api/parcels/${parent}/basis-allocation`).send(body)).status).toBe(201);
  const finance = async (org: number) => (await request(await app(org)).get("/api/lots/economics-summary")).body;
  const tab = async (org: number, parent: number) => (await request(await app(org)).get(`/api/parcels/${parent}/subdivision`)).body;
  const saleOf = (body: { children: Array<{ id: number; sale: unknown }> }, lot: number) => body.children.find((c) => c.id === lot)?.sale;

  beforeAll(async () => {
    schema = await import("@shared/schema");
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
  });
  afterAll(async () => { if (orgs.length) await deleteOrgRows(db, orgs); });

  it("ten lots, three marked sold at $30,000: Finance, the table and the rollup agree", async () => {
    const org = await newOrg();
    const parent = await parcel(org, { purchasePrice: "100000", sizeAcres: "10" });
    const lots = await lotsOn(org, parent, 10);
    await allocate(org, parent);
    for (const lot of lots.slice(0, 3)) await markSold(org, lot, "30000");

    expect(await finance(org)).toEqual({
      plansCount: 0, lotsAllocated: 10, basisAllocatedCents: 10_000_000, keptLandCostCents: 0,
      lotsSold: 3, lotsSoldWithoutPrice: 0, lotsSoldWithoutCost: 0,
      realizedSaleProceedsCents: 9_000_000, lotsWithGain: 3, realizedGainCents: 6_000_000,
      sampleExcluded: { properties: 0 },
    });
    const body = await tab(org, parent);
    expect(body.metrics).toMatchObject({ soldChildCount: 3, soldProceedsCents: 9_000_000 });
    expect(saleOf(body, lots[0])).toEqual({ priceCents: 3_000_000, costCents: 1_000_000, gainCents: 2_000_000 });
    expect(saleOf(body, lots[9])).toBeNull();
  });

  it("no price is not $0, no allocated cost is not full profit, and a $0 price is a price", async () => {
    const org = await newOrg();
    const parent = await parcel(org, { purchasePrice: "40000", sizeAcres: "4" });
    const [priced, unpriced, free] = await lotsOn(org, parent, 3);
    const [blank] = await lotsOn(org, parent, 1, { sizeAcres: "0" });
    await allocate(org, parent);
    const [late] = await lotsOn(org, parent, 1);
    await markSold(org, priced, "30000");
    await markSold(org, unpriced, null);
    await markSold(org, free, "0");
    await markSold(org, blank, "5000"); // its acreage was blank: a zero share of the cost
    await markSold(org, late, "7000"); // added after the cost was split: it has its share all the same (2026-12-30)

    expect(await finance(org)).toMatchObject({
      lotsAllocated: 4, lotsSold: 5, lotsSoldWithoutPrice: 1, lotsSoldWithoutCost: 1,
      realizedSaleProceedsCents: 4_200_000, lotsWithGain: 3, realizedGainCents: 3_000_000 + 700_000 - 3 * 1_000_000,
    });
    const body = await tab(org, parent);
    expect(body.metrics).toMatchObject({ soldChildCount: 5, soldWithoutPriceCount: 1, soldProceedsCents: 4_200_000 });
    expect(saleOf(body, unpriced)).toMatchObject({ priceCents: null, gainCents: null });
    expect(saleOf(body, blank)).toEqual({ priceCents: 500_000, costCents: null, gainCents: null });
    expect(saleOf(body, late)).toEqual({ priceCents: 700_000, costCents: 1_000_000, gainCents: -300_000 });
  });

  it("a sale recorded through the route still counts, a later correction wins, and an undone sale stops counting", async () => {
    const org = await newOrg();
    const parent = await parcel(org, { purchasePrice: "20000", sizeAcres: "2" });
    const [a, b] = await lotsOn(org, parent, 2);
    await allocate(org, parent);
    const api = await app(org);
    expect((await request(api).post(`/api/lots/${a}/realize-cogs`).send({ salePriceCents: 1_500_000 })).status).toBe(200);
    expect(await finance(org)).toMatchObject({ lotsSold: 1, realizedSaleProceedsCents: 1_500_000, realizedGainCents: 500_000 });

    // The figures it stored stand where the property has none.
    await db.update(schema.lotBasisAllocations).set({ realizedCogsCents: 900_000 })
      .where(and(eq(schema.lotBasisAllocations.organizationId, org), eq(schema.lotBasisAllocations.childParcelId, a)));
    await storage.updateProperty(a, { soldPrice: null }, org);
    expect(await finance(org)).toMatchObject({ lotsSoldWithoutPrice: 0, realizedSaleProceedsCents: 1_500_000, realizedGainCents: 600_000 });
    const body = await tab(org, parent);
    expect(body.metrics).toMatchObject({ soldWithoutPriceCount: 0, soldProceedsCents: 1_500_000 });
    expect(body.children.find((c: { id: number }) => c.id === a).soldPrice).toBe("15000");

    await storage.updateProperty(a, { soldPrice: "16000" }, org);
    expect(await finance(org)).toMatchObject({ realizedSaleProceedsCents: 1_600_000, realizedGainCents: 700_000 });
    await storage.updateProperty(a, { status: "listed" }, org);
    expect(await finance(org)).toMatchObject({ lotsSold: 0, realizedSaleProceedsCents: 0, realizedGainCents: null });
    expect((await tab(org, parent)).metrics.soldChildCount).toBe(0);
    expect(b).toBeGreaterThan(0);
  });

  it("deleted lots, a deleted parcel's lots, the sample book and other organizations stay out", async () => {
    const org = await newOrg();
    const other = await newOrg();
    const parent = await parcel(org, { purchasePrice: "20000", sizeAcres: "2" });
    const [kept, dropped] = await lotsOn(org, parent, 2);
    const gone = await parcel(org, { purchasePrice: "20000" });
    const [orphan] = await lotsOn(org, gone, 1);
    const sample = await parcel(org, { apn: `SAMPLE-${tag}`, purchasePrice: "20000" });
    const [demo] = await lotsOn(org, sample, 1);
    const theirs = await parcel(other, { purchasePrice: "20000" });
    const [their] = await lotsOn(other, theirs, 1);
    for (const [o, p] of [[org, parent], [org, gone], [org, sample], [other, theirs]]) {
      await allocate(o, p);
      await db.insert(schema.subdivisionPlans).values({ organizationId: o, parentParcelId: p, name: tag });
    }
    for (const lot of [kept, dropped, orphan, demo]) await markSold(org, lot, "30000");
    await markSold(other, their, "30000");
    await storage.deleteProperty(dropped, org);
    await storage.deleteProperty(gone, org);

    expect(await finance(org)).toEqual({
      // 2026-12-30: the deleted lot's acre is land not in a lot again.
      plansCount: 1, lotsAllocated: 1, basisAllocatedCents: 1_000_000, keptLandCostCents: 1_000_000,
      lotsSold: 1, lotsSoldWithoutPrice: 0, lotsSoldWithoutCost: 0,
      realizedSaleProceedsCents: 3_000_000, lotsWithGain: 1, realizedGainCents: 2_000_000,
      sampleExcluded: { properties: 1 },
    });
  });

  it("an organization with nothing gets zeros and no gain", async () => {
    expect(await finance(await newOrg())).toMatchObject({ plansCount: 0, lotsAllocated: 0, lotsSold: 0, realizedSaleProceedsCents: 0, realizedGainCents: null });
  });
});
