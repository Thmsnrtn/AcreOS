/**
 * A commercial tenant who renewed during the year gets one common-area (CAM)
 * statement for it: the real renewal route, then the real statement routes, on a
 * real database. SYNTHETIC data.
 *
 * Every property here has $12,000.00 of repairs in 2026 and a tenant with a 20%
 * share, so a whole year comes to $2,400.00.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("renewedTenantCamStatement.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Request & { user?: unknown }, res: Response, next: NextFunction) => {
    const id = req.header("x-test-user");
    if (!id) return res.status(401).json({ error: "unauthorized" });
    (req as unknown as { user: unknown }).user = { id, email: `${id}@commercial.test` };
    next();
  },
}));

describe.runIf(realDbAvailable)("one CAM statement for a tenant who renewed", () => {
  const tag = `rtc${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const mine = `${tag}-mine`;
  const other = `${tag}-other`;
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  const orgs: number[] = [];
  let parcels = 0;

  const as = (r: request.Test, who = mine) => r.set("x-test-user", who);
  type LeaseValues = Partial<typeof import("../../shared/schema").rentalLeases.$inferInsert>;

  const makeProperty = async () => {
    const [property] = await db.insert(schema.properties)
      .values({ organizationId: orgs[0], apn: `${tag}-${++parcels}`, county: "X", state: "TX", sizeAcres: "1" } as never).returning();
    await db.insert(schema.propertyExpenses)
      .values({ organizationId: orgs[0], propertyId: property.id, category: "repairs", amountCents: 1_200_000, incurredOn: "2026-03-10", isOperating: true } as never);
    return property.id;
  };
  const makeLease = async (propertyId: number, over: LeaseValues = {}) => {
    const [lease] = await db.insert(schema.rentalLeases).values({
      organizationId: orgs[0], propertyId, startDate: "2025-07-01", endDate: "2026-06-30", monthlyRentCents: 500_000,
      state: "TX", status: "active", leaseType: "nnn", camProRataBps: 2_000, ...over,
    }).returning();
    return lease.id;
  };
  /** The real renewal: from the day after the old term unless told otherwise. */
  const renew = async (leaseId: string, over: { newStartDate?: string; newEndDate?: string | null } = {}) => {
    const res = await as(request(app).post(`/api/leases/${leaseId}/renew`)).send({ newEndDate: "2027-06-30", ...over });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.lease.id as string;
  };
  const setTerms = async (leaseId: string, terms: Record<string, unknown>) =>
    expect((await as(request(app).patch(`/api/leases/${leaseId}/commercial-terms`)).send(terms)).status).toBe(200);
  const makePool = async (propertyId: number, over: Record<string, unknown> = {}) => {
    const res = await as(request(app).post(`/api/properties/${propertyId}/cam-pools`))
      .send({ poolKind: "cam", periodStart: "2026-01-01", periodEnd: "2026-12-31", recoverableCategories: ["repairs"], ...over });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.pool.id as string;
  };
  const settle = (poolId: string, leaseId: string, estimatedBilledCents: number | null = 0, who = mine) =>
    as(request(app).post(`/api/cam-pools/${poolId}/reconciliations/generate`), who).send({ leaseId, estimatedBilledCents });
  const bill = (leaseId: string, months: string[], amountCents: number, over: Record<string, unknown> = {}) =>
    db.insert(schema.rentCharges).values(months.map((month) => ({
      organizationId: orgs[0], leaseId, chargedForMonth: month, dueDate: month, chargeType: "cam", amountCents, balanceCents: amountCents, ...over,
    })));
  const saved = (poolId: string) => db.select().from(schema.camReconciliations).where(orm.eq(schema.camReconciliations.poolId, poolId));
  const listed = async (poolId: string) => (await as(request(app).get(`/api/cam-pools/${poolId}/reconciliations`))).body.reconciliations;
  /** An old lease, its renewal, and the year's pool. */
  const renewedMidYear = async (over: LeaseValues = {}) => {
    const propertyId = await makeProperty();
    const before = await makeLease(propertyId, over);
    const after = await renew(before);
    return { propertyId, before, after, pool: await makePool(propertyId) };
  };
  /** Waits until `count` requests are held up by the connection `pid`, directly or behind each other. */
  const heldUp = async (pid: number, count: number) => {
    for (let i = 0; i < 400; i++) {
      const { rows } = (await db.execute(orm.sql`
        WITH RECURSIVE held AS (
          SELECT a.pid FROM pg_stat_activity a WHERE ${pid} = ANY(pg_blocking_pids(a.pid))
          UNION SELECT a.pid FROM pg_stat_activity a JOIN held h ON h.pid = ANY(pg_blocking_pids(a.pid))
        ) SELECT count(*)::int AS n FROM held`)) as unknown as { rows: Array<{ n: number }> };
      if (rows[0].n >= count) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`fewer than ${count} requests were waiting`);
  };
  type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
  /** Runs `first` in a transaction left open while `meanwhile` runs, then commits it. */
  const whileOpen = async (first: (tx: Tx) => Promise<unknown>, meanwhile: (pid: number) => Promise<void>) => {
    const { promise: finish, resolve: letGo } = Promise.withResolvers<void>();
    const { promise: started, resolve: holding } = Promise.withResolvers<number>();
    const open = db.transaction(async (tx) => {
      const { rows } = (await tx.execute(orm.sql`select pg_backend_pid() as pid`)) as unknown as { rows: Array<{ pid: number }> };
      await first(tx);
      holding(rows[0].pid);
      await finish;
    });
    try {
      await meanwhile(await started);
    } finally {
      letGo();
      await open;
    }
  };
  const holdPool = (poolId: string) => (tx: Tx) =>
    tx.select().from(schema.camExpensePools).where(orm.eq(schema.camExpensePools.id, poolId)).for("update");

  beforeAll(async () => {
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-rentals")).registerRentalRoutes(app);
    (await import("../../server/routes-rent-ledger")).registerRentLedgerRoutes(app);
    for (const who of [mine, other]) {
      const [org] = await db.insert(schema.organizations).values({ name: who, slug: who, ownerId: who } as never).returning();
      await db.insert(schema.teamMembers).values({ organizationId: org.id, userId: who, role: "owner", isActive: true } as never);
      orgs.push(org.id);
    }
  }, 180_000);

  afterAll(async () => {
    if (orgs.length) await deleteOrgRows(db, orgs).catch(() => undefined);
  }, 180_000);

  it("the same terms all year: one statement for the year, less what both leases were billed", async () => {
    const { before, after, pool } = await renewedMidYear();
    await bill(before, ["2026-01-01", "2026-06-01"], 10_000);
    await bill(after, ["2026-07-01", "2026-12-01"], 15_000);
    // Not this year's, and not billed at all.
    await bill(before, ["2025-12-01"], 70_000);
    await bill(after, ["2027-01-01"], 70_000);
    await bill(after, ["2026-08-01"], 70_000, { voidedAt: new Date() });

    const res = await settle(pool, after, null);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.reconciliation).toMatchObject({
      leaseId: after, periodStart: "2026-01-01", periodEnd: "2026-12-31", proRataBpsUsed: 2_000,
      recoverableShareCents: 240_000, estimatedBilledCents: 50_000, estimatedBilledBasis: "from_charges", deltaCents: 190_000,
    });
    expect(res.body.reconciliation.statementMarkdown).toContain(
      "- Your leases in this period, renewed on the same CAM terms: 2025-07-01 to 2026-06-30; 2026-07-01 to 2027-06-30\n",
    );
    // No charge is posted from a statement: both ledgers hold what was billed and nothing else.
    const charges = await db.select().from(schema.rentCharges).where(orm.inArray(schema.rentCharges.leaseId, [before, after]));
    expect(charges).toHaveLength(7);
  });

  it("charges on one of the two leases only: asks whether that is all of it, and settles once the total is entered", async () => {
    for (const billedOn of ["before", "after"] as const) {
      const made = await renewedMidYear();
      await bill(made[billedOn], [billedOn === "before" ? "2026-02-01" : "2026-09-01"], 12_000);
      const asked = await settle(made.pool, made.after, null);
      expect(asked.status).toBe(400);
      const silent = billedOn === "before" ? "2026-07-01 to 2027-06-30" : "2025-07-01 to 2026-06-30";
      expect(asked.body.message).toBe(
        `The ledger has $120.00 of CAM charges for this period, and none on the lease that ran ${silent}. ` +
        "If $120.00 is everything this tenant was billed for CAM in the period, enter it as the billed total and settle again.",
      );
      expect(await saved(made.pool)).toEqual([]);
      const res = await settle(made.pool, made.after, 12_000);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.reconciliation).toMatchObject({ estimatedBilledCents: 12_000, deltaCents: 228_000 });
    }
  });

  it("no charges on either lease, and no total entered: says there is no record of what was billed", async () => {
    const { after, pool } = await renewedMidYear();
    const res = await settle(pool, after, null);
    expect(res.status).toBe(400);
    expect(res.body.message).toContain("no CAM charges are on the ledger and no billed total was entered");
  });

  it("is the same statement from the old lease and from the new one, and is listed for both", async () => {
    const { before, after, pool } = await renewedMidYear();
    const fromOld = (await settle(pool, before)).body.reconciliation;
    const fromNew = (await settle(pool, after)).body.reconciliation;
    expect([fromOld.leaseId, fromNew.leaseId, fromNew.id]).toEqual([after, after, fromOld.id]);
    expect(fromNew.statementMarkdown).toBe(fromOld.statementMarkdown);
    expect(await listed(pool)).toMatchObject([{ id: fromOld.id, leaseId: after, leaseIds: [before, after] }]);
  });

  it("takes a base-year stop once, over the twelve months of both leases", async () => {
    const { before, pool } = await renewedMidYear({ leaseType: "modified_gross", camBaseYearStopCents: 100_000 });
    expect((await settle(pool, before)).body.reconciliation).toMatchObject({ recoverableShareCents: 140_000, deltaCents: 140_000 });
  });

  it("two renewals in one year are still one statement, from any of the three leases", async () => {
    const propertyId = await makeProperty();
    const first = await makeLease(propertyId, { endDate: "2026-03-31" });
    const second = await renew(first, { newEndDate: "2026-08-31" });
    const third = await renew(second, { newEndDate: null });
    const pool = await makePool(propertyId);
    await bill(first, ["2026-02-01"], 1_000);
    await bill(second, ["2026-05-01"], 2_000);
    await bill(third, ["2026-11-01"], 4_000);
    for (const id of [first, second, third]) {
      const res = await settle(pool, id, null);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body.reconciliation).toMatchObject({ leaseId: third, recoverableShareCents: 240_000, estimatedBilledCents: 7_000 });
      expect(res.body.reconciliation.statementMarkdown).toContain("2025-07-01 to 2026-03-31; 2026-04-01 to 2026-08-31; 2026-09-01 onwards");
    }
    expect(await saved(pool)).toHaveLength(1);
  });

  it.each([
    ["the share", {}, { camProRataBps: 2_500 }, "from 2026-07-01 the fixed CAM share went from 20% to 25%", true],
    ["the lease type", {}, { leaseType: "gross" }, "from 2026-07-01 the lease type went from NNN to gross", true],
    ["the area the share comes from", { camProRataBps: null, rentableSqft: 2_000 }, { rentableSqft: 2_400 }, "from 2026-07-01 the rentable area went from 2,000 sq ft to 2,400 sq ft", true],
    ["the base-year stop", { leaseType: "modified_gross", camBaseYearStopCents: 100_000 }, { camBaseYearStopCents: 120_000 }, "from 2026-07-01 the base-year stop went from $1,000.00 to $1,200.00", false],
  ] as Array<[string, LeaseValues, Record<string, unknown>, string, boolean]>)(
    "refuses when %s changed at the renewal, and says so from either lease",
    async (_what, was, now, words, splitHelps) => {
      const { before, after, pool } = await renewedMidYear(was);
      await setTerms(after, now);
      for (const id of [before, after]) {
        const res = await settle(pool, id);
        expect(res.status).toBe(400);
        expect(res.body.message).toBe(
          `This lease was renewed during the pool period and its terms are not the same on each lease: ${words}. ` +
          "RangeMeridian doesn't split one period between two sets of terms." +
          (splitHelps ? " If it did change, use a separate pool for each lease's part of the period." : ""),
        );
      }
      expect(await saved(pool)).toEqual([]);
    },
  );

  it("a term written down only on the new lease: says which, and settles once it is on both", async () => {
    const { before, after, pool } = await renewedMidYear({ leaseType: null, camProRataBps: null });
    await setTerms(after, { leaseType: "nnn", camProRataBps: 2_000 });
    const res = await settle(pool, after);
    expect(res.status).toBe(400);
    expect(res.body.message).toContain("the lease type went from not recorded to NNN and from 2026-07-01 the fixed CAM share went from not recorded to 20%");
    expect(res.body.message).toContain("record it on both leases and settle again");
    await setTerms(before, { leaseType: "nnn", camProRataBps: 2_000 });
    expect((await settle(pool, after)).status).toBe(200);
  });

  it("a term the sum never reads can differ: the area behind a fixed share, or a stop on a net lease", async () => {
    const { after, pool } = await renewedMidYear();
    await setTerms(after, { rentableSqft: 9_000, camBaseYearStopCents: 1, pctRentBps: 600, camEstimateMonthlyCents: 5 });
    expect((await settle(pool, after)).body.reconciliation).toMatchObject({ recoverableShareCents: 240_000 });
  });

  it("refuses when the tenant moved to another unit at the renewal", async () => {
    const { before, after, pool } = await renewedMidYear();
    const [unit] = await db.insert(schema.rentalUnits)
      .values({ organizationId: orgs[0], propertyId: (await db.select().from(schema.rentalLeases).where(orm.eq(schema.rentalLeases.id, after)))[0].propertyId, label: "Suite 9" } as never).returning();
    // A lease from before units were kept has none, and that alone refuses nothing.
    expect((await settle(pool, after)).status).toBe(200);
    const [old] = await db.insert(schema.rentalUnits).values({ organizationId: orgs[0], propertyId: unit.propertyId, label: "Suite 1" } as never).returning();
    await db.update(schema.rentalLeases).set({ unitId: old.id, unitLabel: "Suite 1" }).where(orm.eq(schema.rentalLeases.id, before));
    await db.update(schema.rentalLeases).set({ unitId: unit.id, unitLabel: "Suite 9" }).where(orm.eq(schema.rentalLeases.id, after));
    expect((await settle(pool, after)).body.message).toContain("the unit went from Suite 1 to Suite 9");
  });

  it("names the days no lease covers", async () => {
    const propertyId = await makeProperty();
    const before = await makeLease(propertyId, { startDate: "2026-02-01" });
    const after = await renew(before, { newStartDate: "2026-08-01", newEndDate: "2026-11-30" });
    const pool = await makePool(propertyId);
    for (const id of [before, after]) {
      const res = await settle(pool, id);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe(
        "This tenant's leases don't cover the whole pool period 2026-01-01 to 2026-12-31: no lease covers 2026-01-01 to 2026-01-31, 2026-07-01 to 2026-07-31 and 2026-12-01 to 2026-12-31. " +
        "A share for part of a period depends on the lease's proration clause, which RangeMeridian doesn't hold. Use a pool whose period has no days missing.",
      );
    }
    expect(await saved(pool)).toEqual([]);
  });

  it("a year the old lease covers by itself stays that lease's, whatever changed afterwards", async () => {
    const propertyId = await makeProperty();
    const before = await makeLease(propertyId, { startDate: "2025-01-01", endDate: "2026-12-31" });
    const after = await renew(before, { newEndDate: "2028-12-31" });
    await setTerms(after, { camProRataBps: 9_000 });
    const pool = await makePool(propertyId);
    for (const id of [before, after]) {
      const { reconciliation } = (await settle(pool, id)).body;
      expect(reconciliation).toMatchObject({ leaseId: before, recoverableShareCents: 240_000 });
      expect(reconciliation.statementMarkdown).not.toContain("Your leases");
    }
    expect(await saved(pool)).toHaveLength(1);
  });

  describe("leases that are not this tenancy", () => {
    it("another account can't settle it, list it or delete it, and its lease is never joined to ours", async () => {
      const propertyId = await makeProperty();
      const theirs = await makeLease(propertyId, { organizationId: orgs[1], status: "renewed" });
      await bill(theirs, ["2026-02-01"], 99_000, { organizationId: orgs[1] });
      const ours = await makeLease(propertyId, { parentLeaseId: theirs, startDate: "2026-07-01", endDate: null });
      const pool = await makePool(propertyId);
      const alone = await settle(pool, ours);
      expect(alone.status).toBe(400);
      expect(alone.body.message).toContain("This lease runs 2026-07-01 to open-ended, which does not cover the whole pool period");
      expect((await settle(pool, theirs)).status).toBe(404);

      const year = await renewedMidYear();
      expect((await settle(year.pool, year.after, 0, other)).status).toBe(404);
      expect((await settle(year.pool, year.after)).status).toBe(200);
      expect((await as(request(app).get(`/api/cam-pools/${year.pool}/reconciliations`), other)).status).toBe(404);
      expect((await as(request(app).delete(`/api/cam-pools/${year.pool}/reconciliations/${year.before}`), other)).status).toBe(404);
      expect(await saved(year.pool)).toHaveLength(1);
    });

    it("a pointer alone joins nothing: the older lease must have been renewed, and the newer one must have begun", async () => {
      const propertyId = await makeProperty();
      const ended = await makeLease(propertyId, { status: "ended" });
      const next = await makeLease(propertyId, { parentLeaseId: ended, startDate: "2026-07-01", endDate: null });
      const pool = await makePool(propertyId);
      expect((await settle(pool, next)).body.message).toContain("This lease runs 2026-07-01 to open-ended");

      const { before, after, pool: year } = await renewedMidYear();
      await db.update(schema.rentalLeases).set({ status: "draft" }).where(orm.eq(schema.rentalLeases.id, after));
      expect((await settle(year, before)).body.message).toContain("This lease runs 2025-07-01 to 2026-06-30");
      // Ended before its first day: the tenant never took the new term up.
      await db.update(schema.rentalLeases).set({ status: "ended", endDate: "2026-06-15" }).where(orm.eq(schema.rentalLeases.id, after));
      expect((await settle(year, before)).body.message).toContain("This lease runs 2025-07-01 to 2026-06-30");
    });

    it("two leases that both say they renewed it: joins neither, and says why", async () => {
      const { propertyId, before, after, pool } = await renewedMidYear();
      await makeLease(propertyId, { parentLeaseId: before, startDate: "2026-07-01", endDate: null });
      for (const id of [before, after]) {
        const res = await settle(pool, id);
        expect(res.status).toBe(400);
        expect(res.body.message).toContain("More than one lease is recorded as the renewal of the lease that ran 2025-07-01 to 2026-06-30");
      }
      // Months one lease covers by itself never needed joining.
      const half = await makePool(propertyId, { periodStart: "2026-07-01" });
      expect((await settle(half, after)).body.reconciliation).toMatchObject({ leaseId: after });
    });
  });

  describe("settled once", () => {
    it("pressed from both leases at the same moment: both get the one statement", async () => {
      const { before, after, pool } = await renewedMidYear();
      let sent: Promise<request.Response[]> = Promise.resolve([]);
      await whileOpen(holdPool(pool), async (pid) => {
        sent = Promise.all([settle(pool, before), settle(pool, after)].map((r) => r.then((x) => x)));
        await heldUp(pid, 2);
      });
      const [a, b] = await sent;
      expect([a.status, b.status]).toEqual([200, 200]);
      expect(a.body.reconciliation.id).toBe(b.body.reconciliation.id);
      expect(await saved(pool)).toHaveLength(1);
    });

    it("a statement made before the renewal is replaced by the tenancy's, not joined by a second one", async () => {
      const propertyId = await makeProperty();
      const before = await makeLease(propertyId, { endDate: null });
      const pool = await makePool(propertyId);
      expect((await settle(pool, before)).body.reconciliation.leaseId).toBe(before);
      const after = await renew(before, { newStartDate: "2026-10-01" });
      expect(await listed(pool), "shown on both before it is settled again").toMatchObject([{ leaseId: before, leaseIds: [before, after] }]);
      expect((await settle(pool, before)).body.reconciliation.leaseId).toBe(after);
      expect((await saved(pool)).map((r) => r.leaseId)).toEqual([after]);
    });

    it("waits for a statement still being saved under the old lease, then replaces it", async () => {
      const { before, after, pool } = await renewedMidYear();
      let asked: Promise<request.Response | null> = Promise.resolve(null);
      await whileOpen(
        (tx) => tx.insert(schema.camReconciliations).values({ organizationId: orgs[0], poolId: pool, leaseId: before }),
        async (pid) => {
          asked = settle(pool, after).then((r) => r);
          await heldUp(pid, 1);
        },
      );
      expect((await asked)?.status).toBe(200);
      expect((await saved(pool)).map((r) => r.leaseId)).toEqual([after]);
    });

    it("a lease renewed while its statement was being made: nothing is saved, and it says to settle again", async () => {
      const propertyId = await makeProperty();
      const before = await makeLease(propertyId, { endDate: null });
      const pool = await makePool(propertyId);
      let asked: Promise<request.Response | null> = Promise.resolve(null);
      await whileOpen(holdPool(pool), async (pid) => {
        asked = settle(pool, before).then((r) => r);
        await heldUp(pid, 1);
        await renew(before, { newStartDate: "2026-10-01" });
      });
      const res = await asked;
      expect([res?.status, res?.body.message]).toEqual([409, "This lease was renewed while its statement was being made. Nothing was saved. Settle it again."]);
      expect(await saved(pool)).toEqual([]);
    });

    it("the same expenses can't come back in another pool through the other lease", async () => {
      const { propertyId, before, after, pool } = await renewedMidYear();
      const half = await makePool(propertyId, { periodEnd: "2026-06-30" });
      expect((await settle(half, before)).body.reconciliation.leaseId).toBe(before);
      const res = await settle(pool, after);
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/already reconciled in the cam pool for 2026-01-01 to 2026-06-30.*bill the same expense twice/);
      // Its statement can be deleted from the lease that was open.
      expect((await as(request(app).delete(`/api/cam-pools/${half}/reconciliations/${after}`))).status).toBe(200);
      expect((await settle(pool, after)).status).toBe(200);
    });
  });

  it("can be undone from either lease, and then settled again", async () => {
    const { before, after, pool } = await renewedMidYear();
    const undo = (id: string) => as(request(app).delete(`/api/cam-pools/${pool}/reconciliations/${id}`));
    for (const id of [before, after]) {
      expect((await settle(pool, after)).status).toBe(200);
      expect((await as(request(app).delete(`/api/cam-pools/${pool}`))).status, "the statement keeps its pool").toBe(409);
      expect((await undo(id)).status).toBe(200);
      expect(await saved(pool)).toEqual([]);
      expect((await undo(after)).status, "already gone").toBe(404);
    }
    expect((await as(request(app).delete(`/api/cam-pools/${pool}`))).status).toBe(200);
  });

  it("undoing one tenant's statement leaves a neighbour's alone", async () => {
    const { propertyId, before, pool } = await renewedMidYear();
    const neighbour = await makeLease(propertyId, { startDate: "2025-01-01", endDate: null });
    expect((await settle(pool, before)).status).toBe(200);
    expect((await settle(pool, neighbour)).status).toBe(200);
    expect((await as(request(app).delete(`/api/cam-pools/${pool}/reconciliations/${before}`))).status).toBe(200);
    expect((await saved(pool)).map((r) => r.leaseId)).toEqual([neighbour]);
  });

  it("Pax finds the statement from either lease", async () => {
    const { before, after, pool } = await renewedMidYear();
    expect((await settle(pool, after)).status).toBe(200);
    const { paxGetLeaseCamStatus } = await import("../../server/ai/commercialLeaseTools");
    for (const id of [before, after]) {
      const res = await paxGetLeaseCamStatus(orgs[0], id);
      expect(res).toMatchObject({ ok: true, data: { reconciliations: [{ poolId: pool, recoverableShareCents: 240_000 }] } });
    }
  });
});
