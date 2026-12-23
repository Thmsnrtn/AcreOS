/**
 * Pax previews a parcel's lot-pricing grid — subdivider / developer bar item
 * (c), read half (real database).
 *
 *   preview_lot_pricing (chat) and preview_lot_pricing_view (support) are the
 *   Pax twins of POST /api/parcels/:id/pricing-rules/preview. Proven here:
 *
 *   - twin: for a parcel whose ruleset was set through the real PUT route, the
 *     tool's base per acre, source and grid equal the preview route's, and the
 *     chat and support paths return the same result;
 *   - a deleted lot is not priced;
 *   - it writes nothing: no grid is locked and no lot's list price changes;
 *   - a parcel with no ruleset of this account's own (another account's
 *     ruleset on the same parcel id does not count), a parcel whose base price
 *     cannot be derived, another account's parcel and a non-whole id are
 *     refused, each with its own reason.
 *
 * Every row is SYNTHETIC. Skips without ACREOS_REAL_DATABASE_URL.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: any, _res: any, next: any) => next() }));

useRealDb("paxPreviewLotPricing");

const tag = `lotprev_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const USER = `u-${tag}`;

describeReal("preview_lot_pricing — Pax previews the grid the preview screen computes (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let orgRow: any;
  let org = 0;
  let otherOrg = 0;
  let parent = 0;
  let bareParent = 0;
  let valuelessParent = 0;
  let otherParent = 0;
  let deletedLot = 0;
  const lots: number[] = [];
  let n = 0;

  const newProperty = async (orgId: number, extra: Record<string, unknown> = {}) =>
    (
      await db
        .insert(schema.properties)
        .values({ organizationId: orgId, apn: `SYNTHETIC-${tag}-${++n}`, state: "TX", county: "Travis", sizeAcres: "1", status: "owned", ...extra } as any)
        .returning()
    )[0].id as number;

  const app = async (orgId: number) => {
    const { registerLotPricingRoutes } = await import("../../server/routes-lot-pricing");
    const a = express();
    a.use(express.json());
    a.use((req: any, _res, next) => {
      req.organization = { id: orgId, name: "Lot preview", settings: {} };
      req.organizationId = orgId;
      req.user = { id: USER };
      next();
    });
    registerLotPricingRoutes(a);
    return a;
  };

  const chat = async (args: Record<string, unknown>) => {
    const { executeTool } = await import("../../server/ai/tools");
    return executeTool("preview_lot_pricing", { ...args }, orgRow, { userId: USER, origin: "chat" });
  };
  const support = async (args: Record<string, unknown>) => {
    const { executeSupportTool } = await import("../../server/ai/supportAgent");
    return executeSupportTool("preview_lot_pricing_view", { ...args }, orgRow, undefined, { userId: USER } as never);
  };
  const putRules = async (orgId: number, parcelId: number, body: Record<string, unknown>) => {
    const res = await request(await app(orgId)).put(`/api/parcels/${parcelId}/pricing-rules`).send(body);
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  };

  beforeAll(async () => {
    schema = await import("../../shared/schema");
    drizzle = await import("drizzle-orm");
    ({ db } = await import("../../server/db"));
    const newOrg = async (t: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `SYNTHETIC lot preview ${t} ${tag}`, slug: `lot-preview-${t}-${tag}`, ownerId: `lot-preview-${t}-${tag}` })
          .returning()
      )[0];
    orgRow = await newOrg("book");
    org = orgRow.id;
    otherOrg = (await newOrg("other")).id;
    await db.insert(schema.teamMembers).values({ organizationId: org, userId: USER, role: "owner", isActive: true } as never);

    // A $120,000, 4-acre parent: the avm base is its own value ÷ acreage.
    parent = await newProperty(org, { purchasePrice: "120000", sizeAcres: "4" });
    lots.push(await newProperty(org, { parentParcelId: parent, childLotNumber: "1", sizeAcres: "1", dueDiligenceData: { pricingFacts: { corner: true } } }));
    lots.push(await newProperty(org, { parentParcelId: parent, childLotNumber: "2", sizeAcres: "1.5", dueDiligenceData: { pricingFacts: { frontage: 200 } } }));
    lots.push(await newProperty(org, { parentParcelId: parent, childLotNumber: "3", sizeAcres: "1.5" }));
    deletedLot = await newProperty(org, { parentParcelId: parent, childLotNumber: "4", sizeAcres: "1", status: "deleted", dueDiligenceData: { pricingFacts: { corner: true } } });
    await putRules(org, parent, {
      name: `SYNTHETIC rules ${tag}`,
      basePriceSource: "avm_per_acre",
      rules: [
        { attribute: "corner", operator: "==", threshold: true, premiumPct: 0.1, label: "corner" },
        { attribute: "frontage", operator: ">", threshold: 150, premiumPct: 0.08, label: "frontage" },
      ],
    });

    bareParent = await newProperty(org, { purchasePrice: "50000", sizeAcres: "2" });
    await newProperty(org, { parentParcelId: bareParent, childLotNumber: "1" });
    // A ruleset another account holds against this account's parcel id must
    // never stand in for this account's own (which it has none of).
    await db.insert(schema.lotPricingRules).values({
      organizationId: otherOrg,
      parentParcelId: bareParent,
      name: `SYNTHETIC stray ${tag}`,
      basePriceSource: "fixed_per_acre",
      fixedPerAcreCents: 1_000_000,
      rules: [],
    } as never);
    valuelessParent = await newProperty(org, { sizeAcres: "2" });
    await newProperty(org, { parentParcelId: valuelessParent, childLotNumber: "1" });
    await putRules(org, valuelessParent, { name: `SYNTHETIC valueless ${tag}`, basePriceSource: "avm_per_acre", rules: [] });

    otherParent = await newProperty(otherOrg, { purchasePrice: "90000", sizeAcres: "3" });
    await newProperty(otherOrg, { parentParcelId: otherParent, childLotNumber: "1" });
    await putRules(otherOrg, otherParent, { name: `SYNTHETIC other ${tag}`, basePriceSource: "fixed_per_acre", fixedPerAcreCents: 3_000_000, rules: [] });
  });

  afterAll(async () => {
    const { sql } = drizzle;
    for (const id of [org, otherOrg].filter(Boolean)) {
      // One literal statement per table, so the raw-SQL column gate can read each.
      await db.execute(sql`DELETE FROM notifications WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM decision_snapshots WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM activity_events WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM activity_log WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM lot_pricing_rules WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM team_members WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`UPDATE properties SET parent_parcel_id = NULL WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM properties WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id}`).catch(() => undefined);
    }
  });

  it("twin: the tool's grid is the preview route's grid, and chat equals support", async () => {
    const res = await request(await app(org)).post(`/api/parcels/${parent}/pricing-rules/preview`).send({});
    expect(res.status).toBe(200);

    const r = await chat({ parcel_id: parent });
    expect(r.success, JSON.stringify(r)).toBe(true);
    const d = r.data as any;
    expect(d.basePerAcreCents).toBe(res.body.basePerAcreCents);
    expect(d.basePerAcreCents).toBe(3_000_000);
    expect(d.basePriceSource).toBe(res.body.basePriceSource);
    expect(d.grid).toEqual(
      res.body.grid.map((g: any) => ({
        childParcelId: g.childParcelId,
        childLotNumber: g.childLotNumber,
        sizeAcres: g.sizeAcres,
        basePriceCents: g.basePriceCents,
        premiumPct: g.premiumPct,
        askingPriceCents: g.askingPriceCents,
        matchedRules: g.matchedRules,
      })),
    );
    expect(d.grid.map((g: any) => g.childParcelId)).toEqual(lots);
    expect(d.totalAskingCents).toBe(res.body.grid.reduce((s: number, g: any) => s + g.askingPriceCents, 0));
    expect(d.coverage).toContain("Coverage:");

    expect(await support({ parcel_id: parent })).toEqual(r);
  });

  it("a deleted lot is not priced", async () => {
    const d = (await chat({ parcel_id: parent })).data as any;
    expect(d.grid.some((g: any) => g.childParcelId === deletedLot)).toBe(false);
    expect(d.lotCount).toBe(3);
  });

  it("writes nothing: no grid is locked and no lot's list price changes", async () => {
    const { eq, inArray } = drizzle;
    expect((await chat({ parcel_id: parent })).success).toBe(true);
    expect((await support({ parcel_id: parent })).success).toBe(true);
    const [rules] = await db.select().from(schema.lotPricingRules).where(eq(schema.lotPricingRules.parentParcelId, parent));
    expect(rules.lockedGrid ?? null).toBeNull();
    expect(rules.lockedAt ?? null).toBeNull();
    const rows = await db.select({ listPrice: schema.properties.listPrice }).from(schema.properties).where(inArray(schema.properties.id, lots));
    expect(rows.every((p: any) => p.listPrice === null)).toBe(true);
  });

  it("refuses: no ruleset, no derivable base, another account's parcel, a non-whole id", async () => {
    // Each refusal names its own reason, so every guard is proven on its own
    // rather than hidden behind the next one.
    for (const [args, why] of [
      [{ parcel_id: bareParent }, /No lot-pricing ruleset/],
      [{ parcel_id: valuelessParent }, /base price per acre cannot be derived/],
      [{ parcel_id: otherParent }, /No parcel with that id is in this account/],
      [{ parcel_id: `${parent}.5` }, /whole-number id/],
      [{ parcel_id: "the big parcel" }, /whole-number id/],
    ] as const) {
      const r = (await chat(args)) as any;
      expect(r.success, JSON.stringify(args)).toBe(false);
      expect(r.refusal?.what).toBe("I did not preview the lot prices");
      expect(r.refusal?.why).toMatch(why);
      expect(await support(args)).toEqual(r);
    }
  });
});
