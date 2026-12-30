/**
 * Rental inspections and the day the deposit deadline runs from, through the
 * real routes on a real database. SYNTHETIC data; only photo storage is stood in.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("inspectionRecords.realdb.test.ts");

const store = vi.hoisted(() => ({ on: true, failFrom: Infinity, kept: [] as Array<{ org: number; key: string; type?: string }> }));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/auth")>();
  return { ...original, isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: "test-operator" }; next(); } };
});
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>();
  return { ...original, getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = { id: Number(req.header("x-test-org-id")) }; next(); } };
});
vi.mock("../../server/services/photoStorage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/photoStorage")>()),
  photoStorageAvailable: () => store.on,
  persistPhotoBytes: async (org: number, key: string, _bytes: Buffer, type?: string) => {
    if (store.kept.length >= store.failFrom) throw new Error("bucket down");
    store.kept.push({ org, key, type });
    return `s3://bucket/org/${org}/${key}`;
  },
}));
vi.mock("../../server/services/documentStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/documentStore")>()),
  signedOrgObjectUrl: async (org: number, ref: string) => `https://signed.example.com/${org}/${ref.split("/").pop()}`,
}));

import express from "express";
import request from "supertest";

const tag = `insp${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
// The upload check rewrites a JPEG without its hidden location data, so this one is well formed.
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00, 0x04, 1, 2, 0xff, 0xda, 0x00, 0x04, 1, 2, 9, 9, 0xff, 0xd9]);
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
let orgId = 0;
let otherOrgId = 0;
let app: express.Express;

type Row = Record<string, unknown>;
async function q(text: string): Promise<Row[]> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  return ((await db.execute(sql.raw(text))) as unknown as { rows: Row[] }).rows;
}
const send = (method: "post" | "get" | "patch", path: string, body?: object, org = orgId) =>
  request(app)[method](path).set("x-test-org-id", String(org)).send(body);
async function setNow(iso: string) {
  const { setSimulatedClockOffset } = await import("../../server/utils/clock");
  setSimulatedClockOffset(Date.parse(iso) - Date.now());
}

let n = 0;
/** An active Texas lease 2027-01-01 to 2027-02-28 with $1,500 held, on 2027-03-20 unless said. */
async function rental(over: Record<string, unknown> = {}) {
  await setNow("2027-01-01T18:00:00Z");
  n += 1;
  const [p] = await q(
    `INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address, city)
     VALUES (${orgId}, '${tag}-${n}', 'Test', 'TX', '0.2', 'owned', '${n} Example Ln', 'Austin') RETURNING id`,
  );
  const tenant = await send("post", "/api/tenants", { firstName: "Pat", lastName: "Sample", status: "applicant" });
  const lease = await send("post", "/api/leases", {
    propertyId: Number(p.id), unitLabel: "3B", startDate: "2027-01-01", endDate: "2027-02-28", monthlyRentCents: 140_000,
    securityDepositCents: 150_000, state: "TX", tenantIds: [String(tenant.body.tenant.id)], ...over,
  });
  expect(lease.status, JSON.stringify(lease.body)).toBe(201);
  const id = String(lease.body.lease.id);
  expect((await send("post", `/api/leases/${id}/activate`, {})).status).toBe(200);
  await setNow("2027-03-20T18:00:00Z");
  return { id, parcel: Number(p.id), tenantId: String(tenant.body.tenant.id) };
}
const end = async (id: string, endDate = "2027-02-28") => {
  const res = await send("post", `/api/leases/${id}/end`, { endDate, outcome: "ended" });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
};
const record = (parcel: number, body: object, org?: number) => send("post", `/api/properties/${parcel}/inspections`, body, org);
async function walked(parcel: number, body: object): Promise<string> {
  const res = await record(parcel, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return String(res.body.inspection.id);
}
const moveOut = async (id: string) =>
  (await send("get", "/api/leases")).body.leases.find((l: { id: string }) => l.id === id).moveOut;
const deadline = async (id: string) =>
  (await q(`SELECT move_out_date::text AS "from", statutory_deadline::text AS due FROM security_deposits WHERE lease_id='${id}'`))[0];
const row = async (id: string) =>
  (await q(`SELECT checklist, photos, photo_count AS count, notes, conducted_by AS by, tenant_id AS tenant, tenant_signed_at AS signed, landlord_signed_at AS lsigned FROM move_inspections WHERE id='${id}'`))[0];
const upload = (id: string, files: Buffer[], fields: Record<string, string> = {}, org = orgId) => {
  const req = request(app).post(`/api/inspections/${id}/photos`).set("x-test-org-id", String(org));
  for (const [k, v] of Object.entries(fields)) req.field(k, v);
  files.forEach((f, i) => req.attach("photos", f, { filename: `p${i}.jpg`, contentType: "image/jpeg" }));
  return req;
};

describe.runIf(realDbAvailable)("inspections — real routes, real database", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const make = async (slug: string, timezone: string) =>
      (await db.insert(organizations).values({ name: slug, slug, ownerId: `${slug}-o`, timezone } as never).returning())[0].id;
    orgId = await make(tag, "America/Los_Angeles");
    otherOrgId = await make(`${tag}x`, "UTC");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-rentals")).registerRentalRoutes(app);
    (await import("../../server/routes-rent-ledger")).registerRentLedgerRoutes(app);
    (await import("../../server/routes-move-inspections")).registerMoveInspectionRoutes(app);
  }, 120_000);
  afterEach(async () => {
    Object.assign(store, { on: true, failFrom: Infinity, kept: [] });
    (await import("../../server/utils/clock")).setSimulatedClockOffset(0);
  });
  afterAll(async () => {
    const { pool } = await import("../../server/db");
    for (const org of [orgId, otherOrgId]) {
      for (const t of ["system_alerts", "security_deposits", "move_inspections", "rent_payment_allocations", "rent_payments", "rent_charges", "lease_addendums", "lease_tenants", "rental_leases", "rental_units", "tenants", "audit_log", "properties"]) {
        await q(`DELETE FROM ${t} WHERE organization_id = ${org}`).catch(() => undefined);
      }
      await q(`DELETE FROM event_mesh_events WHERE org_id = ${org}`).catch(() => undefined);
      await q(`DELETE FROM organizations WHERE id = ${org}`).catch(() => undefined);
    }
    await pool.end();
  });

  // ── The deadline ─────────────────────────────────────────────────────────
  it("counts from the earlier of the walk-through and the end date, and the leases list says the same", async () => {
    const { id, parcel } = await rental();
    expect(await moveOut(id), "still running").toMatchObject({ moveOutDate: null, basis: "none" });
    await end(id);
    expect(await moveOut(id)).toMatchObject({ moveOutDate: "2027-02-28", basis: "lease_end_date" });
    expect(await deadline(id)).toEqual({ from: "2027-02-28", due: "2027-03-30" });

    // Walked two weeks after they left: the deadline must not move later.
    const late = await walked(parcel, { leaseId: id, kind: "move_out", inspectionDate: "2027-03-14" });
    expect(await moveOut(id)).toMatchObject({ moveOutDate: "2027-02-28", basis: "lease_end_date" });
    expect(await deadline(id)).toEqual({ from: "2027-02-28", due: "2027-03-30" });

    // It was really the 20th of February: the deadline moves up at once.
    const fixed = await send("patch", `/api/inspections/${late}`, { inspectionDate: "2027-02-20" });
    expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
    expect(await moveOut(id)).toMatchObject({ moveOutDate: "2027-02-20", basis: "move_out_inspection" });
    expect(await deadline(id)).toEqual({ from: "2027-02-20", due: "2027-03-22" });

    // It was never a move-out inspection: back to the lease's own date.
    expect((await send("patch", `/api/inspections/${late}`, { kind: "annual" })).status).toBe(200);
    expect(await deadline(id)).toEqual({ from: "2027-02-28", due: "2027-03-30" });
  });

  it("only a move-out inspection counts, the latest one, and none from another lease or organization", async () => {
    const { id, parcel } = await rental();
    const other = await rental();
    await end(id);
    await walked(parcel, { leaseId: id, kind: "move_in", inspectionDate: "2027-01-02" });
    await walked(parcel, { kind: "move_out", inspectionDate: "2027-01-05" });
    await walked(other.parcel, { leaseId: other.id, kind: "move_out", inspectionDate: "2027-01-06" });
    expect((await moveOut(id)).moveOutDate).toBe("2027-02-28");
    expect(await moveOut(other.id), "a walk-through starts it before the lease is ended").toMatchObject({ moveOutDate: "2027-01-06", basis: "move_out_inspection" });
    await walked(parcel, { leaseId: id, kind: "move_out", inspectionDate: "2027-02-01" });
    await walked(parcel, { leaseId: id, kind: "move_out", inspectionDate: "2027-02-25" });
    expect((await moveOut(id)).moveOutDate).toBe("2027-02-25");
    expect((await deadline(id)).from).toBe("2027-02-25");
  });

  it("working out what to keep uses the same date", async () => {
    const { id, parcel } = await rental();
    const inspection = await walked(parcel, { leaseId: id, kind: "move_out", inspectionDate: "2027-03-14" });
    const early = await send("post", `/api/inspections/${inspection}/reconcile-deposit`, { deductions: [] });
    expect([early.status, early.body.details?.code]).toEqual([422, "DEPOSIT_NOT_OPEN"]);
    expect(early.body.message).toContain("End the lease");
    await end(id);
    const worked = await send("post", `/api/inspections/${inspection}/reconcile-deposit`, { deductions: [{ description: "Blinds", amountCents: 5_000 }] });
    expect([worked.status, worked.body.refundCents]).toEqual([200, 145_000]);
    expect(await deadline(id)).toEqual({ from: "2027-02-28", due: "2027-03-30" });
  });

  // ── Recording and correcting ─────────────────────────────────────────────
  it("records what was typed, for the tenant on the lease, and never a user id as the inspector", async () => {
    const { id, parcel, tenantId } = await rental();
    const res = await record(parcel, {
      leaseId: id, kind: "move_in", inspectionDate: "2027-01-01", notes: "Keys handed over",
      checklist: [{ area: "Kitchen", condition: "good" }, { area: "Bathroom", condition: "damaged", notes: "Cracked tile" }],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.inspection).toMatchObject({ label: expect.stringContaining("unit 3B"), photos: [], photoStorageAvailable: true, conductedBy: null });
    expect(await row(res.body.inspection.id)).toMatchObject({ tenant: tenantId, by: null });
    const list = (await send("get", `/api/properties/${parcel}/inspections`)).body.inspections;
    expect(list).toEqual([{ id: res.body.inspection.id, leaseId: id, kind: "move_in", inspectionDate: "2027-01-01", photoCount: 0, areas: 2, damaged: 1 }]);
    expect((await send("get", `/api/properties/${parcel}/inspections`, undefined, otherOrgId)).body.inspections ?? []).toEqual([]);
  });

  it("a correction changes only what was sent, and clears the signed marks", async () => {
    const { id, parcel } = await rental();
    const inspection = await walked(parcel, {
      leaseId: id, kind: "move_in", inspectionDate: "2027-01-01", conductedBy: "Sam", notes: "First", checklist: [{ area: "Kitchen", condition: "good" }],
    });
    expect((await upload(inspection, [JPEG])).status).toBe(200);
    for (const who of ["tenant", "landlord"]) expect((await send("post", `/api/inspections/${inspection}/sign-${who}`, {})).status).toBe(200);
    const signed = await row(inspection);
    expect([signed.signed, signed.lsigned]).not.toContain(null);

    const res = await send("patch", `/api/inspections/${inspection}`, { notes: "Second" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await row(inspection)).toMatchObject({
      notes: "Second", by: "Sam", checklist: [{ area: "Kitchen", condition: "good" }], count: 1, signed: null, lsigned: null,
    });
    expect((await row(inspection)).photos).toHaveLength(1);
    expect((await send("patch", `/api/inspections/${inspection}`, { notes: "x" }, otherOrgId)).status).toBe(404);
    expect((await row(inspection)).notes).toBe("Second");
  });

  it("refuses a date that is not real or has not come, a lease from elsewhere, and anything it would not save", async () => {
    const a = await rental();
    const b = await rental();
    const ok = { leaseId: a.id, kind: "move_out", inspectionDate: "2027-03-20" };
    const status = async (body: object, parcel = a.parcel, org?: number) => (await record(parcel, body, org)).status;
    expect(await status({ ...ok, inspectionDate: "2027-02-30" })).toBe(422);
    expect(await status({ ...ok, inspectionDate: "last week" })).toBe(422);
    expect(await status({ ...ok, leaseId: b.id }), "another property's lease").toBe(404);
    expect(await status({ kind: "move_out", inspectionDate: "2027-03-20" }, a.parcel, otherOrgId)).toBe(404);
    expect(await status({ ...ok, photos: [{ url: "https://example.com/x.jpg" }] }), "photos have their own way in").toBe(422);
    expect(await status({ ...ok, checklist: [{ area: " ", condition: "good" }] })).toBe(422);

    // 03:00 UTC on the 21st is still the 20th in Los Angeles.
    await setNow("2027-03-21T03:00:00Z");
    const tomorrow = await record(a.parcel, { ...ok, inspectionDate: "2027-03-21" });
    expect([tomorrow.status, tomorrow.body.details?.code]).toEqual([422, "INSPECTION_DATE_IN_FUTURE"]);
    expect(await q(`SELECT 1 FROM move_inspections WHERE organization_id=${orgId} AND property_id=${a.parcel}`)).toEqual([]);
    const id = await walked(a.parcel, ok);
    expect((await send("patch", `/api/inspections/${id}`, { inspectionDate: "2027-03-21" })).status).toBe(422);
    expect((await send("patch", `/api/inspections/${id}`, { inspectionDate: "2027-13-01" })).status).toBe(422);
  });

  // ── Photos ───────────────────────────────────────────────────────────────
  it("keeps each photo in the organization's own storage and shows it through a signed link", async () => {
    const { parcel } = await rental();
    const id = await walked(parcel, { kind: "annual", inspectionDate: "2027-03-01" });
    const res = await upload(id, [JPEG, PNG], { area: "Kitchen" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(store.kept.map((k) => [k.org, k.type, k.key.startsWith(`inspections/${id}/`)])).toEqual([[orgId, "image/jpeg", true], [orgId, "image/png", true]]);
    const shown = (await send("get", `/api/inspections/${id}`)).body.inspection;
    expect(shown.photos).toHaveLength(2);
    expect(shown.photos[0]).toMatchObject({ area: "Kitchen", imageUrl: expect.stringMatching(/^https:\/\/signed\.example\.com\//) });
    expect(shown.photoCount).toBe(2);
    expect(JSON.stringify(shown)).not.toContain("s3://");
    expect((await upload(id, [JPEG], {}, otherOrgId)).status).toBe(404);
    expect((await upload(id, [Buffer.from("%PDF-1.4 not a photo")])).status).toBeGreaterThanOrEqual(400);
    expect(store.kept).toHaveLength(2);
  });

  it("says so when storage is off, when no photo came, and when only some were kept", async () => {
    const { parcel } = await rental();
    const id = await walked(parcel, { kind: "annual", inspectionDate: "2027-03-01" });
    store.on = false;
    const off = await upload(id, [JPEG]);
    expect([off.status, off.body.message]).toEqual([503, expect.stringContaining("Photo storage isn't connected")]);
    expect((await send("get", `/api/inspections/${id}`)).body.inspection.photoStorageAvailable).toBe(false);
    store.on = true;
    expect((await upload(id, [], { area: "Kitchen" })).status).toBe(400);

    store.failFrom = 1;
    const part = await upload(id, [JPEG, JPEG, JPEG]);
    expect([part.status, part.body.message]).toEqual([503, "1 of 3 photos were saved. Add the last 2 again."]);
    expect(await row(id)).toMatchObject({ count: 1 });
    store.failFrom = 0;
    expect((await upload(id, [JPEG])).status).toBe(500);
    expect(await row(id)).toMatchObject({ count: 1 });
  });

  it("an upload waits for another in progress, so neither loses the other's photos", async () => {
    const { parcel } = await rental();
    const id = await walked(parcel, { kind: "annual", inspectionDate: "2027-03-01" });
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    let done = false;
    let second: Promise<number> = Promise.resolve(0);
    await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`SELECT 1 FROM move_inspections WHERE id='${id}' FOR UPDATE`));
      second = upload(id, [JPEG]).then((r) => { done = true; return r.status; });
      await vi.waitFor(() => expect(store.kept).toHaveLength(1), { timeout: 5_000 });
      await new Promise((r) => setTimeout(r, 300));
      expect(done, "still waiting for the first upload").toBe(false);
      await tx.execute(sql.raw(`UPDATE move_inspections SET photos='[{"url":"s3://bucket/org/${orgId}/first.jpg"}]'::jsonb, photo_count=1 WHERE id='${id}'`));
    });
    expect(await second).toBe(200);
    expect(await row(id)).toMatchObject({ count: 2 });
    expect((await row(id)).photos).toHaveLength(2);
  });
});
