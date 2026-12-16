/**
 * L-18 follow-up: the usury hard block on the subdivision LOT → NOTE bridge
 * (PATCH /api/lots/:childId with status "sold" + sellerFinancing).
 *
 * The bridge originates a seller-finance note when a child lot sells on
 * terms. It ran no usury check: a 24% note on a Texas lot (ceiling 18%) was
 * created, while POST /api/notes and the deal → note carry refuse that rate.
 *
 * Proven against a database built from this repo:
 *   (1) over the ceiling → 400 USURY_VIOLATION, and NOTHING is written: the
 *       lot is still not sold, and no note exists for it;
 *   (2) at the ceiling → 200, the lot is sold and the bridge originates
 *       its note (the block is not a blanket refusal);
 *   (3) a lot sale without seller financing is untouched by the block.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("lotSaleUsuryHardBlock.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...original,
    isAuthenticated: (req: any, _res: any, next: any) => {
      req.user = { id: "test-operator" };
      next();
    },
  };
});
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>();
  return {
    ...original,
    getOrCreateOrg: (req: any, _res: any, next: any) => {
      req.organization = { id: Number(req.header("x-test-org-id")) };
      next();
    },
  };
});

import express from "express";
import request from "supertest";

const tag = `l18lot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
let orgId = 0;
let borrowerId = 0;
let lotOver = 0;
let lotAt = 0;
let lotCash = 0;
let app: express.Express;

const rowOf = async (lotId: number) => {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const lot = await db.execute(sql`SELECT status FROM properties WHERE id = ${lotId}`);
  const n = await db.execute(sql`SELECT count(*)::int AS n FROM notes
    WHERE organization_id = ${orgId} AND property_id = ${lotId}`);
  return {
    status: (lot as unknown as { rows: Array<{ status: string }> }).rows[0].status,
    notes: Number((n as unknown as { rows: Array<{ n: number }> }).rows[0].n),
  };
};

const sellOnTerms = (lotId: number, interestRate: number) =>
  request(app)
    .patch(`/api/lots/${lotId}`)
    .set({ "x-test-org-id": String(orgId) })
    .send({
      status: "sold",
      soldPrice: 20000,
      buyerId: borrowerId,
      sellerFinancing: {
        sellerFinanced: true,
        downPayment: 2000,
        interestRate,
        termMonths: 60,
        startDate: "2026-12-01",
        firstPaymentDate: "2027-01-01",
      },
    });

describe.runIf(realDbAvailable)("PATCH /api/lots/:childId — usury hard block on the lot → note bridge", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const { organizations } = await import("@shared/schema");
    const [org] = await db
      .insert(organizations)
      .values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never)
      .returning();
    orgId = org.id;

    const lead = await db.execute(sql`
      INSERT INTO leads (organization_id, first_name, last_name, type, status, source)
      VALUES (${orgId}, 'Lot', ${tag}, 'buyer', 'active', 'import') RETURNING id
    `);
    borrowerId = (lead as unknown as { rows: Array<{ id: number }> }).rows[0].id;

    const parent = await db.execute(sql`
      INSERT INTO properties (organization_id, apn, county, state, size_acres, status)
      VALUES (${orgId}, ${`${tag}-parent`}, 'Test', 'TX', '30', 'owned') RETURNING id
    `);
    const parentId = (parent as unknown as { rows: Array<{ id: number }> }).rows[0].id;
    const child = async (n: string) => {
      const r = await db.execute(sql`
        INSERT INTO properties (organization_id, apn, county, state, size_acres, status, parent_parcel_id, child_lot_number)
        VALUES (${orgId}, ${`${tag}-lot-${n}`}, 'Test', 'TX', '5', 'owned', ${parentId}, ${n}) RETURNING id
      `);
      return (r as unknown as { rows: Array<{ id: number }> }).rows[0].id;
    };
    lotOver = await child("1");
    lotAt = await child("2");
    lotCash = await child("3");

    const { registerSubdivisionRoutes } = await import("../../server/routes-subdivisions");
    app = express();
    app.use(express.json());
    registerSubdivisionRoutes(app);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    if (orgId) {
      await db.execute(sql`DELETE FROM activity_log WHERE organization_id = ${orgId}`);
      await db.execute(sql`DELETE FROM notes WHERE organization_id = ${orgId}`);
      await db.execute(sql`DELETE FROM properties WHERE organization_id = ${orgId} AND parent_parcel_id IS NOT NULL`);
      await db.execute(sql`DELETE FROM properties WHERE organization_id = ${orgId}`);
      await db.execute(sql`DELETE FROM leads WHERE organization_id = ${orgId}`);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}`);
    }
    await pool.end();
  });

  it("an over-ceiling seller-financed lot sale is refused and writes nothing", async () => {
    const res = await sellOnTerms(lotOver, 24);
    expect(res.status).toBe(400);
    expect(res.body.details).toMatchObject({
      code: "USURY_VIOLATION",
      state: "TX",
      limit: 18,
      rate: 24,
      lotId: lotOver,
    });
    expect(await rowOf(lotOver)).toEqual({ status: "owned", notes: 0 });
  });

  it("a seller-financed lot sale at the ceiling sells the lot and originates its note", async () => {
    const res = await sellOnTerms(lotAt, 18);
    expect(res.status).toBe(200);
    expect(res.body.noteId).toEqual(expect.any(Number));
    expect(await rowOf(lotAt)).toEqual({ status: "sold", notes: 1 });
  });

  it("a cash lot sale is untouched by the block", async () => {
    const res = await request(app)
      .patch(`/api/lots/${lotCash}`)
      .set({ "x-test-org-id": String(orgId) })
      .send({ status: "sold", soldPrice: 15000 });
    expect(res.status).toBe(200);
    expect(await rowOf(lotCash)).toEqual({ status: "sold", notes: 0 });
  });
});
