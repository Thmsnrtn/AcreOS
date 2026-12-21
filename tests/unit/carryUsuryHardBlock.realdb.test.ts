/**
 * L-18 — the usury hard block on a deal → note carry (POST
 * /api/notes/from-deal/:dealId).
 *
 * The /learn land pages say a seller-financed sale is usury-checked. Two of
 * the three ways a seller-finance note comes into existence did check it:
 * POST /api/notes (routes-finance.ts) and the deal create/update routes
 * (routes-deals.ts). The carry, which is how a closed land flip becomes a
 * serviced note, did not: it originated the note at whatever rate the
 * operator typed on the confirm screen. A 24% carry on a Texas parcel
 * (ceiling 18%) produced a note.
 *
 * Two layers:
 *   (1) `carryUsuryRefusal` — the pure decision, run always;
 *   (2) the ROUTE against a database built from this repo: an over-ceiling
 *       carry is refused with USURY_VIOLATION and leaves NO note row; an
 *       at-ceiling carry still originates (the block is not a blanket
 *       refusal); a property in a state with no table is not refused.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("carryUsuryHardBlock.realdb.test.ts");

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
vi.mock("../../server/middleware/roleGuard", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../server/middleware/roleGuard")>();
  return {
    ...original,
    requireRole: () => (_req: any, _res: any, next: any) => next(),
  };
});

import express from "express";
import request from "supertest";
// Imported dynamically, never statically: a static import is hoisted above
// useRealDb() and would load server/db before it points at the database.
let carryUsuryRefusal: typeof import("../../server/routes-notes").carryUsuryRefusal;

describe("carryUsuryRefusal — the pure decision", () => {
  beforeAll(async () => {
    ({ carryUsuryRefusal } = await import("../../server/routes-notes"));
  });
  it("refuses a rate over the state ceiling, naming state, limit and rate", () => {
    expect(carryUsuryRefusal("TX", 24)).toEqual({ state: "TX", limit: 18, rate: 24 });
  });
  it("does not refuse a rate at the ceiling", () => {
    expect(carryUsuryRefusal("TX", 18)).toBeNull();
  });
  it("reads the state case-insensitively, as checkUsury does", () => {
    expect(carryUsuryRefusal("tx", 24)).toEqual({ state: "tx", limit: 18, rate: 24 });
  });
  it("is not a refusal with no state, an unknown state, or a non-numeric rate", () => {
    expect(carryUsuryRefusal(null, 24)).toBeNull();
    expect(carryUsuryRefusal(undefined, 24)).toBeNull();
    expect(carryUsuryRefusal("ZZ", 99)).toBeNull();
    expect(carryUsuryRefusal("TX", Number.NaN)).toBeNull();
  });
});

const tag = `l18-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
let orgId = 0;
let txDealOver = 0;
let txDealAt = 0;
let zzDeal = 0;
let app: express.Express;
const orgHeader = () => ({ "x-test-org-id": String(orgId) });

const notesFromDeal = async (dealId: number) => {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const res = await db.execute(sql`SELECT count(*)::int AS n FROM notes
    WHERE organization_id = ${orgId} AND originating_deal_id = ${dealId}`);
  return Number((res as unknown as { rows: Array<{ n: number }> }).rows[0].n);
};

const carry = (dealId: number, interestRate: number) =>
  request(app)
    .post(`/api/notes/from-deal/${dealId}`)
    .set(orgHeader())
    .send({ salePrice: 30000, downPayment: 3000, interestRate, termMonths: 60 });

describe.runIf(realDbAvailable)("POST /api/notes/from-deal — usury hard block, real database", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const { organizations } = await import("@shared/schema");
    const [org] = await db
      .insert(organizations)
      .values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never)
      .returning();
    orgId = org.id;

    const prop = async (state: string, apn: string) => {
      const r = await db.execute(sql`
        INSERT INTO properties (organization_id, apn, county, state, size_acres, status)
        VALUES (${orgId}, ${apn}, 'Test', ${state}, '5', 'owned') RETURNING id
      `);
      return (r as unknown as { rows: Array<{ id: number }> }).rows[0].id;
    };
    const deal = async (propertyId: number) => {
      const r = await db.execute(sql`
        INSERT INTO deals (organization_id, property_id, type, status, accepted_amount, closing_date)
        VALUES (${orgId}, ${propertyId}, 'disposition', 'closed', '30000', '2026-11-01T12:00:00Z')
        RETURNING id
      `);
      return (r as unknown as { rows: Array<{ id: number }> }).rows[0].id;
    };
    txDealOver = await deal(await prop("TX", `${tag}-tx1`));
    txDealAt = await deal(await prop("TX", `${tag}-tx2`));
    zzDeal = await deal(await prop("ZZ", `${tag}-zz`));

    const { registerNoteRoutes } = await import("../../server/routes-notes");
    app = express();
    app.use(express.json());
    registerNoteRoutes(app);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    if (orgId) {
      // The carry writes activity rows; that FK is NO ACTION, so they go first.
      await db.execute(sql`DELETE FROM activity_log WHERE organization_id = ${orgId}`);
      await db.execute(sql`DELETE FROM notes WHERE organization_id = ${orgId}`);
      await db.execute(sql`DELETE FROM deals WHERE organization_id = ${orgId}`);
      await db.execute(sql`DELETE FROM properties WHERE organization_id = ${orgId}`);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}`);
    }
    await pool.end();
  });

  it("an over-ceiling carry on a Texas parcel is refused and originates nothing", async () => {
    const res = await carry(txDealOver, 24);
    expect(res.status).toBe(400);
    expect(res.body.details).toMatchObject({
      code: "USURY_VIOLATION",
      state: "TX",
      limit: 18,
      rate: 24,
      dealId: txDealOver,
    });
    expect(res.body.message).toContain("exceeds TX usury limit of 18%");
    expect(await notesFromDeal(txDealOver)).toBe(0);
  });

  it("a carry at the ceiling still originates the note (the block is not a blanket refusal)", async () => {
    const res = await carry(txDealAt, 18);
    expect(res.status).toBe(201);
    expect(res.body.originatingDealId).toBe(txDealAt);
    expect(await notesFromDeal(txDealAt)).toBe(1);
  });

  it("a property in a state with no usury table is not refused (same scope as POST /api/notes)", async () => {
    const res = await carry(zzDeal, 24);
    expect(res.status).toBe(201);
    expect(await notesFromDeal(zzDeal)).toBe(1);
  });
});
