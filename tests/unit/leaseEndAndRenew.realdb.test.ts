/**
 * Ending a lease, renewing one, and deleting a property that still has one —
 * the real routes, the real rent cycle, a real database. SYNTHETIC data.
 *
 * Hunt 2026-12-21 (rental lane, findings 1 and 3):
 *   1. No screen could end a lease, so a moved-out tenant was charged every
 *      month and the deposit clock never started. The routes that could have
 *      been wired were unsafe: PATCH reset fields it was not sent, and renewing
 *      twice made two active leases, dropped commercial terms and stopped
 *      charging the old lease at once.
 *   3. Deleting a property left its leases running, so rent kept posting and
 *      being called late for a building that was gone.
 *
 * The clock is pinned with the platform clock's own simulation hook.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("leaseEndAndRenew.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/auth")>();
  return { ...original, isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: "test-operator" }; next(); } };
});
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>();
  return { ...original, getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = { id: Number(req.header("x-test-org-id")) }; next(); } };
});
vi.mock("../../server/utils/permissions", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/utils/permissions")>();
  return { ...original, requirePermission: () => (_req: any, _res: any, next: any) => next() };
});
// The daily job sweeps EVERY org, and this file runs it on dates in 2027. The
// two mocks below keep its writes inside this file's own org, so it cannot post
// rent on (or flip the posture of) another test file's leases: charge posting is
// the real function for our org and a no-op for others, and a publish for
// another org throws, which the job swallows without touching that charge.
const ours = vi.hoisted(() => ({ orgId: 0, published: [] as Array<{ leaseId?: string }> }));
const { published } = ours;
vi.mock("../../server/services/eventMeshPublisher", () => ({
  eventMeshPublisher: {
    publish: async (_c: string, _t: string, payload: { leaseId?: string }, opts: { orgId: number }) => {
      if (opts.orgId !== ours.orgId) throw new Error("another test file's org");
      ours.published.push(payload);
    },
  },
}));
vi.mock("../../server/services/rental/rentChargeGenerator", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/services/rental/rentChargeGenerator")>();
  return {
    ...original,
    generateScheduledCharges: async (args: Parameters<typeof original.generateScheduledCharges>[0]) =>
      original.generateScheduledCharges(args.organizationId === ours.orgId ? args : { ...args, organizationId: -1 }),
  };
});

import express from "express";
import request from "supertest";

const TODAY = "2027-03-17";
const tag = `ler${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;
let otherOrgId = 0;
let app: express.Express;
let propertyRoutes: typeof import("../../server/routes-properties");

type Row = Record<string, unknown>;
async function q(text: string): Promise<Row[]> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  return ((await db.execute(sql.raw(text))) as unknown as { rows: Row[] }).rows;
}
const send = (method: "post" | "patch" | "delete" | "get", path: string, body?: object, org = orgId) =>
  request(app)[method](path).set("x-test-org-id", String(org)).send(body);

async function setToday(iso: string) {
  const { setSimulatedClockOffset } = await import("../../server/utils/clock");
  setSimulatedClockOffset(Date.parse(`${iso}T12:00:00Z`) - Date.now());
}

let n = 0;
async function newProperty(): Promise<number> {
  n += 1;
  const [p] = await q(
    `INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address)
     VALUES (${orgId}, '${tag}-${n}', 'Test', 'TX', '0.2', 'owned', '${n} Example Ln') RETURNING id`,
  );
  return Number(p.id);
}

/**
 * A lease through the real create, attach and activate routes. Entered on
 * 2027-01-01: since 2026-12-22 the daily job posts no month from before a lease
 * was entered (rentStartsWhenYouDo.realdb.test.ts), and these tests are about
 * the months from January on.
 */
