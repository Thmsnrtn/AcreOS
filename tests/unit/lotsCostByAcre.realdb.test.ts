/**
 * A parcel's cost follows acres, through the real routes (founder decision 2026-12-30).
 *
 * 100 acres bought for $200,000 with ten 6-acre lots showed $20,000 a lot and
 * nothing on the 40 acres kept. Every screen that shows a lot's cost is asked
 * here, and every way a lot is marked sold. Skips without ACREOS_REAL_DATABASE_URL.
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

useRealDb("lotsCostByAcre.realdb.test.ts");
const tag = `lca-${Math.random().toString(36).slice(2, 10)}`;
type Property = typeof import("@shared/schema").properties.$inferInsert;

describe.runIf(realDbAvailable)("a parcel's cost, by acres (real database)", () => {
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
  const parcel = async (org: number, extra: Partial<Property> & Pick<Property, "sizeAcres">) =>
    (await db.insert(schema.properties).values({ organizationId: org, apn: `${tag}-${++n}`, county: "Llano", state: "TX", status: "owned", ...extra }).returning())[0].id;
  const app = async (org: number) => {
    const { registerLotBasisRoutes } = await import("../../server/routes-lot-basis");
    const { registerSubdivisionRoutes } = await import("../../server/routes-subdivisions");
    const { default: bulk } = await import("../../server/routes-bulk");
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => {
      Object.assign(req, { organization: { id: org, name: tag, settings: {} }, organizationId: org, user: { id: `${tag}-user` } });
      next();
    });
    registerLotBasisRoutes(a);
    registerSubdivisionRoutes(a);
    a.use("/api/bulk", bulk);
    return request(a);
  };
  /** 100 acres at $200,000 with ten 6-acre lots, split by acreage unless told otherwise. */
  const project = async (over: { parent?: Partial<Property>; lot?: Partial<Property>; count?: number; split?: object | null } = {}) => {
    const org = await newOrg();
    const parent = await parcel(org, { purchasePrice: "200000", sizeAcres: "100", ...over.parent });
    const lots: number[] = [];
    for (let i = 1; i <= (over.count ?? 10); i++) lots.push(await parcel(org, { parentParcelId: parent, childLotNumber: String(i), sizeAcres: "6", ...over.lot }));
    const api = await app(org);
    if (over.split !== null) expect((await api.post(`/api/parcels/${parent}/basis-allocation`).send(over.split ?? { method: "acreage" })).status).toBe(201);
    const tab = async () => (await api.get(`/api/parcels/${parent}/subdivision`)).body;
    const table = async () => (await api.get(`/api/parcels/${parent}/basis-allocation`)).body;
    const costs = async (): Promise<Array<number | null>> => {
      const { children } = await tab();
      return lots.map((id) => children.find((c: { id: number }) => c.id === id)?.allocatedBasisCents ?? null);
    };
    return { org, parent, lots, api, tab, table, costs };
  };

  /** Rows as saved before 2026-12-30: the parcel's whole cost on the lots platted so far. */
  const asSavedBefore = (org: number, lots: number) =>
    db.update(schema.lotBasisAllocations).set({ allocatedBasisCents: 20_000_000 / lots, sharePct: String(1 / lots) }).where(eq(schema.lotBasisAllocations.organizationId, org));

  beforeAll(async () => {
    schema = await import("@shared/schema");
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
  });
  // One at a time: closing a deal writes audit_log, which is hash-chained and stays, so that organization stays as an empty shell.
  afterAll(async () => { for (const id of orgs) await deleteOrgRows(db, [id]).catch(() => undefined); }, 120_000);

  it("$12,000 a lot and $80,000 on the 40 acres kept, on every screen that shows it", async () => {
    const p = await project();
    expect(await p.costs()).toEqual(Array(10).fill(1_200_000));
    const tab = await p.tab();
    expect(tab.metrics).toMatchObject({
      parentBasisCents: 20_000_000, lotsCostCents: 12_000_000,
      keptLand: { acres: 40, costCents: 8_000_000, how: "40 of 100 acres" },
      blendedCostPerRemainingAcreCents: 200_000, // $2,000 an acre, what the land cost
    });
    expect(tab.children[0]).toMatchObject({ costHow: "6 of 100 acres", allocationMethod: "acreage" });
    expect(tab.costNotes).toEqual([]);

    const table = await p.table();
    expect(table.allocations).toHaveLength(10);
    expect(table.allocations[0]).toMatchObject({ allocatedBasisCents: 1_200_000, how: "6 of 100 acres" });
    expect(Number(table.allocations[0].sharePct)).toBeCloseTo(0.06, 6);
    expect(table.keptLand).toMatchObject({ acres: 40, costCents: 8_000_000 });

    expect(table.allocations[0].sold).toBe(false);

    expect((await p.api.get("/api/lots/economics-summary")).body).toMatchObject({ lotsAllocated: 10, basisAllocatedCents: 12_000_000, keptLandCostCents: 8_000_000 });
    expect((await p.api.get(`/api/parcels/${p.parent}/pro-forma`)).body.proForma.cogs.cents).toBe(12_000_000);
  });

  it("fully in lots: every cent is on a lot, and the odd one on the same lot everywhere", async () => {
    // Listed by lot number the order is 1, 10, 2…, not the order they were added.
    const p = await project({ parent: { purchasePrice: "100.03", sizeAcres: "60" } });
    const costs = await p.costs();
    expect(costs).toEqual([...Array(7).fill(1_000), ...Array(3).fill(1_001)]);
    const { allocations, keptLand } = await p.table();
    expect(p.lots.map((id) => allocations.find((a: { childParcelId: number }) => a.childParcelId === id).allocatedBasisCents)).toEqual(costs);
    expect(keptLand).toMatchObject({ acres: 0, costCents: 0 });
  });

  it("breakeven counts the lots' cost, not the kept land's", async () => {
    const p = await project({ lot: { listPrice: "15000" } });
    // 10 × $15,000 asked against $120,000 of cost: $30,000 past breakeven, not $50,000 short.
    expect((await p.tab()).metrics.breakevenAtCurrentAskingCents).toBe(-3_000_000);
  });

  it("rows saved before today, with the whole cost on the lots, read right without a new split", async () => {
    const p = await project();
    await asSavedBefore(p.org, 10);
    expect(await p.costs()).toEqual(Array(10).fill(1_200_000));
  });

  it("adding, removing and deleting a lot changes the split with nothing to press", async () => {
    const p = await project({ count: 2 });
    const added = await p.api.post(`/api/parcels/${p.parent}/lots`).send({ lots: [{ childLotNumber: "3", sizeAcres: 8 }] });
    expect(added.status).toBeLessThan(300);
    let m = (await p.tab()).metrics;
    expect(m).toMatchObject({ lotsCostCents: 4_000_000, keptLand: { acres: 80, costCents: 16_000_000 } });
    await storage.deleteProperty(p.lots[0], p.org);
    m = (await p.tab()).metrics;
    expect(m).toMatchObject({ childCount: 2, lotsCostCents: 2_800_000, keptLand: { acres: 86, costCents: 17_200_000 } });
    const table = await p.table();
    expect(table.allocations.map((a: { childParcelId: number }) => a.childParcelId)).not.toContain(p.lots[0]);
    expect(table).toMatchObject({ allocations: [{ allocatedBasisCents: 1_200_000 }, { allocatedBasisCents: 1_600_000 }], keptLand: { acres: 86 } });
  });

  it("a cost typed on a lot wins and the rest re-adds", async () => {
    const p = await project();
    await storage.updateProperty(p.lots[0], { purchasePrice: "29000" }, p.org);
    // $171,000 over the other 94 acres.
    const costs = await p.costs();
    expect(costs).toEqual([2_900_000, ...Array(9).fill(1_091_489)]);
    const { keptLand } = (await p.tab()).metrics;
    expect(costs.reduce<number>((s, c) => s + (c ?? 0), 0) + keptLand.costCents).toBe(20_000_000);
  });

  // size_acres is NOT NULL, so blank acres are stored as 0.
  it("missing acres are named: on the parcel the split is refused, on a lot only what depends on it is unknown", async () => {
    const none = await project({ parent: { sizeAcres: "0" }, split: null });
    const refused = await none.api.post(`/api/parcels/${none.parent}/basis-allocation`).send({ method: "acreage" });
    expect(refused.status).toBe(400);
    expect(refused.body.message).toContain("Add the parcel's total acres");
    expect(await db.select().from(schema.lotBasisAllocations).where(eq(schema.lotBasisAllocations.organizationId, none.org))).toEqual([]);

    const p = await project({ count: 3 });
    await db.update(schema.properties).set({ sizeAcres: "0" }).where(and(eq(schema.properties.id, p.lots[1]), eq(schema.properties.organizationId, p.org)));
    expect(await p.costs()).toEqual([1_200_000, null, 1_200_000]);
    const tab = await p.tab();
    expect(tab.metrics).toMatchObject({ lotsCostCents: null, keptLand: null, blendedCostPerRemainingAcreCents: null, breakevenAtCurrentAskingCents: null });
    expect(tab.costNotes[0]).toContain("Add the acres of Lot 2.");
    expect((await p.api.get(`/api/parcels/${p.parent}/pro-forma`)).body.proForma.cogs).toEqual({ cents: null, refusedReason: tab.costNotes[0] });
  });

  it("another way of splitting divides the lots' part; the kept land's stays by acres", async () => {
    const p = await project({ count: 2, split: null });
    const [a, b] = p.lots;
    expect((await p.api.post(`/api/parcels/${p.parent}/basis-allocation`).send({ method: "frontage", frontages: { [a]: 100, [b]: 300 } })).status).toBe(201);
    expect(await p.costs()).toEqual([600_000, 1_800_000]);
    expect((await p.table()).keptLand.costCents).toBe(17_600_000);
    // Typed shares are of the lots' part and must total the whole.
    expect((await p.api.post(`/api/parcels/${p.parent}/basis-allocation`).send({ method: "override", overrides: { [a]: 0.5, [b]: 0.4 } })).status).toBe(400);
    expect(await p.costs()).toEqual([600_000, 1_800_000]);
  });

  describe("a sold lot keeps the cost it sold with", () => {
    type P = Awaited<ReturnType<typeof project>>;
    const WAYS: Record<string, (p: P, lot: number) => Promise<unknown>> = {
      "the property's own page": (p, lot) => storage.updateProperty(lot, { status: "sold", soldPrice: "30000" }, p.org),
      "the bulk save": (p, lot) => storage.bulkUpdateProperties(p.org, [lot], { status: "sold" }),
      "the bulk route": (p, lot) => p.api.post("/api/bulk/properties/update").send({ ids: [lot], updates: { status: "sold" } }),
      "the lot's own route": (p, lot) => p.api.patch(`/api/lots/${lot}`).send({ status: "sold", soldPrice: 30000 }),
      "the recorded sale": (p, lot) => p.api.post(`/api/lots/${lot}/realize-cogs`).send({ salePriceCents: 3_000_000 }),
      "a sale deal that closes": async (p, lot) => {
        const [deal] = await db.insert(schema.deals).values({ organizationId: p.org, propertyId: lot, type: "disposition", status: "in_escrow", acceptedAmount: "30000" }).returning();
        return storage.updateDeal(deal.id, { status: "closed" });
      },
    };
    it.each(Object.entries(WAYS))("sold through %s, then the parcel's price is corrected", async (_name, sell) => {
      const p = await project({ count: 2 });
      // The sale records what the screen shows, not the $100,000 an old row holds.
      await asSavedBefore(p.org, 2);
      await sell(p, p.lots[0]);
      expect((await p.tab()).children.find((c: { id: number }) => c.id === p.lots[0]).status).toBe("sold");
      expect(await p.costs()).toEqual([1_200_000, 1_200_000]);
      await storage.updateProperty(p.parent, { purchasePrice: "294000" }, p.org);
      // $282,000 is left over 94 acres: $3,000 an acre.
      expect(await p.costs()).toEqual([1_200_000, 1_800_000]);
      expect((await p.tab()).metrics.keptLand.costCents).toBe(26_400_000);
      // Splitting again doesn't touch it, and a sale taken back is split like the rest.
      expect((await p.api.post(`/api/parcels/${p.parent}/basis-allocation`).send({ method: "acreage" })).status).toBe(201);
      expect((await p.costs())[0]).toBe(1_200_000);
      expect((await p.table()).allocations.map((a: { sold: boolean }) => a.sold)).toEqual([true, false]);
      // Saving a sold lot as sold once more is not a second sale.
      await storage.updateProperty(p.lots[0], { status: "sold" }, p.org);
      expect((await p.costs())[0]).toBe(1_200_000);
      await storage.updateProperty(p.lots[0], { status: "listed" }, p.org);
      expect(await p.costs()).toEqual([1_764_000, 1_764_000]);
    });

    it("a lot added since the split can have its sale recorded", async () => {
      const p = await project({ count: 1 });
      const late = await parcel(p.org, { parentParcelId: p.parent, childLotNumber: "2", sizeAcres: "8" });
      const sale = await p.api.post(`/api/lots/${late}/realize-cogs`).send({ salePriceCents: 3_000_000 });
      expect(sale.status).toBe(200);
      expect(sale.body.allocation).toMatchObject({ childParcelId: late, realizedCogsCents: 1_600_000, allocatedBasisCents: 1_600_000 });
    });

    it("a parcel whose cost was never split stores nothing, and another organization's lot is not touched", async () => {
      const p = await project({ count: 1, split: null });
      await storage.updateProperty(p.lots[0], { status: "sold" }, p.org);
      const theirs = await project({ count: 1 });
      await storage.bulkUpdateProperties(p.org, theirs.lots, { status: "sold" });
      expect(await db.select().from(schema.lotBasisAllocations).where(eq(schema.lotBasisAllocations.organizationId, p.org))).toEqual([]);
      const { lotsBeingSold } = await import("../../server/services/subdivision/lotCosts");
      await (await lotsBeingSold(p.org, theirs.lots, "sold"))();
      expect(await theirs.costs()).toEqual([1_200_000]);
    });
  });
});
