/**
 * The rent-roll import refuses a lease date that is not a day, refuses a
 * lease that ends before it starts, and seeds a current-month charge only
 * for a period the lease owes in full. Run against a REAL database built
 * from this repository, through the route handlers themselves (only
 * authentication is stubbed).
 *
 * Found by the buy-and-hold journey rehearsal (PR #1221, leg
 * `rent-roll-malformed`), the first walk ever to reach this route:
 *
 *   1. `leaseEnd: "2027-02-30"` (or "next year") reached the `date` column
 *      and came back 500 INTERNAL_ERROR. Nothing was written, but the caller
 *      was told the server failed rather than which field to fix.
 *   2. `leaseStart: "2027-06-01", leaseEnd: "2026-01-01"` returned 201 and
 *      stored an ACTIVE lease ending before it starts, plus a current-month
 *      rent charge for a tenancy months in the future.
 *   3. Every imported lease with a stated start got a FULL current-month
 *      charge due on the 1st — including a lease that started on the 15th.
 *      The platform's charge generator does not generate partial periods
 *      (proration is a lease term AcreOS does not hold), and the founder
 *      ruling of 2026-12-08 — no-partial-periods stands — aligns the import
 *      to the generator: a stated lease is seeded a charge only when the
 *      planner (`planRentCharges`) plans the current month for it.
 *
 * Each refusal is checked to write NOTHING, and each acceptance is checked
 * against the rows it wrote, so a guard that refused everything, or one
 * that stopped matching, fails here.
 *
 * SYNTHETIC data only; every run uses its own tagged org.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("rentRollImportDates.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/auth")>();
  return { ...original, isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: "test-operator" }; next(); } };
});
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>();
  return { ...original, getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = { id: Number(req.header("x-test-org-id")) }; next(); } };
});

import express from "express";
import request from "supertest";

const tag = `rrd${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;
let app: express.Express;

async function newParcel(suffix: string): Promise<number> {
  const { db } = await import("../../server/db");
  const { properties } = await import("@shared/schema");
  const [p] = await db.insert(properties).values({ organizationId: orgId, apn: `${tag}-${suffix}`, county: "Test", state: "TX", sizeAcres: "0.2", status: "owned" } as never).returning();
  return p.id;
}

async function count(table: string, where: string): Promise<number> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = (await db.execute(sql.raw(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`))) as unknown as { rows: Array<{ n: number }> };
  return Number(r.rows[0].n);
}

/** Total rent charges seeded across every lease on a parcel. */
async function chargesOn(parcel: number): Promise<number> {
  return count("rent_charges", `lease_id IN (SELECT id FROM rental_leases WHERE property_id = ${parcel})`);
}

const post = (path: string, body: unknown) => request(app).post(path).set("x-test-org-id", String(orgId)).send(body as object);
const roll = (units: unknown[]) => ({ state: "TX", units });
const row = (over: Record<string, unknown>) => ({ unit: "A", tenantFirst: "Pat", tenantLast: "Sample", rentCents: 120000, ...over });

/** The paths a 422 names, as `units.0.leaseEnd`. */
function namedPaths(body: any): string[] {
  const details = Array.isArray(body?.details) ? body.details : [];
  return details.map((d: { path?: unknown[] }) => (d.path ?? []).join("."));
}

/** YYYY-MM-DD for `day` of the month `ahead` months from now (UTC). */
function monthDayAhead(day: number, ahead: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + ahead, day)).toISOString().slice(0, 10);
}

/** The first day of the month `ahead` months from now, as YYYY-MM-DD (UTC). */
function monthStartAhead(ahead: number): string {
  return monthDayAhead(1, ahead);
}

