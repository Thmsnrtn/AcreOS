/**
 * A double-close can be corrected after it is created, and its net is honest.
 * The real routes against a REAL database built from this repo.
 *
 *   - property, dates, title companies and funder terms save and clear by PATCH;
 *   - a property must be the org's own, on create and on edit;
 *   - moving only the status leaves the recorded reason alone (Zod's
 *     `.partial()` used to reset it to "operator_choice");
 *   - an unrecorded funder fee is unknown: the net is null and the figure
 *     before the fee is given separately. A recorded 0 is a fact.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("doubleCloseEdit.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../server/middleware/roleGuard", () => ({ requireRole: () => (_q: unknown, _s: unknown, n: () => void) => n() }));

const tag = `dce-${Math.random().toString(36).slice(2, 10)}`;
let org = 0;
let other = 0;
let mine = 0;
let theirs = 0;
let app: express.Express;

async function q(text: TemplateStringsArray, ...vals: unknown[]) {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql(text, ...vals));
  return (r as unknown as { rows: Array<Record<string, any>> }).rows;
}
const create = (over: Record<string, unknown> = {}) =>
  request(app).post("/api/double-close").send({ aSellerName: "Ann", aSidePurchasePriceCents: 10_000_00, ...over });
const patch = (id: string, body: Record<string, unknown>) => request(app).patch(`/api/double-close/${id}`).send(body);
const read = async (id: string) => (await request(app).get(`/api/double-close/${id}`)).body;

describe.runIf(realDbAvailable)("double-close records — real database", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const ids: number[] = [];
    const props: number[] = [];
    for (const which of ["a", "b"]) {
      const [o] = await db.insert(organizations).values({ name: `${tag}-${which}`, slug: `${tag}-${which}`, ownerId: `${tag}-${which}` } as never).returning();
      ids.push(o.id);
      const [p] = await q`INSERT INTO properties (organization_id, apn, county, state, size_acres) VALUES (${o.id}, ${`${tag}-${which}`}, 'Apache', 'AZ', '5') RETURNING id`;
      props.push(p.id);
    }
    [org, other] = ids;
    [mine, theirs] = props;
    const { registerDoubleCloseRoutes } = await import("../../server/routes-double-close");
    app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.organization = { id: org };
      req.organizationId = org;
      req.user = { id: `${tag}-user` };
      next();
    });
    registerDoubleCloseRoutes(app);
  });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    for (const o of [org, other]) {
      if (!o) continue;
      await q`DELETE FROM double_close_deals WHERE organization_id = ${o}`;
      await q`DELETE FROM properties WHERE organization_id = ${o}`;
      await q`DELETE FROM organizations WHERE id = ${o}`;
    }
    await pool.end();
  });

  it("saves property, dates, title companies and funder terms after creation, and clears a mistake", async () => {
    const { deal } = (await create()).body;
    const facts = {
      propertyId: mine,
      aSideContractDate: "2026-12-01",
      aSideClosingDate: "2026-12-28",
      aSideTitleCompany: "First Title",
      bcBuyerName: "Cee",
      bcSidePurchasePriceCents: 25_000_00,
      bcSideContractDate: "2026-12-10",
      bcSideClosingDate: "2026-12-28",
      bcSideTitleCompany: "Second Title",
      transactionalFunderName: "Funder",
      transactionalFunderFeeCents: 500_00,
      transactionalFunderRateBps: 150,
    };
    expect((await patch(deal.id, facts)).status).toBe(200);
    expect((await read(deal.id)).deal).toMatchObject({ aSellerName: "Ann", ...facts });

    const cleared = { propertyId: null, bcBuyerName: null, aSideClosingDate: null, transactionalFunderFeeCents: null };
    expect((await patch(deal.id, cleared)).status).toBe(200);
    expect((await read(deal.id)).deal).toMatchObject({ ...facts, ...cleared });
  });

  it("refuses a property the org does not have, on create and on edit", async () => {
    expect((await create({ propertyId: theirs })).status).toBe(404);
    const { deal } = (await create({ propertyId: mine })).body;
    expect((await patch(deal.id, { propertyId: theirs })).status).toBe(404);
    expect((await read(deal.id)).deal.propertyId).toBe(mine);
    expect(await q`SELECT id FROM double_close_deals WHERE property_id = ${theirs}`).toEqual([]);
  });

  it("moving the status leaves the recorded reason alone", async () => {
    const { deal } = (await create({ reason: "state_restriction" })).body;
    await patch(deal.id, { status: "a_side_closed" });
    expect((await read(deal.id)).deal).toMatchObject({ status: "a_side_closed", reason: "state_restriction" });
  });

  it("an unrecorded funder fee makes the net unknown; a recorded fee, 0 included, settles it", async () => {
    const { deal } = (await create({ bcSidePurchasePriceCents: 25_000_00 })).body;
    expect(await read(deal.id)).toMatchObject({ netToWholesalerCents: null, netBeforeFunderFeeCents: 15_000_00 });
    await patch(deal.id, { transactionalFunderFeeCents: 500_00 });
    expect(await read(deal.id)).toMatchObject({ netToWholesalerCents: 14_500_00, netBeforeFunderFeeCents: 15_000_00 });
    await patch(deal.id, { transactionalFunderFeeCents: 0 });
    expect(await read(deal.id)).toMatchObject({ netToWholesalerCents: 15_000_00 });
    await patch(deal.id, { bcSidePurchasePriceCents: null });
    expect(await read(deal.id)).toMatchObject({ netToWholesalerCents: null, netBeforeFunderFeeCents: null });
  });

  it("a date that is not a real day is refused, not a server error", async () => {
    const { deal } = (await create()).body;
    expect((await patch(deal.id, { aSideClosingDate: "2026-02-31" })).status).toBe(422);
  });
});