async function activeLease(over: Record<string, unknown> = {}, propertyId?: number) {
  await setToday("2027-01-01");
  const parcel = propertyId ?? (await newProperty());
  const tenant = await send("post", "/api/tenants", { firstName: "Pat", lastName: "Sample", status: "applicant" });
  expect(tenant.status, JSON.stringify(tenant.body)).toBe(201);
  const created = await send("post", "/api/leases", {
    propertyId: parcel, unitLabel: "3B", startDate: "2027-01-01", monthlyRentCents: 140_000,
    securityDepositCents: 150_000, state: "TX", tenantIds: [tenant.body.tenant.id], ...over,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = String(created.body.lease.id);
  const activated = await send("post", `/api/leases/${id}/activate`, {});
  expect(activated.status, JSON.stringify(activated.body)).toBe(200);
  await setToday(TODAY);
  return { id, parcel, tenantId: String(tenant.body.tenant.id) };
}

/** The real daily job, on a given day. */
async function runCycle(day: string) {
  await setToday(day);
  const { runRentCycle } = await import("../../server/services/rentCycle");
  await runRentCycle();
}
/**
 * Two requests at once, made to overlap for certain: the lease row is held by a
 * third connection until both requests are waiting on it. Without the route's
 * own row lock both have by then read the old status, and both succeed.
 */
async function twoAtOnce(leaseId: string, fire: () => request.Test) {
  const { pool } = await import("../../server/db");
  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM rental_leases WHERE id = $1 FOR UPDATE", [leaseId]);
    const both = Promise.all([fire(), fire()].map((r) => r.then((x) => x)));
    await vi.waitFor(async () => {
      const waiting = await q(`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock' AND datname = current_database() AND query ILIKE '%"rental_leases"%'`);
      expect(waiting[0].n).toBeGreaterThanOrEqual(2);
    }, { timeout: 10_000, interval: 50 });
    await holder.query("COMMIT");
    return await both;
  } finally {
    holder.release();
  }
}
const months = async (leaseId: string) =>
  (await q(`SELECT to_char(charged_for_month,'YYYY-MM') AS m FROM rent_charges WHERE lease_id='${leaseId}' ORDER BY 1`)).map((r) => r.m);
const leaseRow = async (leaseId: string) => (await q(`SELECT *, end_date::text AS end_text, start_date::text AS start_text FROM rental_leases WHERE id='${leaseId}'`))[0];
const occupied = async (parcel: number) =>
  (await send("get", "/api/rent-roll/occupancy")).body.byProperty.find((p: { propertyId: number }) => p.propertyId === parcel).occupiedUnits;

describe.runIf(realDbAvailable)("ending and renewing a lease — real routes, real database", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const [a] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning();
    const [b] = await db.insert(organizations).values({ name: `${tag}x`, slug: `${tag}x`, ownerId: `${tag}-x` } as never).returning();
    orgId = ours.orgId = a.id;
    otherOrgId = b.id;
    const { registerRentalRoutes } = await import("../../server/routes-rentals");
    propertyRoutes = await import("../../server/routes-properties");
    app = express();
    app.use(express.json());
    registerRentalRoutes(app);
    propertyRoutes.registerPropertyRoutes(app);
  }, 120_000);

  beforeEach(async () => { published.length = 0; await setToday(TODAY); });
  afterEach(async () => {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(0);
  });
  afterAll(async () => {
    const { pool } = await import("../../server/db");
    for (const org of [orgId, otherOrgId]) {
      for (const t of ["security_deposits", "rent_payment_allocations", "rent_payments", "rent_charges", "lease_addendums", "lease_rent_schedule", "lease_tenants", "rental_leases", "rental_units", "tenants", "audit_log", "properties"]) {
        await q(`DELETE FROM ${t} WHERE organization_id = ${org}`).catch(() => undefined);
      }
      await q(`DELETE FROM organizations WHERE id = ${org}`).catch(() => undefined);
    }
    await pool.end();
  });

  // ── End ──────────────────────────────────────────────────────────────────
  it("ends the lease: charging stops, the unit is vacant, the tenant is former, the deposit clock starts from the lease's own amount", async () => {
    const { id, parcel, tenantId } = await activeLease();
    const tenantStatus = async () => (await q(`SELECT status FROM tenants WHERE id='${tenantId}'`))[0].status;
    expect(await tenantStatus()).toBe("active");
    await runCycle(TODAY);
    expect(await months(id)).toEqual(["2027-01", "2027-02", "2027-03"]);
    expect(await occupied(parcel)).toBe(1);

    const res = await send("post", `/api/leases/${id}/end`, { endDate: "2027-02-28", outcome: "ended" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.lease).toMatchObject({ status: "ended", endDate: "2027-02-28", monthlyRentCents: 140_000 });
    // March was already posted: reported, and still on the ledger.
    expect(res.body.chargesAfterEnd).toEqual([
      expect.objectContaining({ chargedForMonth: "2027-03-01", amountCents: 140_000, balanceCents: 140_000 }),
    ]);
    expect(res.body.fullChargeForPartialMonth).toBeNull();
    expect(res.body.deposit).toMatchObject({ tracked: true, recordedCents: 150_000, moveOutDate: "2027-02-28", deadlineDate: "2027-03-30" });

    const [dep] = await q(`SELECT held_cents::int AS held, tenant_id, statutory_deadline::text AS due, move_out_date::text AS out, disposition_letter_markdown AS letter FROM security_deposits WHERE lease_id='${id}'`);
    expect(dep).toEqual({ held: 150_000, tenant_id: tenantId, due: "2027-03-30", out: "2027-02-28", letter: null });
    expect(await occupied(parcel)).toBe(0);
    expect(await tenantStatus()).toBe("former");

    await runCycle("2027-06-02");
    expect(await months(id), "no month was posted after the end, and none was removed").toEqual(["2027-01", "2027-02", "2027-03"]);
  });

  it("a mid-month move-out names the full month that was posted; no recorded deposit opens no deposit row", async () => {
    const { id } = await activeLease({ securityDepositCents: 0 });
    await runCycle(TODAY);
    const res = await send("post", `/api/leases/${id}/end`, { endDate: "2027-03-10", outcome: "terminated" });
    expect(res.status).toBe(200);
    expect(res.body.lease.status).toBe("terminated");
    expect(res.body.chargesAfterEnd).toEqual([]);
    expect(res.body.fullChargeForPartialMonth).toMatchObject({ chargedForMonth: "2027-03-01", amountCents: 140_000 });
    expect(res.body.deposit).toMatchObject({ tracked: false, recordedCents: 0 });
    expect(await q(`SELECT 1 FROM security_deposits WHERE lease_id='${id}'`)).toEqual([]);
  });

  it("a tenant who still rents another unit stays active until their last lease ends", async () => {
    const first = await activeLease();
    const second = await activeLease({ tenantIds: [first.tenantId] });
    const tenantStatus = async () => (await q(`SELECT status FROM tenants WHERE id='${first.tenantId}'`))[0].status;
    const end = (id: string) => send("post", `/api/leases/${id}/end`, { endDate: "2027-03-10", outcome: "ended" });
    expect((await end(first.id)).status).toBe(200);
    expect(await tenantStatus(), "the other lease is still running").toBe("active");
    expect((await end(second.id)).status).toBe(200);
    expect(await tenantStatus()).toBe("former");
  });

  it("refuses a future date, a date before the lease began, an impossible date, a second end, and another org's lease — and writes nothing", async () => {
    const { id } = await activeLease();
    const end = (endDate: string, org = orgId) => send("post", `/api/leases/${id}/end`, { endDate, outcome: "ended" }, org);
    expect((await end("2027-03-18")).body.details.code).toBe("LEASE_END_IN_FUTURE");
    expect((await end("2026-12-31")).body.details.code).toBe("LEASE_END_BEFORE_START");
    expect((await end("2027-02-30")).status).toBe(422);
    expect((await end("2027-03-10", otherOrgId)).status).toBe(404);
    expect((await leaseRow(id)).status).toBe("active");
    const both = await twoAtOnce(id, () => end("2027-03-10"));
    expect(both.map((r) => r.status).sort()).toEqual([200, 422]);
  });

  // ── The PATCH trap ───────────────────────────────────────────────────────
  it("a partial update changes only what it was sent — lease, tenant and unit", async () => {
    const { id, tenantId, parcel } = await activeLease({
      rentDueDayOfMonth: 5, petDepositCents: 30_000, liabilityModel: "per_unit",
      isSection8: true, hapPortionCents: 100_000, tenantPortionCents: 40_000, unitKind: "pad",
    });
    const before = await leaseRow(id);
    const res = await send("patch", `/api/leases/${id}`, { notes: "called" });
    expect(res.status).toBe(200);
    expect(await leaseRow(id)).toEqual({ ...before, notes: "called", updated_at: expect.anything() });

    await q(`UPDATE tenants SET sms_consent = true WHERE id='${tenantId}'`);
    expect((await send("patch", `/api/tenants/${tenantId}`, { email: "pat@example.com" })).status).toBe(200);
    expect(await q(`SELECT status, sms_consent, email FROM tenants WHERE id='${tenantId}'`))
      .toEqual([{ status: "active", sms_consent: true, email: "pat@example.com" }]);

    const [unit] = await q(`UPDATE rental_units SET status='offline' WHERE property_id=${parcel} RETURNING id`);
    expect((await send("patch", `/api/rentals/units/${unit.id}`, { notes: "roof" })).status).toBe(200);
    expect(await q(`SELECT kind, status, notes FROM rental_units WHERE id='${unit.id}'`)).toEqual([{ kind: "pad", status: "offline", notes: "roof" }]);
  });

  // ── Renew ────────────────────────────────────────────────────────────────
  it("two clicks make one renewal; the old lease keeps charging until the new term, and no month is charged twice", async () => {
    const { id, parcel } = await activeLease({ endDate: "2027-05-31" });
    const renew = () => send("post", `/api/leases/${id}/renew`, { newEndDate: "2028-05-31", newMonthlyRentCents: 145_000 });
    const both = await twoAtOnce(id, renew);
    expect(both.map((r) => r.status).sort(), JSON.stringify(both.map((r) => r.body))).toEqual([201, 422]);
    const created = both.find((r) => r.status === 201)!.body;
    expect(both.find((r) => r.status === 422)!.body.details.code).toBe("LEASE_NOT_RENEWABLE_FROM_STATUS");
    expect(created.lease).toMatchObject({ startDate: "2027-06-01", endDate: "2028-05-31", monthlyRentCents: 145_000, status: "active", versionNumber: 2 });
    expect(created.currentLeaseEndDate).toBe("2027-05-31");
    expect(await q(`SELECT status FROM rental_leases WHERE property_id=${parcel} ORDER BY version_number`)).toEqual([{ status: "renewed" }, { status: "active" }]);
    expect(await occupied(parcel)).toBe(1);

    await runCycle("2027-04-10");
    expect(await months(id)).toEqual(["2027-01", "2027-02", "2027-03", "2027-04"]);
    expect(published.some((p) => p.leaseId === id), "unpaid rent on the old lease is still reported late").toBe(true);
    await runCycle("2027-07-02");
    expect(await months(id)).toEqual(["2027-01", "2027-02", "2027-03", "2027-04", "2027-05"]);
    expect(await months(created.lease.id)).toEqual(["2027-06", "2027-07"]);
  });

  it("a month-to-month lease renews from the 1st of next month, and a start that would charge a posted month twice is refused", async () => {
    const { id } = await activeLease();
    await runCycle(TODAY);
    const twice = await send("post", `/api/leases/${id}/renew`, { newStartDate: "2027-03-01", newEndDate: "2028-02-29" });
    expect(twice.status).toBe(422);
    expect(twice.body.details.code).toBe("RENEWAL_OVERLAPS_POSTED_RENT");
    expect((await leaseRow(id)).status).toBe("active");
    const ok = await send("post", `/api/leases/${id}/renew`, { newEndDate: "2028-03-31" });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toMatchObject({ currentLeaseEndDate: "2027-03-31", unpostedChangeoverMonth: null, heldCreditCents: 0 });
    expect(ok.body.lease).toMatchObject({ startDate: "2027-04-01", monthlyRentCents: 140_000 });
  });

  it("a new term that starts mid-month says neither lease will post that month", async () => {
    const { id } = await activeLease({ endDate: "2027-05-14" });
    const res = await send("post", `/api/leases/${id}/renew`, { newEndDate: "2028-05-14" });
    expect(res.status).toBe(201);
    expect(res.body.unpostedChangeoverMonth).toBe("2027-05-01");
  });

  it("carries every lease term the renewal does not itself set (a new column must be carried or listed here)", async () => {
    const { id } = await activeLease({ endDate: "2027-05-31", isSection8: true, hapPortionCents: 100_000, tenantPortionCents: 40_000, petDepositCents: 30_000, rentDueDayOfMonth: 5 });
    await q(`UPDATE rental_leases SET rentable_sqft=2400, lease_type='nnn', cam_pro_rata_bps=1250, cam_estimate_monthly_cents=20000,
      cam_base_year_stop_cents=500000, pct_rent_bps=600, pct_rent_breakpoint_type='artificial', pct_rent_artificial_breakpoint_cents=9000000,
      pct_rent_frequency='annual', late_fee_type='per_diem', late_fee_flat_cents=5000, late_fee_pct_bps=500, late_fee_grace_days=7,
      late_fee_max_cents=20000, late_fee_per_day_cents=1000, rent_checkout_session_id='cs_test_old_term' WHERE id='${id}'`);
    const res = await send("post", `/api/leases/${id}/renew`, { newEndDate: "2028-05-31" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const SET_BY_THE_RENEWAL = new Set([
      "id", "parentLeaseId", "versionNumber", "status", "startDate", "endDate", "createdAt", "updatedAt",
      // This term's own paperwork, and the old term's notes.
      "notes", "signingDocumentId", "signaturePacketSentAt", "signatureRequestedBy", "executedAt",
      // 2026-12-30: the old term's open card page. It collects that lease's rent.
      "rentCheckoutSessionId",
    ]);
    const { db } = await import("../../server/db");
    const { rentalLeases } = await import("@shared/schema");
    const { eq, getTableColumns } = await import("drizzle-orm");
    const [parent] = await db.select().from(rentalLeases).where(eq(rentalLeases.id, id));
    const [child] = await db.select().from(rentalLeases).where(eq(rentalLeases.id, res.body.lease.id));
    const carried = Object.keys(getTableColumns(rentalLeases)).filter((k) => !SET_BY_THE_RENEWAL.has(k)) as Array<keyof typeof parent>;
    expect(carried.length).toBeGreaterThan(28);
    for (const k of carried) expect(child[k], k).toEqual(parent[k]);
    expect([parent.rentCheckoutSessionId, child.rentCheckoutSessionId]).toEqual(["cs_test_old_term", null]);
    // Vacuity: a term that was null on the parent would match by accident.
    expect(carried.filter((k) => parent[k] === null)).toEqual(["leadPaintDisclosureAttachedAt"]);
  });

  it("a stepped rent renews at the rent in force, and a changed voucher rent leaves the split blank", async () => {
    const stepped = await activeLease({ endDate: "2027-05-31" });
    await q(`INSERT INTO lease_rent_schedule (organization_id, lease_id, effective_month, step_type, amount_cents)
      VALUES (${orgId}, '${stepped.id}', '2027-04-01', 'fixed_amount', 150000), (${orgId}, '${stepped.id}', '2027-09-01', 'fixed_amount', 160000)`);
    const a = await send("post", `/api/leases/${stepped.id}/renew`, { newEndDate: "2028-05-31" });
    expect(a.body).toMatchObject({ rentStepsNotCarried: 1, voucherSplitCleared: false, lease: { monthlyRentCents: 150_000 } });

    const voucher = await activeLease({ endDate: "2027-05-31", isSection8: true, hapPortionCents: 100_000, tenantPortionCents: 40_000 });
    const b = await send("post", `/api/leases/${voucher.id}/renew`, { newEndDate: "2028-05-31", newMonthlyRentCents: 150_000 });
    expect(b.body).toMatchObject({ voucherSplitCleared: true, lease: { isSection8: true, hapPortionCents: null, tenantPortionCents: null } });
  });

  it("ending a renewal the tenant did not stay for also stops the old lease", async () => {
    const { id } = await activeLease({ endDate: "2027-05-31" });
    const renewal = (await send("post", `/api/leases/${id}/renew`, { newEndDate: "2028-05-31" })).body.lease.id;
    expect((await send("post", `/api/leases/${id}/end`, { endDate: TODAY, outcome: "ended" })).body.message).toContain("renewed");
    await runCycle(TODAY);
    const res = await send("post", `/api/leases/${renewal}/end`, { endDate: "2027-02-28", outcome: "terminated" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.chargesAfterEnd.map((c: { chargedForMonth: string }) => c.chargedForMonth)).toEqual(["2027-03-01"]);
    expect((await leaseRow(id)).end_text).toBe("2027-02-28");
    await runCycle("2027-07-02");
    expect(await months(id)).toEqual(["2027-01", "2027-02", "2027-03"]);
    expect(await months(renewal)).toEqual([]);
  });

  // ── Deleting a property ──────────────────────────────────────────────────
  it("deleting a property with running leases is refused with the count, one at a time and in bulk; ending them lets it go", async () => {
    const { id, parcel } = await activeLease();
    const second = await activeLease({ unitLabel: "3C" }, parcel);
    await q(`UPDATE rental_leases SET status='pending_signature' WHERE id='${second.id}'`);
    const free = await newProperty();
    const status = async (p: number) => (await q(`SELECT status FROM properties WHERE id=${p}`))[0].status;

    const one = await send("delete", `/api/properties/${parcel}`);
    expect(one.status).toBe(400);
    expect(one.body.details.code).toBe("PROPERTY_HAS_RUNNING_LEASES");
    expect(one.body.message).toContain("1 active lease and 1 lease waiting for signature");
    expect(one.body.message).toContain("End each one on the Leases page first");
    const bulk = await send("post", "/api/properties/bulk-delete", { ids: [free, parcel] });
    expect(bulk.status).toBe(400);
    expect(bulk.body.details).toMatchObject({ code: "PROPERTY_HAS_RUNNING_LEASES", propertyId: parcel });
    expect(bulk.body.message).toContain("Example Ln still has");
    expect([await status(parcel), await status(free)]).toEqual(["owned", "owned"]);

    for (const l of [id, second.id]) expect((await send("post", `/api/leases/${l}/end`, { endDate: TODAY, outcome: "ended" })).status).toBe(200);
    const gone = await send("delete", `/api/properties/${parcel}`);
    expect(gone.status, JSON.stringify(gone.body)).toBe(204);
    expect((await send("post", "/api/properties/bulk-delete", { ids: [free, parcel] })).body).toEqual({ deletedCount: 1 });
  });

  it("a lease left on an already-deleted property is not charged, previewed or called late, and does not block a bulk delete", async () => {
    const { id, parcel } = await activeLease();
    const live = await activeLease();
    await setToday("2027-02-10");
    const { runRentCycle } = await import("../../server/services/rentCycle");
    await runRentCycle();
    expect(await months(id)).toEqual(["2027-01", "2027-02"]);
    published.length = 0;
    await q(`UPDATE properties SET status='deleted' WHERE id=${parcel}`);
    await q(`UPDATE rent_charges SET legal_posture='ok' WHERE lease_id='${id}'`);
    await runCycle("2027-04-10");
    expect(await months(id)).toEqual(["2027-01", "2027-02"]);
    expect(await months(live.id)).toEqual(["2027-01", "2027-02", "2027-03", "2027-04"]);
    expect(published.some((p) => p.leaseId === id)).toBe(false);
    expect(published.some((p) => p.leaseId === live.id)).toBe(true);
    const { previewScheduledCharges } = await import("../../server/services/rental/rentChargeGenerator");
    expect((await previewScheduledCharges({ organizationId: orgId, throughDate: "2027-04-10" })).leases.map((l) => l.leaseId)).not.toContain(id);
    expect((await send("post", "/api/properties/bulk-delete", { ids: [parcel, await newProperty()] })).body).toEqual({ deletedCount: 1 });
  });
});
