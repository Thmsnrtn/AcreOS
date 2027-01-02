/**
 * Earnest money holds the refundable-until date the person entered.
 *
 * The server used to work it out as the deposit day plus a number of days. The
 * contract counts from its own date, so a deposit sent three days later read
 * three days too long, on the one date that decides whether the money is lost.
 * It also let the date of a deposit already released be changed. Real routes,
 * real database.
 *
 * Skips without ACREOS_REAL_DATABASE_URL.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

// Sign-in is not under test: each request says which account it is for.
vi.mock("../../server/auth", async (original) => ({
  ...(await original<typeof import("../../server/auth")>()),
  isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/middleware/getOrCreateOrg", async (original) => ({
  ...(await original<typeof import("../../server/middleware/getOrCreateOrg")>()),
  getOrCreateOrg: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/middleware/roleGuard", async (original) => ({
  ...(await original<typeof import("../../server/middleware/roleGuard")>()),
  requireRole: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

useRealDb("earnestMoneyUsesTheContractDate.realdb.test.ts");

describe.runIf(realDbAvailable)("the refundable-until date of a deposit", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
  let db: typeof import("../../server/db")["db"];
  let pool: typeof import("../../server/db")["pool"];
  let S: typeof import("@shared/schema");
  let app: express.Express;
  let mine: number;
  let other: number;

  const as = (org: number) => ({
    post: (path: string, body: object = {}) => request(app).post(path).set("x-org", String(org)).send(body),
    patch: (id: string, body: object) => request(app).patch(`/api/earnest-money/${id}`).set("x-org", String(org)).send(body),
  });
  const stored = async (id: string) => (await db.select().from(S.earnestMoneyHolds).where(eq(S.earnestMoneyHolds.id, id)))[0];
  /** Contract on the 1st with ten days; the money went in on the 4th. */
  const record = async (over: object = {}) => {
    const res = await as(mine).post("/api/earnest-money", { amountCents: 100_000, depositedAt: "2027-03-04", refundableUntilAt: "2027-03-11", ...over });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.hold.id as string;
  };

  beforeAll(async () => {
    ({ db, pool } = await import("../../server/db"));
    S = await import("@shared/schema");
    const makeOrg = async () => {
      const tag = `emd-date-${randomUUID().slice(0, 8)}`;
      const [org] = await db.insert(S.organizations).values({ name: tag, slug: tag, ownerId: tag, timezone: "UTC" } as typeof S.organizations.$inferInsert).returning();
      return org.id;
    };
    mine = await makeOrg();
    other = await makeOrg();
    app = express();
    app.use(express.json());
    app.use((req: express.Request, _res, next) => {
      const id = Number(req.headers["x-org"]);
      Object.assign(req, { organization: { id, timezone: "UTC" }, organizationId: id, user: { id: `u-${id}` } });
      next();
    });
    (await import("../../server/routes-earnest-money")).registerEarnestMoneyRoutes(app);
  });
  afterAll(async () => {
    await deleteOrgRows(db, [mine, other].filter(Boolean));
  });

  it("is the date entered, whatever day the money went in", async () => {
    expect(await stored(await record({ inspectionPeriodDays: 10 }))).toMatchObject({
      depositedAt: "2027-03-04", refundableUntilAt: "2027-03-11", inspectionPeriodDays: 10, status: "held",
    });
    // No days given: the seven this deposit has, and none when it went in after the last day.
    expect(await stored(await record())).toMatchObject({ refundableUntilAt: "2027-03-11", inspectionPeriodDays: 7 });
    expect(await stored(await record({ depositedAt: "2027-03-15" }))).toMatchObject({ refundableUntilAt: "2027-03-11", inspectionPeriodDays: 0 });
  });

  it("is never guessed: without one, or with one that is not a day, nothing is saved", async () => {
    const count = async () => (await db.select({ id: S.earnestMoneyHolds.id }).from(S.earnestMoneyHolds).where(eq(S.earnestMoneyHolds.organizationId, mine))).length;
    const before = await count();
    for (const refundableUntilAt of [undefined, "", "2027-02-30", "2027-03-11T23:00:00Z", "March 11"]) {
      const res = await as(mine).post("/api/earnest-money", { amountCents: 100_000, depositedAt: "2027-03-04", inspectionPeriodDays: 10, refundableUntilAt });
      expect(res.status, String(refundableUntilAt)).toBe(422);
    }
    expect((await as(mine).post("/api/earnest-money", { amountCents: 1, depositedAt: "2027-02-30", refundableUntilAt: "2027-03-11" })).status).toBe(422);
    expect(await count()).toBe(before);
  });

  it("can be changed while the money is held, and the deposit day stays", async () => {
    const id = await record();
    expect((await as(mine).patch(id, { refundableUntilAt: "2027-03-16" })).status).toBe(200);
    expect(await stored(id)).toMatchObject({ refundableUntilAt: "2027-03-16", depositedAt: "2027-03-04", status: "held", amountCents: 100_000 });
  });

  it("a day that does not exist, and a number of days, are refused", async () => {
    const id = await record();
    for (const body of [{ refundableUntilAt: "2027-02-30" }, { refundableUntilAt: "2027-03-16T09:00:00Z" }, { refundableUntilAt: "" }, { inspectionPeriodDays: 20 }]) {
      expect((await as(mine).patch(id, body)).status, JSON.stringify(body)).toBe(422);
    }
    expect((await stored(id)).refundableUntilAt).toBe("2027-03-11");
  });

  it("only the account that holds it can change it", async () => {
    const id = await record();
    expect((await as(other).patch(id, { refundableUntilAt: "2027-04-01" })).status).toBe(404);
    expect((await stored(id)).refundableUntilAt).toBe("2027-03-11");
  });

  it.each(["release", "refund", "forfeit"])("after %s it no longer changes", async (end) => {
    const id = await record();
    expect((await as(mine).post(`/api/earnest-money/${id}/${end}`)).status).toBe(200);
    const res = await as(mine).patch(id, { refundableUntilAt: "2027-04-01" });
    expect(res.status).toBe(409);
    expect(res.body.message).toContain("no longer held");
    expect((await stored(id)).refundableUntilAt).toBe("2027-03-11");
    // Anything else about it can still be noted.
    expect((await as(mine).patch(id, { notes: "wire confirmed" })).status).toBe(200);
  });

  it("marked non-refundable, it changes only together with going back to held", async () => {
    const id = await record();
    expect((await as(mine).patch(id, { status: "non_refundable" })).status).toBe(200);
    expect((await as(mine).patch(id, { refundableUntilAt: "2027-04-01" })).status).toBe(409);
    expect((await as(mine).patch(id, { refundableUntilAt: "2027-04-01", status: "held" })).status).toBe(200);
    expect(await stored(id)).toMatchObject({ refundableUntilAt: "2027-04-01", status: "held" });
  });

  it("a deposit released while the date is being saved stays as it was released", async () => {
    const id = await record();
    let letGo = () => {};
    const gate = new Promise<void>((r) => { letGo = r; });
    let locked = () => {};
    const isLocked = new Promise<void>((r) => { locked = r; });
    const releasing = db.transaction(async (tx) => {
      await tx.execute(sql`UPDATE earnest_money_holds SET status = 'released_to_seller' WHERE id = ${id}`);
      locked();
      await gate;
    });
    await isLocked;
    const saving = as(mine).patch(id, { refundableUntilAt: "2027-04-01" }).then((r) => r);
    try {
      const end = Date.now() + 20_000;
      for (;;) {
        // A catalog view, so a plain driver query (see dealWriteConflicts.realdb.test.ts).
        const r = await pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM pg_stat_activity
           WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE 'update "earnest_money_holds"%'`,
        );
        if ((r.rows[0]?.n ?? 0) > 0) break;
        if (Date.now() > end) throw new Error("the date change never waited on the release");
        await new Promise((f) => setTimeout(f, 25));
      }
    } finally {
      letGo();
      await releasing;
    }
    expect((await saving).status).toBe(409);
    expect(await stored(id)).toMatchObject({ status: "released_to_seller", refundableUntilAt: "2027-03-11" });
  });
});