describe.runIf(realDbAvailable)("rent-roll import: lease dates are days, in order, and a charge is seeded only for a full current period — real database", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning();
    orgId = org.id;
    const { registerRentRollImportRoutes } = await import("../../server/routes-rent-roll-import");
    app = express();
    app.use(express.json());
    registerRentRollImportRoutes(app);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    for (const t of ["rent_charges", "lease_tenants", "rental_leases", "rental_units", "tenants", "properties"]) {
      await db.execute(sql.raw("DELETE FROM " + t + " WHERE organization_id = " + orgId)).catch(() => undefined);
    }
    await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}`).catch(() => undefined);
    await pool.end();
  });

  it.each([
    ["an impossible day", { leaseEnd: "2027-02-30" }, "units.0.leaseEnd"],
    ["words, not a date", { leaseEnd: "next year" }, "units.0.leaseEnd"],
    ["an impossible start", { leaseStart: "2026-13-01" }, "units.0.leaseStart"],
    ["a start after the end", { leaseStart: "2027-06-01", leaseEnd: "2026-01-01" }, "units.0.leaseEnd"],
  ])("refuses %s with a 422 naming the field, and writes nothing", async (_label, dates, path) => {
    const parcel = await newParcel(`bad-${path}-${Object.values(dates).join("")}`);
    const res = await post(`/api/parcels/${parcel}/rent-roll/import`, roll([row(dates)]));
    expect(res.status).toBe(422);
    expect(namedPaths(res.body)).toContain(path);
    expect(await count("rental_units", `property_id = ${parcel}`)).toBe(0);
    expect(await count("rental_leases", `property_id = ${parcel}`)).toBe(0);
    expect(await count("tenants", `organization_id = ${orgId} AND first_name = 'Pat'`)).toBe(0);

    // The preview reads the same schema, so it refuses the same row.
    const preview = await post(`/api/parcels/${parcel}/rent-roll/preview`, roll([row(dates)]));
    expect(preview.status).toBe(422);
    expect(namedPaths(preview.body)).toContain(path);
  });

  it("reads a blank date cell as no date: the lease starts today, has no end, and its current month is seeded", async () => {
    const parcel = await newParcel("blank");
    const res = await post(`/api/parcels/${parcel}/rent-roll/import`, roll([row({ leaseStart: "", leaseEnd: "  " })]));
    expect(res.status).toBe(201);
    // No stated start: a sitting tenancy with no schedule on the roll. Its
    // current month is a full period of a lease already running, so the
    // current-month charge is seeded exactly as before this change.
    expect(res.body).toMatchObject({ createdLeases: 1, createdCharges: 1, partialPeriodLeases: 0 });
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const r = (await db.execute(sql`SELECT start_date::text AS s, end_date::text AS e FROM rental_leases WHERE property_id = ${parcel}`)) as unknown as { rows: Array<{ s: string; e: string | null }> };
    expect(r.rows).toEqual([{ s: new Date().toISOString().slice(0, 10), e: null }]);
  });

  it("stores the stated dates when both are real and in order, and seeds this month's charge for a lease already running", async () => {
    const parcel = await newParcel("running");
    const res = await post(`/api/parcels/${parcel}/rent-roll/import`, roll([row({ leaseStart: "2025-03-01", leaseEnd: "2027-02-28" })]));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ createdLeases: 1, createdCharges: 1, futureStartLeases: 0, partialPeriodLeases: 0, endedLeases: 0 });
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const r = (await db.execute(sql`SELECT l.start_date::text AS s, l.end_date::text AS e, (SELECT count(*)::int FROM rent_charges c WHERE c.lease_id = l.id) AS charges FROM rental_leases l WHERE l.property_id = ${parcel}`)) as unknown as { rows: Array<{ s: string; e: string; charges: number }> };
    expect(r.rows).toEqual([{ s: "2025-03-01", e: "2027-02-28", charges: 1 }]);
  });

  it("does not seed a charge for a lease that starts in a later month, and says so", async () => {
    const parcel = await newParcel("future");
    const start = monthStartAhead(2);
    const res = await post(`/api/parcels/${parcel}/rent-roll/import`, roll([
      row({ unit: "F", leaseStart: start }),
      row({ unit: "N", tenantFirst: "Lee", leaseStart: "2025-01-01" }),
    ]));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ createdLeases: 2, createdCharges: 1, futureStartLeases: 1 });
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const r = (await db.execute(sql`SELECT l.unit_label AS unit, (SELECT count(*)::int FROM rent_charges c WHERE c.lease_id = l.id) AS charges FROM rental_leases l WHERE l.property_id = ${parcel} ORDER BY l.unit_label`)) as unknown as { rows: Array<{ unit: string; charges: number }> };
    expect(r.rows).toEqual([{ unit: "F", charges: 0 }, { unit: "N", charges: 1 }]);
  });

  it("seeds no charge for a lease that starts mid-month this month: the first period is partial, and the planner's rule governs", async () => {
    const parcel = await newParcel("partial-first");
    const res = await post(`/api/parcels/${parcel}/rent-roll/import`, roll([row({ leaseStart: monthDayAhead(15, 0) })]));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ createdLeases: 1, createdCharges: 0, partialPeriodLeases: 1, futureStartLeases: 0 });
    expect(await chargesOn(parcel)).toBe(0);
  });

  it("seeds the charge for a lease that starts on the 1st of this month: its first period is full", async () => {
    const parcel = await newParcel("full-first");
    const res = await post(`/api/parcels/${parcel}/rent-roll/import`, roll([row({ leaseStart: monthDayAhead(1, 0) })]));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ createdLeases: 1, createdCharges: 1, partialPeriodLeases: 0 });
    expect(await chargesOn(parcel)).toBe(1);
  });

  it("seeds no charge for a lease that ends later this month: the final period is partial", async () => {
    // Pinned clock. This case used to end the lease on the 10th of the
    // current month, which made its meaning depend on the day the suite ran:
    // after the 10th that lease has ENDED, and since founder rulings batch
    // 2026-12-17B item 9 an ended lease lands `ended` and counts in
    // endedLeases (rentRollEndedLeaseIsNotOccupied.realdb.test.ts). The
    // invariant pinned here is the partial FINAL period of a lease still in
    // force, so "today" is fixed before the end date.
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(Date.parse("2027-03-05T12:00:00Z") - Date.now());
    try {
      const parcel = await newParcel("partial-final");
      const res = await post(`/api/parcels/${parcel}/rent-roll/import`, roll([row({ leaseStart: "2025-01-01", leaseEnd: "2027-03-20" })]));
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ createdLeases: 1, createdCharges: 0, partialPeriodLeases: 1, endedLeases: 0 });
      expect(await chargesOn(parcel)).toBe(0);
    } finally {
      setSimulatedClockOffset(0);
    }
  });

  it("seeds no charge for a lease that has already ended, and counts it separately", async () => {
    const parcel = await newParcel("ended");
    const res = await post(`/api/parcels/${parcel}/rent-roll/import`, roll([row({ leaseStart: "2024-01-01", leaseEnd: "2024-12-31" })]));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ createdLeases: 1, createdCharges: 0, endedLeases: 1, partialPeriodLeases: 0, futureStartLeases: 0 });
    expect(await chargesOn(parcel)).toBe(0);
  });

  it("seeds this month's charge for a lease that started mid-month LAST month: that partial period is behind it, this month is full", async () => {
    const parcel = await newParcel("past-partial");
    const res = await post(`/api/parcels/${parcel}/rent-roll/import`, roll([row({ leaseStart: monthDayAhead(15, -1) })]));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ createdLeases: 1, createdCharges: 1, partialPeriodLeases: 0 });
    expect(await chargesOn(parcel)).toBe(1);
  });

  it("a month the seller already collected is kept as nothing owed: not charged, not posted by the daily job, and chargeable again for one tenant", async () => {
    const { db } = await import("../../server/db");
    const { rentCharges, rentalLeases } = await import("@shared/schema");
    const { and, eq } = await import("drizzle-orm");
    const { previewScheduledCharges } = await import("../../server/services/rental/rentChargeGenerator");
    const { chargeVoidedMonthAgain } = await import("../../server/services/rental/chargeCorrections");
    const parcel = await newParcel("already-paid");
    const res = await post(`/api/parcels/${parcel}/rent-roll/import`, {
      ...roll([
        row({ unit: "P", leaseStart: "2025-03-01", leaseEnd: "2099-02-28", securityDepositCents: 150000 }),
        row({ unit: "Q", tenantFirst: "Lee" }),
        row({ unit: "R", tenantFirst: "Kim", leaseStart: monthStartAhead(2) }),
      ]),
      currentMonthRent: "already_paid",
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ createdLeases: 3, createdCharges: 0, monthAlreadyPaidLeases: 2, futureStartLeases: 1 });

    const rows = await db.select({ unit: rentalLeases.unitLabel, leaseId: rentalLeases.id, charge: rentCharges })
      .from(rentCharges).innerJoin(rentalLeases, eq(rentalLeases.id, rentCharges.leaseId))
      .where(and(eq(rentalLeases.propertyId, parcel), eq(rentCharges.organizationId, orgId))).orderBy(rentalLeases.unitLabel);
    expect(rows.map((r) => r.unit)).toEqual(["P", "Q"]);
    for (const { charge } of rows) {
      expect(charge).toMatchObject({
        chargedForMonth: monthStartAhead(0), amountCents: 0, balanceCents: 0, paidCents: 0, legalPosture: "ok",
        voidedBy: "test-operator", voidReason: "Already paid when this rent roll was imported.", voidedAmountCents: 120000,
      });
      expect(charge.voidedAt).toBeInstanceOf(Date);
    }
    const due = async (throughDate: string) =>
      (await previewScheduledCharges({ organizationId: orgId, throughDate, leaseId: rows[0].leaseId, fromTrackedMonth: true })).leases.flatMap((l) => l.create.map((c) => c.chargedForMonth));
    expect(await due(monthDayAhead(28, 0))).toEqual([]);
    expect(await due(monthStartAhead(1))).toEqual([monthStartAhead(1)]);

    const again = await db.transaction((tx) => chargeVoidedMonthAgain(tx, { organizationId: orgId, chargeId: rows[1].charge.id, amountCents: 120000, timeZone: null }));
    expect(again.charge).toMatchObject({ amountCents: 120000, balanceCents: 120000, voidedAt: null });
  });
});
