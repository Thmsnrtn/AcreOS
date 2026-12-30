/**
 * A lot deleted through the product leaves the subdivision tools.
 *
 * Deleting a parcel sets `status = 'deleted'` (storage.deleteProperty). The
 * Land door's subdivision tools read a parent's lots by `parent_parcel_id`
 * alone, with no deletion predicate, so a deleted lot was still a lot:
 *
 *   - basis allocation gave it a share of the parent's cost basis, so every
 *     live lot carried too little basis — and too much gain at sale;
 *   - the pro forma counted it, and summed its locked asking price into gross
 *     proceeds;
 *   - the pricing grid priced it (preview, and the lock that writes list
 *     prices onto the lots);
 *   - recording a sale on it flipped it to "sold", bringing a deleted parcel
 *     back into the book.
 *
 * Every lot is deleted through storage, the way the product deletes. Skips
 * without ACREOS_REAL_DATABASE_URL.
 */
import { describe, it, expect, beforeAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: any, _res: any, next: any) => next() }));

useRealDb("deletedLotsLeaveSubdivisionTools");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("deleted lots leave the subdivision tools (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let storage: typeof import("../../server/storage").storage;
  let org = 0;
  let otherOrg = 0;
  let parent = 0;
  const liveLots: number[] = [];
  let deletedLot = 0;
  let saleParent = 0;
  let saleLiveLot = 0;
  let saleDeletedLot = 0;

  const app = async (orgId: number) => {
    const { registerLotBasisRoutes } = await import("../../server/routes-lot-basis");
    const { registerLotPricingRoutes } = await import("../../server/routes-lot-pricing");
    const a = express();
    a.use(express.json());
    a.use((req: any, _res, next) => {
      req.organization = { id: orgId, name: "Deleted lots", settings: {} };
      req.organizationId = orgId;
      req.user = { id: `deleted-lots-${suffix}` };
      next();
    });
    registerLotBasisRoutes(a);
    registerLotPricingRoutes(a);
    return a;
  };

  beforeAll(async () => {
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    const newOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Deleted lots ${tag} ${suffix}`, slug: `deleted-lots-${tag}-${suffix}`, ownerId: `deleted-lots-${tag}-${suffix}` })
          .returning()
      )[0].id as number;
    org = await newOrg("book");
    otherOrg = await newOrg("other");

    let n = 0;
    const newProperty = async (orgId: number, extra: Record<string, unknown> = {}) =>
      (
        await db
          .insert(schema.properties)
          .values({ organizationId: orgId, apn: `DL-${suffix}-${++n}`, state: "TX", county: "Travis", sizeAcres: "1", status: "owned", ...extra } as any)
          .returning()
      )[0].id as number;

    // A $90,000 parent with three one-acre lots; lot 3 is deleted.
    parent = await newProperty(org, { purchasePrice: "90000", sizeAcres: "3" });
    for (const lot of [1, 2, 3]) {
      const id = await newProperty(org, { parentParcelId: parent, childLotNumber: lot });
      if (lot === 3) deletedLot = id;
      else liveLots.push(id);
    }
    // Rules locked while all three lots were live: $1,000, $2,000 and $4,000.
    await db.insert(schema.lotPricingRules).values({
      organizationId: org,
      parentParcelId: parent,
      name: `Deleted lots ${suffix}`,
      basePriceSource: "fixed_per_acre",
      fixedPerAcreCents: 100_000,
      rules: [],
      lockedGrid: [
        { childParcelId: liveLots[0], basePriceCents: 100_000, premiumPct: 0, askingPriceCents: 100_000 },
        { childParcelId: liveLots[1], basePriceCents: 100_000, premiumPct: 0, askingPriceCents: 200_000 },
        { childParcelId: deletedLot, basePriceCents: 100_000, premiumPct: 0, askingPriceCents: 400_000 },
      ],
    } as any);

    // A second parent whose basis was allocated before one of its lots was deleted.
    saleParent = await newProperty(org, { purchasePrice: "20000", sizeAcres: "2" });
    saleLiveLot = await newProperty(org, { parentParcelId: saleParent, childLotNumber: 1 });
    saleDeletedLot = await newProperty(org, { parentParcelId: saleParent, childLotNumber: 2 });
    for (const child of [saleLiveLot, saleDeletedLot]) {
      await db.insert(schema.lotBasisAllocations).values({
        organizationId: org,
        parentParcelId: saleParent,
        childParcelId: child,
        method: "acreage",
        denominator: "2",
        numerator: "1",
        sharePct: "0.5",
        allocatedBasisCents: 1_000_000,
      } as any);
    }

    // Another org with a live lot under its own parent: never read.
    const otherParent = await newProperty(otherOrg, { purchasePrice: "10000" });
    await newProperty(otherOrg, { parentParcelId: otherParent, childLotNumber: 1 });

    // Delete the way the product deletes.
    await storage.deleteProperty(deletedLot, org);
    await storage.deleteProperty(saleDeletedLot, org);

    // The premise: deletion set the status and nothing else.
    for (const id of [deletedLot, saleDeletedLot]) {
      const [row] = await db.select().from(schema.properties).where(eq(schema.properties.id, id));
      expect(row.status).toBe("deleted");
    }
  });

  it("basis allocation splits the parent's basis across the live lots only", async () => {
    const res = await request(await app(org)).post(`/api/parcels/${parent}/basis-allocation`).send({ method: "acreage" });
    expect(res.status).toBe(201);
    const allocs = res.body.allocations as Array<{ childParcelId: number; allocatedBasisCents: number }>;
    expect(allocs.map((a) => a.childParcelId).sort((x, y) => x - y)).toEqual([...liveLots].sort((x, y) => x - y));
    // 2026-12-30: the deleted lot's acre is land not in a lot again, and keeps its
    // share. It used to land on the two live lots, $45,000 each.
    expect(allocs.map((a) => Number(a.allocatedBasisCents))).toEqual([3_000_000, 3_000_000]);
    expect(res.body.keptLand).toMatchObject({ acres: 1, costCents: 3_000_000 });
  });

  it("the pro forma counts the live lots and their locked prices only", async () => {
    const res = await request(await app(org)).get(`/api/parcels/${parent}/pro-forma`);
    expect(res.status).toBe(200);
    expect(res.body.proForma.lotCount.count).toBe(2);
    expect(res.body.proForma.grossProceeds.cents).toBe(300_000);
    expect(res.body.proForma.cogs.cents).toBe(6_000_000);
  });

  it("the pricing grid prices the live lots only", async () => {
    const res = await request(await app(org)).post(`/api/parcels/${parent}/pricing-rules/preview`).send({});
    expect(res.status).toBe(200);
    const ids = (res.body.grid as Array<{ childParcelId: number }>).map((r) => r.childParcelId);
    expect(ids.sort((x, y) => x - y)).toEqual([...liveLots].sort((x, y) => x - y));
  });

  it("a sale cannot be recorded on a deleted lot, and the lot stays deleted", async () => {
    const res = await request(await app(org)).post(`/api/lots/${saleDeletedLot}/realize-cogs`).send({ salePriceCents: 1_500_000 });
    expect(res.status).toBe(404);
    const [lot] = await db.select().from(schema.properties).where(eq(schema.properties.id, saleDeletedLot));
    expect(lot.status).toBe("deleted");
    const [alloc] = await db
      .select()
      .from(schema.lotBasisAllocations)
      .where(and(eq(schema.lotBasisAllocations.childParcelId, saleDeletedLot), eq(schema.lotBasisAllocations.organizationId, org)));
    expect(alloc.realizedAt).toBeNull();
  });

  it("a sale on a live lot is still recorded (control)", async () => {
    const res = await request(await app(org)).post(`/api/lots/${saleLiveLot}/realize-cogs`).send({ salePriceCents: 1_500_000 });
    expect(res.status).toBe(200);
    expect(Number(res.body.allocation.realizedCogsCents)).toBe(1_000_000);
    const [lot] = await db.select().from(schema.properties).where(eq(schema.properties.id, saleLiveLot));
    expect(lot.status).toBe("sold");
  });

  it("another org's parent is not this org's to read", async () => {
    const res = await request(await app(otherOrg)).get(`/api/parcels/${parent}/pro-forma`);
    expect(res.status).toBe(404);
  });
});
