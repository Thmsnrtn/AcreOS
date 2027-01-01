/**
 * A rent-roll row whose lease has already ended does not land as an ACTIVE
 * lease, and so does not count in occupancy's occupied numerator. The lease
 * status is derived from the row's own dates at import.
 *
 * Founder rulings batch 2026-12-17B item 9 (from the B-1 walk, OBS-1). Before
 * this, every imported row became `status: "active"` whatever its dates said.
 * A lease that ended in 2024 therefore sat in `rental_leases` as active, its
 * tenant was "active", and `GET /api/rent-roll/occupancy` (which counts a unit
 * occupied when it carries an ACTIVE lease) reported the unit as let. A row
 * that stated only a past `leaseEnd` was worse: it was stored starting TODAY,
 * after its own end, and was seeded a full current-month rent charge.
 *
 * The rule, in one place (`leaseHasEnded` in the importer): a lease whose
 * stated end date is BEFORE today has ended. A lease ending today is still in
 * force today. The summary's `endedLeases` disclosure is kept, and it now
 * counts exactly the rows that landed `ended`.
 *
 * Proved end-to-end through the import route AND the real occupancy route,
 * against a real database. The clock is pinned with the platform clock's own
 * simulation hook, so the "already over" boundary does not move with the day
 * the suite runs. SYNTHETIC data only; every run uses its own tagged org.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("rentRollEndedLeaseIsNotOccupied.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/auth")>();
  return { ...original, isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: "test-operator" }; next(); } };
});
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>();
  return { ...original, getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = { id: Number(req.header("x-test-org-id")) }; next(); } };
});
vi.mock("../../server/middleware/roleGuard", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/middleware/roleGuard")>();
  return { ...original, requireRole: () => (_req: any, _res: any, next: any) => next() };
});
vi.mock("../../server/services/eventMeshPublisher", () => ({
  eventMeshPublisher: { publish: async () => undefined },
}));

import express from "express";
import request from "supertest";

/** The pinned "today" every case below is judged against. */
const TODAY = "2027-03-17";

