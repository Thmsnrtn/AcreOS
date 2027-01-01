/**
 * Once a scheduled rent increase takes effect, every place that says what a
 * lease's rent is gives the increased rent, and the month is the account's own
 * (hunt11 finding 1). The real routes, Pax tools, daily job, forecast and
 * database. SYNTHETIC data.
 *
 * The lease row keeps the rent it started at: billing works each month out from it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("rentAfterAnIncrease.realdb.test.ts");

const H = vi.hoisted(() => ({ events: [] as Array<{ name: string; data: Record<string, unknown> }> }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/workflow-engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/workflow-engine")>()),
  emitRentalEvent: vi.fn((name: string, _org: number, _id: number, data: Record<string, unknown>) => { H.events.push({ name, data }); }),
}));
vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: ((req, res, next) => {
      const id = req.header("x-test-user");
      if (!id) return res.status(401).json({ error: "unauthorized" });
      Object.assign(req, { user: { id, email: `${id}@rent-step.test` } });
      next();
    }) as express.RequestHandler,
  };
});

type Row = Record<string, unknown>;
type PaxLease = { id: string; leaseId: string; monthlyRentCents: number; startingMonthlyRentCents: number };

describe.runIf(realDbAvailable)("the rent after an increase — real routes, real database", () => {
  const tag = `rai${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const owner = `${tag}-owner`;
  let app: express.Express;
  let orgId = 0;
  let otherOrgId = 0;
  let propertyId = 0;
  /** $5,000 from January 2026; $5,500 from January 2027; 10% more from July 2027. Ends 2027-09-30. */
  let stepped = "";
  /** $1,400 and no increases. */
  let flat = "";
  /** Ended 2026-06-30, before its increase to $3,000 in January 2027. */
  let over = "";

  const q = async (text: string): Promise<Row[]> => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    return ((await db.execute(sql.raw(text))) as unknown as { rows: Row[] }).rows;
  };
  const get = async (path: string) => {
    const res = await request(app).get(path).set("x-test-user", owner);
    expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(200);
    return res.body;
  };
  const at = async (instant: string) => {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(Date.parse(instant) - Date.now());
  };
  const listed = async (path: string) =>
    new Map<string, Row>((await get(path)).leases.map((l: { id: string }) => [l.id, l]));

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, teamMembers } = await import("@shared/schema");
    const make = async (slug: string, ownerId: string) => {
      const [o] = await db.insert(organizations).values({ name: slug, slug, ownerId, timezone: "America/Chicago" } as never).returning();
      await db.insert(teamMembers).values({ organizationId: o.id, userId: ownerId, role: "owner", isActive: true } as never);
      return o.id;
    };
    orgId = await make(`${tag}-a`, owner);
    otherOrgId = await make(`${tag}-b`, `${tag}-other`);
    const [p] = await q(
      `INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address, city)
       VALUES (${orgId}, '${tag}', 'Test', 'TX', '0.2', 'owned', '1 Example Ln', 'Austin') RETURNING id`,
    );
    propertyId = Number(p.id);
    const lease = async (label: string, rent: number, start: string, end: string | null, status = "active") => {
      const [u] = await q(`INSERT INTO rental_units (organization_id, property_id, label) VALUES (${orgId}, ${propertyId}, '${label}') RETURNING id`);
      const [l] = await q(
        `INSERT INTO rental_leases (organization_id, property_id, unit_id, unit_label, monthly_rent_cents, state, status, start_date, end_date, is_section_8, hap_portion_cents)
         VALUES (${orgId}, ${propertyId}, '${u.id}', '${label}', ${rent}, 'TX', '${status}', '${start}', ${end ? `'${end}'` : "NULL"}, true, 1000) RETURNING id`,
      );
      return String(l.id);
    };
    stepped = await lease("A", 500_000, "2026-01-01", "2027-09-30");
    flat = await lease("B", 140_000, "2026-01-01", "2027-09-30");
    over = await lease("C", 200_000, "2025-01-01", "2026-06-30", "ended");
    const step = (org: number, leaseId: string, month: string, type: string, amount: number | null, pct: number | null) =>
      q(`INSERT INTO lease_rent_schedule (organization_id, lease_id, effective_month, step_type, amount_cents, pct_bps)
         VALUES (${org}, '${leaseId}', '${month}', '${type}', ${amount}, ${pct})`);
    await step(orgId, stepped, "2027-01-01", "fixed_amount", 550_000, null);
    await step(orgId, stepped, "2027-07-01", "fixed_pct", null, 1000);
    await step(orgId, over, "2027-01-01", "fixed_amount", 300_000, null);
    // A row that says it is another account's is never this account's rent.
    await step(otherOrgId, flat, "2026-02-01", "fixed_amount", 1, null);
    app = express();
    app.use(express.json());
    (await import("../../server/routes-rentals")).registerRentalRoutes(app);
    (await import("../../server/routes-rent-ledger")).registerRentLedgerRoutes(app);
    (await import("../../server/routes-investor-analytics")).registerInvestorAnalyticsRoutes(app);
  }, 120_000);
  afterEach(async () => {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(0);
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    await deleteOrgRows(db, [otherOrgId, orgId]).catch(() => undefined);
    await pool.end();
  }, 120_000);

  // 02:00 UTC on the 1st is still the evening of the 31st in Chicago.
  it.each([
    ["before the increase", "2026-12-15T12:00:00Z", 500_000],
    ["the evening before it, where the account is", "2027-01-01T02:00:00Z", 500_000],
    ["from its first day", "2027-01-01T12:00:00Z", 550_000],
    ["after the second increase, on top of the first", "2027-07-20T12:00:00Z", 605_000],
  ])("%s, every screen and Pax give that month's rent", async (_when, instant, rent) => {
    await at(instant);
    const leases = await listed("/api/leases");
    expect(leases.get(stepped)).toMatchObject({ monthlyRentCents: 500_000, currentRentCents: rent });
    expect(leases.get(flat)).toMatchObject({ monthlyRentCents: 140_000, currentRentCents: 140_000 });
    expect(leases.get(over), "an increase dated after it ended never happened").toMatchObject({ monthlyRentCents: 200_000, currentRentCents: 200_000 });
    expect((await get(`/api/leases/${stepped}/ledger`)).lease).toMatchObject({ monthlyRentCents: 500_000, currentRentCents: rent });
    expect((await listed("/api/rentals/leases/expiring?within=365")).get(stepped)).toMatchObject({ monthlyRentCents: 500_000, currentRentCents: rent });
    expect((await listed("/api/rentals/section-8/recerts-due?within=365")).get(stepped)).toMatchObject({ monthlyRentCents: 500_000, currentRentCents: rent });
    expect((await get(`/api/properties/${propertyId}/analytics`)).analytics.monthlyRentCollectedCents).toBe(rent + 140_000);

    const pax = await import("../../server/ai/buyHoldTools");
    const data = <T>(r: { ok: boolean; data?: unknown }) => { expect(r.ok).toBe(true); return r.data as T; };
    const roll = data<{ units: PaxLease[] }>(await pax.paxGetRentRoll(orgId)).units;
    expect(roll.find((u) => u.leaseId === stepped)?.monthlyRentCents).toBe(rent);
    expect(roll.find((u) => u.leaseId === flat)?.monthlyRentCents).toBe(140_000);
    const told = data<{ leases: PaxLease[] }>(await pax.paxGetRentalLeases(orgId, {})).leases;
    expect(told.find((l) => l.id === stepped)).toMatchObject({ monthlyRentCents: rent, startingMonthlyRentCents: 500_000 });
    expect(told.find((l) => l.id === over)?.monthlyRentCents).toBe(200_000);
    expect(data<{ lease: PaxLease }>(await pax.paxGetLeaseLedger(orgId, stepped)).lease.monthlyRentCents).toBe(rent);
    const { paxGetLeaseAbstract } = await import("../../server/ai/commercialLeaseTools");
    expect(data<{ lease: PaxLease }>(await paxGetLeaseAbstract(orgId, stepped)).lease).toMatchObject({ monthlyRentCents: rent, startingMonthlyRentCents: 500_000 });
  });

  it("a list asks for the increases once, however many leases are on it", async () => {
    await at("2027-02-10T12:00:00Z");
    const { pool } = await import("../../server/db");
    const asked = vi.spyOn(pool, "query");
    await get("/api/leases");
    const texts = asked.mock.calls.map(([first]) => JSON.stringify(first));
    expect(texts.filter((t) => t.includes("rental_leases")).length, "the spy sees this route's queries").toBeGreaterThan(0);
    expect(texts.filter((t) => t.includes("lease_rent_schedule"))).toHaveLength(1);
  });

  it("the forecast steps up in the month the increase takes effect, and agrees with what is billed", async () => {
    await at("2026-11-15T12:00:00Z");
    const { cashFlowForecasterService } = await import("../../server/services/cashFlowForecaster");
    const rows = (await cashFlowForecasterService.projectPropertyIncome(propertyId, orgId, 12)).filter((r) => r.notes?.includes(stepped));
    const forecast = Object.fromEntries(rows.map((r) => [r.month, r.expectedAmount]));
    expect(forecast).toEqual({
      "2026-11": 5000, "2026-12": 5000,
      "2027-01": 5500, "2027-02": 5500, "2027-03": 5500, "2027-04": 5500, "2027-05": 5500, "2027-06": 5500,
      "2027-07": 6050, "2027-08": 6050, "2027-09": 6050,
    });
    const { previewScheduledCharges } = await import("../../server/services/rental/rentChargeGenerator");
    const billed = (await previewScheduledCharges({ organizationId: orgId, leaseId: stepped, throughDate: "2027-09-30" })).leases[0].create;
    expect(Object.fromEntries(billed.filter((c) => c.chargedForMonth >= "2026-11").map((c) => [c.chargedForMonth.slice(0, 7), c.amountCents / 100]))).toEqual(forecast);
  });

  it("the renewal email is told the rent now; if the increases can't be read nothing is sent, and the next run tries again", async () => {
    await at("2027-08-10T12:00:00Z");
    const { runLeaseExpiryScan } = await import("../../server/services/leaseExpiryDetector");
    const { pool } = await import("../../server/db");
    const real = pool.query.bind(pool) as unknown as (...a: unknown[]) => unknown;
    const broken = vi.spyOn(pool, "query").mockImplementation(((...a: unknown[]) =>
      JSON.stringify(a[0]).includes("lease_rent_schedule") ? Promise.reject(new Error("no answer")) : real(...a)) as never);
    const mine = () => H.events.filter((e) => e.data.leaseId === stepped);
    await runLeaseExpiryScan();
    expect(mine()).toEqual([]);
    broken.mockRestore();
    await runLeaseExpiryScan();
    expect(mine().map((e) => [e.name, e.data.currentRent])).toEqual([["lease.renewal_countdown_60d", 6050], ["lease.expiring_60d", 6050]]);
    expect(H.events.filter((e) => e.data.leaseId === flat).map((e) => e.data.currentRent)).toEqual([1400, 1400]);
    await runLeaseExpiryScan();
    expect(mine()).toHaveLength(2);
  });
});
