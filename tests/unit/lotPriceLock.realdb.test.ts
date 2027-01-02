/**
 * Locking a lot-pricing grid changes only prices it may change, through the
 * real routes and a real database.
 *
 * Before 2026-12-31 "Lock grid" wrote a new list price on every lot: a sold
 * lot, one under contract, and $0 on a lot with no acres, with no word of the
 * prices it replaced. The premiums it advertised read facts no screen recorded.
 *
 * Runs where ACREOS_REAL_DATABASE_URL is set (the CI Test job); skips elsewhere.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

vi.hoisted(() => {
  process.env.ENCRYPTION_KEY ??= "0".repeat(64);
  process.env.FIELD_ENCRYPTION_KEY ??= "0".repeat(64);
});
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_r: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_r: unknown, _s: unknown, next: () => void) => next() }));

useRealDb("lotPriceLock.realdb.test.ts");
const tag = `lpl-${Math.random().toString(36).slice(2, 10)}`;
type Lot = typeof import("@shared/schema").properties.$inferInsert;
interface Row { childParcelId: number; name: string; currentPriceCents: number | null; askingPriceCents: number; leftAlone: string | null }

describe.runIf(realDbAvailable)("locking lot prices (real database)", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("@shared/schema");
  let storage: typeof import("../../server/storage").storage;
  const orgs: number[] = [];
  let n = 0;

  beforeAll(async () => {
    schema = await import("@shared/schema");
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
  });
  afterAll(async () => { for (const id of orgs) await deleteOrgRows(db, [id]).catch(() => undefined); }, 120_000);

  /** 100 acres bought for $200,000 ($2,000 an acre), its lots, and the routes for its organization. */
  const project = async (lots: Array<Partial<Lot>>, parent: Partial<Lot> = {}) => {
    const [o] = await db.insert(schema.organizations).values({ name: `${tag} ${++n}`, slug: `${tag}-${n}`, ownerId: `${tag}-${n}` }).returning();
    orgs.push(o.id);
    const add = async (extra: Partial<Lot> & Pick<Lot, "sizeAcres">) =>
      (await db.insert(schema.properties).values({ organizationId: o.id, apn: `${tag}-${++n}`, county: "Llano", state: "TX", status: "owned", ...extra }).returning())[0].id;
    const parentId = await add({ purchasePrice: "200000", sizeAcres: "100", ...parent });
    const ids: number[] = [];
    for (const [i, lot] of lots.entries()) ids.push(await add({ parentParcelId: parentId, childLotNumber: String(i + 1), sizeAcres: "10", ...lot }));

    const { registerLotPricingRoutes } = await import("../../server/routes-lot-pricing");
    const { registerLotBasisRoutes } = await import("../../server/routes-lot-basis");
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => {
      Object.assign(req, { organization: { id: o.id, name: tag, settings: {} }, organizationId: o.id, user: { id: `${tag}-user` } });
      next();
    });
    registerLotPricingRoutes(a);
    registerLotBasisRoutes(a);
    const api = request(a);
    const rules = `/api/parcels/${parentId}/pricing-rules`;
    const setRules = async (list: unknown[] = []) =>
      expect((await api.put(rules).send({ name: "Mine", basePriceSource: "avm_per_acre", rules: list })).status).toBeLessThan(300);
    const preview = async (): Promise<Row[]> => (await api.post(`${rules}/preview`).send({})).body.grid;
    const confirmedFrom = (grid: Row[]) => grid.filter((l) => l.leftAlone === null && l.currentPriceCents !== l.askingPriceCents)
      .map((l) => ({ lotId: l.childParcelId, fromCents: l.currentPriceCents, toCents: l.askingPriceCents }));
    const lock = (body: object = {}) => api.post(`${rules}/lock`).send({ reviewDueAt: null, ...body });
    const prices = async () => {
      const rows = await db.select().from(schema.properties).where(eq(schema.properties.organizationId, o.id));
      return ids.map((id) => { const p = rows.find((r) => r.id === id)?.listPrice ?? null; return p === null ? null : Number(p); });
    };
    const lockedAt = async () =>
      (await db.select({ at: schema.lotPricingRules.lockedAt }).from(schema.lotPricingRules).where(eq(schema.lotPricingRules.organizationId, o.id)))[0]?.at ?? null;
    return { org: o.id, parentId, ids, api, rules, setRules, preview, confirmedFrom, lock, prices, lockedAt };
  };
  const setLot = (id: number, set: Partial<Lot>) => db.update(schema.properties).set(set).where(eq(schema.properties.id, id));
  const factsOf = async (id: number) => (await db.select({ dd: schema.properties.dueDiligenceData }).from(schema.properties).where(eq(schema.properties.id, id)))[0].dd as Record<string, unknown> | null;

  it("prices only the lots that are for sale, and names the rest", async () => {
    const p = await project([
      { listPrice: "15000", status: "listed" },
      {},
      { status: "sold", listPrice: "31000", soldPrice: "30000" },
      { status: "under_contract", listPrice: "32000" },
      { sizeAcres: "0", listPrice: "9000" },
      { status: "prospect", listPrice: "8000" },
    ]);
    await p.setRules();
    const grid = await p.preview();
    const res = await p.lock({ confirmed: p.confirmedFrom(grid) });
    expect(res.status).toBe(200);
    expect(await p.prices()).toEqual([20000, 20000, 31000, 32000, 9000, 8000]);
    expect(res.body.changed.map((l: Row) => [l.name, l.currentPriceCents, l.askingPriceCents])).toEqual([["Lot 1", 1_500_000, 2_000_000], ["Lot 2", null, 2_000_000]]);
    const reasons = [["Lot 3", "Sold"], ["Lot 4", "Under contract"], ["Lot 5", "No acres recorded"], ["Lot 6", "Not marked owned or listed"]];
    expect(res.body.leftAlone.map((l: Row) => [l.name, l.leftAlone])).toEqual(reasons);
    // The preview said the same before anything was written.
    expect(grid.filter((l) => l.leftAlone).map((l) => [l.name, l.leftAlone])).toEqual(reasons);
    expect(res.body.lockedGrid).toHaveLength(2);
    // Locking again changes nothing and says so.
    expect((await p.lock()).body.changed).toEqual([]);
  });

  it("a lot whose sale is agreed on the deal is under contract, whatever the lot says", async () => {
    const p = await project([{ listPrice: "15000", status: "listed" }, {}]);
    await db.insert(schema.deals).values({ organizationId: p.org, propertyId: p.ids[0], type: "disposition", status: "in_escrow" });
    await p.setRules();
    expect((await p.preview())[0].leftAlone).toBe("Under contract");
    expect((await p.lock()).status).toBe(200);
    expect(await p.prices()).toEqual([15000, 20000]);
  });

  it("refuses to replace a price that was not confirmed, or that moved since, and writes nothing", async () => {
    const p = await project([{ listPrice: "15000" }, {}]);
    await p.setRules();
    const unasked = await p.lock();
    expect(unasked.status).toBe(409);
    expect(unasked.body.details.grid.map((l: Row) => l.currentPriceCents)).toEqual([1_500_000, null]);
    const agreed = p.confirmedFrom(await p.preview());
    await setLot(p.ids[0], { listPrice: "17500" });
    expect((await p.lock({ confirmed: agreed })).status).toBe(409);
    // The price that would be written moved: the rules changed after the list was shown.
    await setLot(p.ids[0], { listPrice: "15000" });
    await p.setRules([{ attribute: "acres", operator: ">", threshold: 1, premiumPct: 0.5 }]);
    expect((await p.lock({ confirmed: agreed })).status).toBe(409);
    expect(await p.prices()).toEqual([15000, null]);
    expect(await p.lockedAt()).toBeNull();
  });

  it("a lot sold between preview and lock keeps its price and is named", async () => {
    const p = await project([{ listPrice: "15000" }, { listPrice: "16000" }]);
    await p.setRules();
    const agreed = p.confirmedFrom(await p.preview());
    await setLot(p.ids[0], { status: "sold", soldPrice: "14000" });
    const res = await p.lock({ confirmed: agreed });
    expect(res.status).toBe(200);
    expect(await p.prices()).toEqual([15000, 20000]);
    expect(res.body.leftAlone.map((l: Row) => [l.name, l.leftAlone])).toEqual([["Lot 1", "Sold"]]);
  });

  it("a sale that commits while the lock waits is seen, not overwritten", async () => {
    const p = await project([{ listPrice: "15000" }, {}]);
    await p.setRules();
    const agreed = p.confirmedFrom(await p.preview());
    const { locking } = await db.transaction(async (tx) => {
      await tx.update(schema.properties).set({ status: "sold" }).where(eq(schema.properties.id, p.ids[0]));
      const sending = p.lock({ confirmed: agreed }).then((r) => r);
      await new Promise((r) => setTimeout(r, 700));
      return { locking: sending };
    });
    expect((await locking).status).toBe(200);
    expect(await p.prices()).toEqual([15000, 20000]);
  });

  it("changes nothing when no lot can take a price", async () => {
    const p = await project([{ status: "sold", listPrice: "31000" }, { sizeAcres: "0" }]);
    await p.setRules();
    const res = await p.lock();
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("No lot can take a price, so nothing was changed. Lot 1: Sold. Lot 2: No acres recorded.");
    expect(await p.lockedAt()).toBeNull();
  });

  it("the pro forma still counts a lot the lock left alone, and names one with no price at all", async () => {
    const p = await project([{}, { status: "sold", soldPrice: "30000" }, { status: "under_contract", listPrice: "32000" }]);
    await p.setRules();
    expect((await p.lock()).status).toBe(200);
    const proceeds = async () => (await p.api.get(`/api/parcels/${p.parentId}/pro-forma`)).body.proForma.grossProceeds;
    expect((await proceeds()).cents).toBe(2_000_000 + 3_000_000 + 3_200_000);
    await setLot(p.ids[2], { listPrice: null });
    expect(await proceeds()).toEqual({ cents: null, refusedReason: "No price recorded for Lot 3, so the total would be short." });
  });

  it("says when the base is the purchase price", async () => {
    const p = await project([{}]);
    expect((await p.api.get(p.rules)).body.parentValue).toEqual({ perAcreCents: 200_000, from: "purchase_price" });
    await setLot(p.parentId, { marketValue: "300000" });
    expect((await p.api.get(p.rules)).body.parentValue).toEqual({ perAcreCents: 300_000, from: "market_value" });
  });

  it("a fixed price needs a figure, and another organization's parcel takes no rules", async () => {
    const p = await project([{}]);
    const other = await project([{}]);
    expect((await p.api.put(p.rules).send({ name: "x", basePriceSource: "fixed_per_acre", fixedPerAcreCents: 0, rules: [] })).status).toBe(422);
    expect((await p.api.put(other.rules).send({ name: "x", rules: [] })).status).toBe(404);
  });

  it("a typed price of nothing, or less, is refused and nothing is written", async () => {
    const p = await project([{}, {}]);
    await p.setRules();
    for (const cents of [0, -500_000]) {
      const res = await p.lock({ overrides: { [p.ids[0]]: cents } });
      expect(res.status).toBe(422);
      expect(JSON.stringify(res.body)).toContain("Enter a price above $0.");
    }
    expect(await p.prices()).toEqual([null, null]);
    expect(await p.lockedAt()).toBeNull();
    expect((await p.lock({ overrides: { [p.ids[0]]: 2_500_000 } })).status).toBe(200);
    expect(await p.prices()).toEqual([25000, 20000]);
  });

  describe("what a lot has", () => {
    const corner = [{ attribute: "corner", operator: "==", threshold: true, premiumPct: 0.1 }, { attribute: "frontage", operator: ">", threshold: 150, premiumPct: 0.08 }];
    const url = (p: { parentId: number }, id: number) => `/api/parcels/${p.parentId}/lots/${id}/pricing-facts`;

    it("is saved where the rules read it, and moves the price", async () => {
      const p = await project([{}, {}]);
      await p.setRules(corner);
      expect((await p.preview()).map((l) => l.askingPriceCents)).toEqual([2_000_000, 2_000_000]);
      expect((await p.api.put(url(p, p.ids[0])).send({ corner: true, frontage: 200 })).status).toBe(200);
      expect((await p.preview()).map((l) => l.askingPriceCents)).toEqual([2_360_000, 2_000_000]);
      const { lots } = (await p.api.get(p.rules)).body;
      expect(lots[0].attributes).toMatchObject({ corner: true, frontage: 200, acres: 10 });
      expect(lots[1].attributes.corner).toBeUndefined();
      // A null clears one fact and leaves the other.
      await p.api.put(url(p, p.ids[0])).send({ frontage: null });
      expect((await factsOf(p.ids[0]))?.pricingFacts).toEqual({ corner: true });
    });

    it("keeps everything else in the column, whoever writes it and when", async () => {
      const p = await project([{ dueDiligenceData: { taxesCurrent: true } }]);
      const id = p.ids[0];
      const { appendPropertyResearchNote } = await import("../../server/storage/paxNotes");
      // Four writers at once, three times over.
      for (let i = 0; i < 3; i++) {
        await Promise.all([
          p.api.put(url(p, id)).send({ corner: true }),
          p.api.put(url(p, id)).send({ frontage: 100 + i }),
          appendPropertyResearchNote(p.org, id, `note ${i}`),
          storage.updateProperty(id, { dueDiligenceData: { checklistCompleted: true } }, p.org),
        ]);
      }
      const dd = await factsOf(id);
      expect(dd).toMatchObject({ taxesCurrent: true, checklistCompleted: true, pricingFacts: { corner: true, frontage: 102 } });
      expect(String(dd?.researchNotes).match(/note \d/g)).toEqual(["note 0", "note 1", "note 2"]);
    });

    it("refuses a fact it doesn't know, another parcel's lot and a deleted lot", async () => {
      const p = await project([{}, { status: "deleted" }]);
      const other = await project([{}]);
      expect((await p.api.put(url(p, p.ids[0])).send({ haunted: true })).status).toBe(422);
      expect((await p.api.put(url(p, p.ids[0])).send({ frontage: -1 })).status).toBe(422);
      expect((await p.api.put(url(other, other.ids[0])).send({ corner: true })).status).toBe(404);
      expect((await p.api.put(url(p, p.ids[1])).send({ corner: true })).status).toBe(404);
      expect(await factsOf(other.ids[0])).toBeNull();
      // A lot of this account's other parcel, asked for under this one.
      const [second] = await db.insert(schema.properties).values({ organizationId: p.org, apn: `${tag}-second-${++n}`, county: "Llano", state: "TX", status: "owned", sizeAcres: "50" }).returning();
      expect((await p.api.put(`/api/parcels/${second.id}/lots/${p.ids[0]}/pricing-facts`).send({ corner: true })).status).toBe(404);
      expect(await factsOf(p.ids[0])).toBeNull();
    });
  });

  it("only the organization's own rules row is locked", async () => {
    const p = await project([{}]);
    const other = await project([{}]);
    await p.setRules();
    await other.setRules();
    await p.lock();
    expect(await other.lockedAt()).toBeNull();
    expect(await db.select().from(schema.lotPricingRules).where(and(eq(schema.lotPricingRules.organizationId, p.org), eq(schema.lotPricingRules.parentParcelId, other.parentId)))).toEqual([]);
  });
});