const tag = `rre${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;
let app: express.Express;

const post = (path: string, body: unknown) => request(app).post(path).set("x-test-org-id", String(orgId)).send(body as object);
const get = (path: string) => request(app).get(path).set("x-test-org-id", String(orgId));
const roll = (units: unknown[]) => ({ state: "TX", units });
const row = (over: Record<string, unknown>) => ({ unit: "A", tenantFirst: "Pat", tenantLast: "Sample", rentCents: 120000, ...over });

async function newParcel(suffix: string, over: Record<string, unknown> = {}): Promise<number> {
  const { db } = await import("../../server/db");
  const { properties } = await import("@shared/schema");
  const [p] = await db.insert(properties).values({ organizationId: orgId, apn: `${tag}-${suffix}`, county: "Test", state: "TX", sizeAcres: "0.2", status: "owned", ...over } as never).returning();
  return p.id;
}

interface LeaseFact { unit: string; status: string; start: string; end: string | null; tenant: string; charges: number }

/** Every lease on a parcel with its tenant's status and its seeded charges. */
async function leasesOn(parcel: number): Promise<LeaseFact[]> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = (await db.execute(sql`
    SELECT l.unit_label AS unit, l.status, l.start_date::text AS start, l.end_date::text AS "end",
           t.status AS tenant,
           (SELECT count(*)::int FROM rent_charges c WHERE c.lease_id = l.id) AS charges
    FROM rental_leases l
    JOIN lease_tenants lt ON lt.lease_id = l.id
    JOIN tenants t ON t.id = lt.tenant_id
    WHERE l.property_id = ${parcel}
    ORDER BY l.unit_label, l.created_at
  `)) as unknown as { rows: LeaseFact[] };
  return r.rows;
}

/** The REAL occupancy route's answer for one building. */
async function occupancyOf(parcel: number): Promise<{ rentableUnits: number; occupiedUnits: number }> {
  const res = await get("/api/rent-roll/occupancy");
  expect(res.status).toBe(200);
  const b = (res.body.byProperty as Array<{ propertyId: number; rentableUnits: number; occupiedUnits: number }>)
    .find((p) => p.propertyId === parcel);
  expect(b, `occupancy has no row for parcel ${parcel}`).toBeDefined();
  return { rentableUnits: b!.rentableUnits, occupiedUnits: b!.occupiedUnits };
}

describe.runIf(realDbAvailable)("rent-roll import: a lease that has already ended lands 'ended' and is not occupied — real database", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning();
    orgId = org.id;
    const { registerRentRollImportRoutes } = await import("../../server/routes-rent-roll-import");
    const { registerRentalRoutes } = await import("../../server/routes-rentals");
    app = express();
    app.use(express.json());
    registerRentRollImportRoutes(app);
    registerRentalRoutes(app);
  });

  beforeEach(async () => {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(Date.parse(`${TODAY}T12:00:00Z`) - Date.now());
  });

  afterEach(async () => {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(0);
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

  it("an ended lease lands 'ended' with a 'former' tenant and no charge, and occupancy counts its unit vacant", async () => {
    const parcel = await newParcel("ended-vs-running");
    const res = await post(`/api/parcels/${parcel}/rent-roll/import`, roll([
      row({ unit: "E", leaseStart: "2024-01-01", leaseEnd: "2024-12-31" }),
      row({ unit: "R", tenantFirst: "Lee", leaseStart: "2025-01-01", leaseEnd: "2028-01-31" }),
    ]));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ createdUnits: 2, createdLeases: 2, createdCharges: 1, endedLeases: 1, partialPeriodLeases: 0, futureStartLeases: 0 });
    expect(await leasesOn(parcel)).toEqual([
      { unit: "E", status: "ended", start: "2024-01-01", end: "2024-12-31", tenant: "former", charges: 0 },
      { unit: "R", status: "active", start: "2025-01-01", end: "2028-01-31", tenant: "active", charges: 1 },
    ]);
    // The point of the ruling: two units, ONE occupied, read by the real route.
    expect(await occupancyOf(parcel)).toEqual({ rentableUnits: 2, occupiedUnits: 1 });
  });

  it("a lease that ended earlier THIS month has ended: 'ended', counted as ended (not as a partial period), vacant", async () => {
    const parcel = await newParcel("ended-this-month");
    const res = await post(`/api/parcels/${parcel}/rent-roll/import`, roll([row({ leaseStart: "2025-01-01", leaseEnd: "2027-03-10" })]));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ createdLeases: 1, createdCharges: 0, endedLeases: 1, partialPeriodLeases: 0 });
    expect((await leasesOn(parcel)).map((l) => [l.status, l.tenant])).toEqual([["ended", "former"]]);
    expect(await occupancyOf(parcel)).toEqual({ rentableUnits: 1, occupiedUnits: 0 });
  });

  it("a lease that ends TODAY is still in force today: 'active', occupied, its final period partial", async () => {
    const parcel = await newParcel("ends-today");
    const res = await post(`/api/parcels/${parcel}/rent-roll/import`, roll([row({ leaseStart: "2025-01-01", leaseEnd: TODAY })]));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ createdLeases: 1, createdCharges: 0, endedLeases: 0, partialPeriodLeases: 1 });
    expect((await leasesOn(parcel)).map((l) => [l.status, l.tenant])).toEqual([["active", "active"]]);
    expect(await occupancyOf(parcel)).toEqual({ rentableUnits: 1, occupiedUnits: 1 });
  });

  it("a row stating ONLY a past end is 'ended', never stored starting after it ends, and is seeded no charge", async () => {
    const parcel = await newParcel("end-only");
    const res = await post(`/api/parcels/${parcel}/rent-roll/import`, roll([row({ leaseEnd: "2026-08-31" })]));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ createdLeases: 1, createdCharges: 0, endedLeases: 1 });
    const [lease] = await leasesOn(parcel);
    expect(lease.status).toBe("ended");
    expect(lease.tenant).toBe("former");
    expect(lease.charges).toBe(0);
    // The roll gives no start. It is not invented as today (which would put
    // the start after the end); the only date the roll states is used.
    expect(lease.start <= lease.end!).toBe(true);
    expect(lease.start).toBe("2026-08-31");
    expect(await occupancyOf(parcel)).toEqual({ rentableUnits: 1, occupiedUnits: 0 });
  });

  it("a row stating only a FUTURE end is a sitting tenancy: 'active', starts today, occupied", async () => {
    const parcel = await newParcel("end-only-future");
    const res = await post(`/api/parcels/${parcel}/rent-roll/import`, roll([row({ leaseEnd: "2027-08-31" })]));
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ createdLeases: 1, endedLeases: 0 });
    const [lease] = await leasesOn(parcel);
    expect([lease.status, lease.tenant, lease.start]).toEqual(["active", "active", TODAY]);
    expect(await occupancyOf(parcel)).toEqual({ rentableUnits: 1, occupiedUnits: 1 });
  });

  it("re-importing the same roll adds no second ended lease or tenant: an identical ended tenancy is the same tenancy", async () => {
    const parcel = await newParcel("reimport");
    const body = roll([
      row({ unit: "E", leaseStart: "2024-01-01", leaseEnd: "2024-12-31" }),
      row({ unit: "R", tenantFirst: "Lee", leaseStart: "2025-01-01", leaseEnd: "2028-01-31" }),
    ]);
    expect((await post(`/api/parcels/${parcel}/rent-roll/import`, body)).status).toBe(201);
    const again = await post(`/api/parcels/${parcel}/rent-roll/import`, body);
    expect(again.status).toBe(201);
    expect(again.body).toMatchObject({ createdTenants: 0, createdLeases: 0, existingLeases: 2, createdCharges: 0, endedLeases: 0 });
    expect((await leasesOn(parcel)).map((l) => [l.unit, l.status])).toEqual([["E", "ended"], ["R", "active"]]);
    expect(await occupancyOf(parcel)).toEqual({ rentableUnits: 2, occupiedUnits: 1 });
  });

  it("names every row it leaves out, by number, unit and reason, and the preview names the same ones first", async () => {
    const parcel = await newParcel("left-out");
    const old = row({ unit: "E", leaseStart: "2024-01-01", leaseEnd: "2024-12-31" });
    expect((await post(`/api/parcels/${parcel}/rent-roll/import`, roll([old, row({ unit: "R", tenantFirst: "Lee" })]))).status).toBe(201);
    const next = roll([
      row({ unit: "N", tenantFirst: "Ann" }),
      row({ unit: " R ", tenantFirst: "Lee" }),
      { unit: "V", rentCents: 90000, isVacant: true },
      { unit: "X", rentCents: 90000 },
      old,
      row({ unit: "N", tenantFirst: "Twice" }),
      row({ unit: "E", tenantFirst: "New", leaseStart: "2025-01-01" }),
    ]);
    const has = "the unit already has a lease, so this row is left alone.";
    const expected = [
      { row: 2, unit: "R", reason: "unit_has_lease", message: has },
      { row: 4, unit: "X", reason: "no_tenant_identity", message: "there is no tenant name, so the unit is saved with no lease." },
      { row: 5, unit: "E", reason: "lease_recorded", message: "this ended lease is already recorded, so this row is left alone." },
      { row: 6, unit: "N", reason: "unit_has_lease", message: has },
    ];
    const before = (await leasesOn(parcel)).length;
    const preview = await post(`/api/parcels/${parcel}/rent-roll/preview`, next);
    expect(preview.status).toBe(200);
    expect(await leasesOn(parcel), "the preview saves nothing").toHaveLength(before);
    const done = await post(`/api/parcels/${parcel}/rent-roll/import`, next);
    expect(done.status).toBe(201);
    expect(done.body.rowsLeftOut).toEqual(preview.body.rowsLeftOut);
    expect(done.body.rowsLeftOut).toEqual(expected);
    expect(done.body).toMatchObject({ createdLeases: 2, skippedRowCount: 1 });
  });

  // 2026-12-28: an imported lease starts out active, so it never met the
  // lead-paint gate a lease entered by hand has to pass, and nothing said so.
  it("says which imported leases still need the lead-paint disclosure, without blocking any", async () => {
    const rows = roll([
      row({ unit: "E", leaseStart: "2024-01-01", leaseEnd: "2024-12-31" }),
      row({ unit: "R", tenantFirst: "Lee", leaseStart: "2025-01-01", leaseEnd: "2028-01-31" }),
      row({ unit: "S", tenantFirst: "Ann", leaseStart: "2025-01-01" }),
    ]);
    const old = await newParcel("built-1960", { yearBuilt: 1960 });
    const res = await post(`/api/parcels/${old}/rent-roll/import`, rows);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ createdLeases: 3, leadPaint: { status: "needed" } });
    expect(res.body.leadPaint.leases.map((l: { unit: string }) => l.unit), "the ended one needs nothing now").toEqual(["R", "S"]);
    expect((await leasesOn(old)).map((l) => l.status)).toEqual(["ended", "active", "active"]);

    // The Leases page reads the same thing off the list, until it is confirmed.
    const { leaseId } = res.body.leadPaint.leases[0];
    const listed = async () => (await get("/api/leases")).body.leases.find((l: { id: string }) => l.id === leaseId);
    expect((await listed()).leadPaintDisclosureAttachedAt).toBeNull();
    const confirmed = await request(app).patch(`/api/leases/${leaseId}`).set("x-test-org-id", String(orgId)).send({ leadPaintDisclosureConfirmed: true });
    expect(confirmed.status).toBe(200);
    expect((await listed()).leadPaintDisclosureAttachedAt).toBeTruthy();

    const flagged = await newParcel("flagged", { requiresLeadPaintDisclosure: true });
    expect((await post(`/api/parcels/${flagged}/rent-roll/import`, rows)).body.leadPaint.status).toBe("needed");
    const unknown = await newParcel("no-year");
    expect((await post(`/api/parcels/${unknown}/rent-roll/import`, rows)).body.leadPaint).toMatchObject({ status: "unchecked" });
    const recent = await newParcel("built-1990", { yearBuilt: 1990 });
    expect((await post(`/api/parcels/${recent}/rent-roll/import`, rows)).body.leadPaint).toBeNull();
    const onlyEnded = await newParcel("only-ended", { yearBuilt: 1960 });
    expect((await post(`/api/parcels/${onlyEnded}/rent-roll/import`, roll([row({ leaseStart: "2024-01-01", leaseEnd: "2024-12-31" })]))).body.leadPaint).toBeNull();
  });
});
