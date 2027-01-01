/**
 * Percentage rent and CAM pools through their real routes, on a real database:
 * sales are never counted twice, a wrong report or pool can be taken back, and
 * neither can be once something was made from it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("commercialMistakesCanBeUndone.realdb.test.ts");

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

describe.runIf(realDbAvailable)("commercial records that were entered wrongly", () => {
  const tag = `cmu${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const mine = `${tag}-mine`;
  const other = `${tag}-other`;
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  const orgs: number[] = [];
  let orgId = 0;
  let propertyId = 0;

  const as = (r: request.Test, who = mine) => r.set("x-test-user", who);
  const makeLease = async () => {
    const [lease] = await db
      .insert(schema.rentalLeases)
      .values({ organizationId: orgId, propertyId, startDate: "2025-01-01", monthlyRentCents: 500_000, state: "TX", status: "active", leaseType: "nnn", camProRataBps: 2_000, pctRentBps: 600, pctRentBreakpointType: "natural" } as never)
      .returning();
    return lease.id;
  };
  const report = (id: string, periodStart: string, periodEnd: string, grossSalesCents: number) =>
    as(request(app).post(`/api/leases/${id}/sales-reports`)).send({ periodStart, periodEnd, grossSalesCents });
  const reports = async (id: string) =>
    (await as(request(app).get(`/api/leases/${id}/sales-reports`))).body.salesReports.map((r: { periodStart: string; periodEnd: string; grossSalesCents: number }) => [r.periodStart, r.periodEnd, r.grossSalesCents]);
  const compute = (id: string, periodStart: string, periodEnd: string) =>
    as(request(app).post(`/api/leases/${id}/percentage-rent/compute`)).send({ periodStart, periodEnd });

  beforeAll(async () => {
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-rent-ledger")).registerRentLedgerRoutes(app);
    for (const who of [mine, other]) {
      const [org] = await db.insert(schema.organizations).values({ name: who, slug: who, ownerId: who } as never).returning();
      await db.insert(schema.teamMembers).values({ organizationId: org.id, userId: who, role: "owner", isActive: true } as never);
      orgs.push(org.id);
    }
    [orgId] = orgs;
    const [property] = await db.insert(schema.properties).values({ organizationId: orgId, apn: tag, county: "X", state: "TX", sizeAcres: "1" } as never).returning();
    propertyId = property.id;
    await db.insert(schema.propertyExpenses).values([
      { organizationId: orgId, propertyId, category: "repairs", amountCents: 1_000_000, incurredOn: "2026-03-10", isOperating: true },
      { organizationId: orgId, propertyId, category: "insurance", amountCents: 400_000, incurredOn: "2026-03-10", isOperating: true },
      { organizationId: orgId, propertyId, category: "repairs", amountCents: 70_000, incurredOn: "2025-12-31", isOperating: true },
    ] as never);
  }, 180_000);

  afterAll(async () => {
    if (orgs.length) await deleteOrgRows(db, orgs).catch(() => undefined);
  }, 180_000);

  describe("sales reports", () => {
    it("refuses a report that shares days with another, and names it; the same period again corrects it", async () => {
      const id = await makeLease();
      expect((await report(id, "2026-01-01", "2026-03-31", 40_000_000)).status).toBe(200);
      const year = await report(id, "2026-01-01", "2026-12-31", 160_000_000);
      expect(year.status).toBe(409);
      expect(year.body.message).toContain("Sales for 2026-01-01 to 2026-03-31 are already recorded");
      // One shared day is enough; the day after is not.
      expect((await report(id, "2026-03-31", "2026-06-30", 1)).status).toBe(409);
      expect((await report(id, "2026-04-01", "2026-06-30", 30_000_000)).status).toBe(200);
      expect((await report(id, "2026-01-01", "2026-03-31", 41_000_000)).status).toBe(200);
      expect(await reports(id)).toEqual([["2026-04-01", "2026-06-30", 30_000_000], ["2026-01-01", "2026-03-31", 41_000_000]]);
    });

    it("two overlapping reports sent at the same moment: one is recorded", async () => {
      const id = await makeLease();
      const sent = await Promise.all([report(id, "2026-01-01", "2026-06-30", 1), report(id, "2026-04-01", "2026-09-30", 2)]);
      expect(sent.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await reports(id)).toHaveLength(1);
    });

    it("Pax is refused the same way, through the same rule", async () => {
      const id = await makeLease();
      await report(id, "2026-01-01", "2026-03-31", 40_000_000);
      const { paxRecordTenantSalesReport } = await import("../../server/ai/commercialLeaseTools");
      const refused = await paxRecordTenantSalesReport(orgId, mine, { lease_id: id, period_start: "2026-02-01", period_end: "2026-02-28", gross_sales_cents: 5 });
      expect(refused).toMatchObject({ ok: false, refusal: { why: expect.stringContaining("2026-01-01 to 2026-03-31") } });
      expect(await reports(id)).toHaveLength(1);
    });

    it("says which reports were counted, and which were left out for crossing the period's edge", async () => {
      const id = await makeLease();
      await report(id, "2026-01-01", "2026-06-30", 60_000_000);
      await report(id, "2026-07-01", "2027-01-31", 70_000_000);
      const res = await compute(id, "2026-01-01", "2026-12-31");
      expect(res.status).toBe(200);
      expect(res.body.percentageRent.reportedGrossSalesCents).toBe(60_000_000);
      expect(res.body.reportsCounted).toMatchObject([{ periodStart: "2026-01-01", periodEnd: "2026-06-30", grossSalesCents: 60_000_000 }]);
      expect(res.body.reportsLeftOut).toMatchObject([{ periodStart: "2026-07-01", periodEnd: "2027-01-31" }]);
    });

    it("gives no amount while reports saved before this rule overlap, until one is removed", async () => {
      const id = await makeLease();
      await db.insert(schema.commercialSalesReports).values([
        { organizationId: orgId, leaseId: id, periodStart: "2026-01-01", periodEnd: "2026-03-31", grossSalesCents: 40_000_000 },
        { organizationId: orgId, leaseId: id, periodStart: "2026-01-01", periodEnd: "2026-12-31", grossSalesCents: 160_000_000 },
      ]);
      const res = await compute(id, "2026-01-01", "2026-12-31");
      expect(res.status).toBe(409);
      expect(res.body).not.toHaveProperty("percentageRent");
      expect(res.body.message).toMatch(/2026-01-01 to (2026-03-31 and 2026-01-01 to 2026-12-31|2026-12-31 and 2026-01-01 to 2026-03-31) overlap/);
      // A figure can still be corrected while the two overlap.
      expect((await report(id, "2026-01-01", "2026-12-31", 150_000_000)).status).toBe(200);
      const [quarter] = await db.select().from(schema.commercialSalesReports)
        .where(orm.and(orm.eq(schema.commercialSalesReports.leaseId, id), orm.eq(schema.commercialSalesReports.periodEnd, "2026-03-31")));
      expect((await as(request(app).delete(`/api/leases/${id}/sales-reports/${quarter.id}`))).status).toBe(200);
      expect((await compute(id, "2026-01-01", "2026-12-31")).body.percentageRent.reportedGrossSalesCents).toBe(150_000_000);
    });

    it("keeps a report percentage rent was charged from, until that charge is voided", async () => {
      const id = await makeLease();
      const { body } = await report(id, "2026-01-15", "2026-03-31", 40_000_000);
      const remove = () => as(request(app).delete(`/api/leases/${id}/sales-reports/${body.salesReport.id}`));
      const [charge] = await db.insert(schema.rentCharges).values({ organizationId: orgId, leaseId: id, chargedForMonth: "2026-01-01", dueDate: "2026-01-01", chargeType: "percentage_rent", amountCents: 100, balanceCents: 100 } as never).returning();
      const kept = await remove();
      expect(kept.status).toBe(409);
      expect(kept.body.message).toMatch(/already charged for 2026-01.*Void that charge/);
      expect((await as(request(app).post(`/api/rent-charges/${charge.id}/void`)).send({ reason: "worked out from the wrong sales" })).status).toBe(200);
      expect((await remove()).status).toBe(200);
      expect(await reports(id)).toEqual([]);
      expect((await remove()).status, "already gone").toBe(404);
    });

    it("another account cannot remove it, and it is not found under another lease", async () => {
      const id = await makeLease();
      const { body } = await report(id, "2026-01-01", "2026-03-31", 1);
      expect((await as(request(app).delete(`/api/leases/${id}/sales-reports/${body.salesReport.id}`), other)).status).toBe(404);
      expect((await as(request(app).delete(`/api/leases/${await makeLease()}/sales-reports/${body.salesReport.id}`))).status).toBe(404);
      expect(await reports(id)).toHaveLength(1);
    });
  });

  describe("CAM pools", () => {
    const pools = `/api/properties/`;
    let year = 2030;
    const pool = (over: Record<string, unknown> = {}) =>
      as(request(app).post(`${pools}${propertyId}/cam-pools`)).send({ poolKind: "cam", periodStart: "2026-01-01", periodEnd: "2026-12-31", recoverableCategories: ["repairs"], ...over });
    const costs = (query: string, who = mine) => as(request(app).get(`${pools}${propertyId}/cam-pools/recorded-costs?${query}`), who);

    it("shows the recorded costs a pool starts from: its categories, its period, its own account", async () => {
      expect((await costs("from=2026-01-01&to=2026-12-31&categories=repairs")).body).toEqual({ poolActualCents: 1_000_000 });
      expect((await costs("from=2026-01-01&to=2026-12-31&categories=repairs,insurance")).body).toEqual({ poolActualCents: 1_400_000 });
      expect((await costs("from=2027-01-01&to=2027-12-31&categories=repairs")).body).toEqual({ poolActualCents: 0 });
      expect((await costs("from=2026-01-01&to=2026-12-31&categories=yachts")).status).toBe(422);
      expect((await costs("from=2026-01-01&to=2026-12-31&categories=repairs", other)).status).toBe(404);
    });

    it("asks about a gross-up that reads like an occupancy, and saves it once it is confirmed", async () => {
      const over = { periodStart: `${++year}-01-01`, periodEnd: `${year}-12-31`, grossUpPct: 95 };
      const asked = await pool(over);
      expect(asked.status).toBe(400);
      expect(asked.body.message).toContain("adds 95% on top of the costs, so $1,000 becomes $1,950");
      const saved = await pool({ ...over, grossUpConfirmed: true });
      expect(saved.status).toBe(200);
      expect(Number(saved.body.pool.grossUpPct), "stored as it always was").toBe(95);
      expect((await pool({ periodStart: `${++year}-01-01`, periodEnd: `${year}-12-31`, grossUpPct: 18.75 })).status).toBe(200);
    });

    it("a statement keeps its pool; delete the statement, and the pool can go", async () => {
      const id = await makeLease();
      const made = (await pool({ grossUpPct: 5 })).body.pool;
      const remove = (who = mine) => as(request(app).delete(`/api/cam-pools/${made.id}`), who);
      const statement = await as(request(app).post(`/api/cam-pools/${made.id}/reconciliations/generate`)).send({ leaseId: id, estimatedBilledCents: 0 });
      // $10,000 of repairs, plus 5%, at a 20% share: what this pool always came to.
      expect(statement.body.reconciliation).toMatchObject({ poolActualCents: 1_000_000, recoverableShareCents: 210_000 });
      expect((await remove(other)).status).toBe(404);
      const kept = await remove();
      expect(kept.status).toBe(409);
      expect(kept.body.message).toMatch(/a statement was made from it: .*delete its statement for this pool first/);
      expect(kept.body.details.leaseIds).toEqual([id]);

      const removeStatement = (who = mine) => as(request(app).delete(`/api/cam-pools/${made.id}/reconciliations/${id}`), who);
      expect((await removeStatement(other)).status).toBe(404);
      expect((await removeStatement()).status).toBe(200);
      expect((await remove()).status).toBe(200);
      expect((await remove()).status, "already gone").toBe(404);
      const left = await db.select().from(schema.propertyExpenses).where(orm.eq(schema.propertyExpenses.organizationId, orgId));
      expect(left, "the expenses stay").toHaveLength(3);
    });
  });
});
