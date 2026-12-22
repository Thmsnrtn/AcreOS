/**
 * Rent, stays and lead paint on a real database, through the real routes and the
 * real daily rent job. SYNTHETIC data. Hunt 2026-12-21 (rental lane):
 *
 *   2. A sitting tenant entered with their real start date got years of rent
 *      posted overnight, all of it called late.
 *   5. A short-term rental's T-12 said $0 income while its payouts were on the
 *      Bookings tab.
 *   6. Nothing a customer could reach recorded the year a home was built, so the
 *      lead-paint gate never fired; and a refusal could not be cleared.
 *
 * The clock is pinned with the platform clock's own simulation hook.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("rentStartsWhenYouDo.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/auth")>();
  return { ...original, isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: "test-operator" }; next(); } };
});
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>();
  return { ...original, getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = { id: Number(req.header("x-test-org-id")) }; next(); } };
});
// The daily job sweeps EVERY org, and this file runs it on dates in 2027. Both
// mocks keep it inside this file's own org (as leaseEndAndRenew.realdb does):
// charge posting is the real function for our org and a no-op for others, and a
// publish for another org throws, which the job swallows without touching it.
const ours = vi.hoisted(() => ({ orgId: 0, late: [] as string[] }));
vi.mock("../../server/services/eventMeshPublisher", () => ({
  eventMeshPublisher: {
    publish: async (_c: string, _t: string, payload: { leaseId?: string }, opts: { orgId: number }) => {
      if (opts.orgId !== ours.orgId) throw new Error("another test file's org");
      ours.late.push(String(payload.leaseId));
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
const tag = `rsw${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;
let otherOrgId = 0;
let app: express.Express;

type Row = Record<string, unknown>;
async function q(text: string): Promise<Row[]> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  return ((await db.execute(sql.raw(text))) as unknown as { rows: Row[] }).rows;
}
const send = (method: "post" | "put" | "patch" | "get", path: string, body?: object, org = orgId) =>
  request(app)[method](path).set("x-test-org-id", String(org)).send(body);

async function setToday(iso: string) {
  const { setSimulatedClockOffset } = await import("../../server/utils/clock");
  setSimulatedClockOffset(Date.parse(`${iso}T12:00:00Z`) - Date.now());
}
async function runCycle(day: string) {
  await setToday(day);
  const { runRentCycle } = await import("../../server/services/rentCycle");
  await runRentCycle();
}

let n = 0;
async function newProperty(over: { year?: number; flag?: boolean } = {}, org = orgId): Promise<number> {
  n += 1;
  const [p] = await q(
    `INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address, year_built, requires_lead_paint_disclosure)
     VALUES (${org}, '${tag}-${n}', 'Test', 'TX', '0.2', 'owned', '${n} Example Ln', ${over.year ?? "NULL"}, ${over.flag ?? "NULL"}) RETURNING id`,
  );
  return Number(p.id);
}

/** A draft with its tenant, through the real create routes. */
async function draftLease(over: Record<string, unknown> = {}, propertyId?: number) {
  const parcel = propertyId ?? (await newProperty());
  const tenant = await send("post", "/api/tenants", { firstName: "Pat", lastName: "Sample", status: "applicant" });
  expect(tenant.status, JSON.stringify(tenant.body)).toBe(201);
  const created = await send("post", "/api/leases", {
    propertyId: parcel, startDate: "2023-01-01", monthlyRentCents: 140_000, state: "TX",
    tenantIds: [tenant.body.tenant.id], ...over,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return { id: String(created.body.lease.id), parcel, created: created.body };
}
async function activeLease(over: Record<string, unknown> = {}, propertyId?: number) {
  const draft = await draftLease(over, propertyId);
  const activated = await send("post", `/api/leases/${draft.id}/activate`, {});
  expect(activated.status, JSON.stringify(activated.body)).toBe(200);
  return { ...draft, activated: activated.body };
}
const months = async (leaseId: string) =>
  (await q(`SELECT to_char(charged_for_month,'YYYY-MM') AS m FROM rent_charges WHERE lease_id='${leaseId}' ORDER BY 1`)).map((r) => String(r.m));
const rentDue = async (leaseId: string) =>
  (await send("get", "/api/rent-charges/scheduled-preview")).body.leases.find((l: { leaseId: string }) => l.leaseId === leaseId);

describe.runIf(realDbAvailable)("rent, stays and lead paint — real routes, real daily job, real database", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const [a] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning();
    const [b] = await db.insert(organizations).values({ name: `${tag}x`, slug: `${tag}x`, ownerId: `${tag}-x` } as never).returning();
    orgId = ours.orgId = a.id;
    otherOrgId = b.id;
    app = express();
    app.use(express.json());
    (await import("../../server/routes-rentals")).registerRentalRoutes(app);
    (await import("../../server/routes-rent-ledger")).registerRentLedgerRoutes(app);
    (await import("../../server/routes-rent-roll-import")).registerRentRollImportRoutes(app);
    (await import("../../server/routes-investor-analytics")).registerInvestorAnalyticsRoutes(app);
    (await import("../../server/routes-properties")).registerPropertyRoutes(app);
  }, 120_000);
  beforeEach(async () => { ours.late.length = 0; await setToday(TODAY); });
  afterEach(async () => {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(0);
  });
  afterAll(async () => {
    const { pool } = await import("../../server/db");
    for (const org of [orgId, otherOrgId]) {
      for (const t of ["reservations", "property_expenses", "security_deposits", "rent_payment_allocations", "rent_payments", "rent_charges", "lease_addendums", "lease_tenants", "rental_leases", "rental_units", "tenants", "audit_log", "properties"]) {
        await q(`DELETE FROM ${t} WHERE organization_id = ${org}`).catch(() => undefined);
      }
      await q(`DELETE FROM organizations WHERE id = ${org}`).catch(() => undefined);
    }
    await pool.end();
  });

  // ── Finding 2: a sitting tenant ──────────────────────────────────────────
  it("the daily job posts a sitting tenant's rent from the month the lease was entered, and the operator is told so", async () => {
    const { id, created, activated } = await activeLease();
    const rest = "rent on this lease from March 2027, and does not post the 50 months before that (January 2023 to February 2027); " +
      "post those yourself under Rent due on the Rent roll if the tenant still owes any.";
    expect(created.earlierStartNotice).toBe(`Once you activate it, Eighty Chains posts ${rest}`);
    expect(activated.earlierStartNotice).toBe(`Eighty Chains posts ${rest}`);
    await runCycle(TODAY);
    expect(await months(id)).toEqual(["2027-03"]);
    expect(ours.late.filter((l) => l === id)).toHaveLength(1);
    await runCycle("2027-05-02");
    expect(await months(id)).toEqual(["2027-03", "2027-04", "2027-05"]);
  });

  it("the earlier months stay on Rent due after the job has run, and post only from the month the operator picks", async () => {
    const { id } = await activeLease();
    // Before the job has posted anything, the plan is the whole tenancy, as it was.
    expect((await rentDue(id)).create).toHaveLength(51);
    await runCycle(TODAY);
    const due = await rentDue(id);
    expect(due.create).toEqual([]);
    expect(due.earlier).toHaveLength(50);
    expect([due.earlier[0].chargedForMonth, due.earlier[49].chargedForMonth]).toEqual(["2023-01-01", "2027-02-01"]);

    // Posting without a month, for the lease or for everything, adds none of them.
    for (const body of [{ leaseId: id }, {}]) expect((await send("post", "/api/rent-charges/generate-scheduled", body)).status).toBe(200);
    expect(await months(id)).toEqual(["2027-03"]);
    // A month for the whole account at once is refused.
    expect((await send("post", "/api/rent-charges/generate-scheduled", { fromMonth: "2027-01-01" })).status).toBe(422);

    const posted = await send("post", "/api/rent-charges/generate-scheduled", { leaseId: id, fromMonth: "2027-01-01" });
    expect(posted.body).toMatchObject({ inserted: 2, insertedTotalCents: 280_000 });
    expect(await months(id)).toEqual(["2027-01", "2027-02", "2027-03"]);
    expect((await rentDue(id)).earlier).toHaveLength(48);
    // Nothing the operator posted is taken away, and nothing earlier follows it.
    await runCycle("2027-04-02");
    expect(await months(id)).toEqual(["2027-01", "2027-02", "2027-03", "2027-04"]);
  });

  it("a lease that starts after it was entered posts from its start, with nothing to explain", async () => {
    const { id, created, activated } = await activeLease({ startDate: "2027-04-01" });
    expect([created.earlierStartNotice, activated.earlierStartNotice]).toEqual([null, null]);
    await runCycle(TODAY);
    expect(await months(id)).toEqual([]);
    await runCycle("2027-05-02");
    expect(await months(id)).toEqual(["2027-04", "2027-05"]);
  });

  it("a ledger that already begins earlier keeps going from there, gaps included", async () => {
    const { id } = await activeLease();
    await q(`INSERT INTO rent_charges (organization_id, lease_id, charged_for_month, due_date, amount_cents, balance_cents) VALUES (${orgId}, '${id}', '2026-12-01', '2026-12-01', 140000, 140000)`);
    await runCycle(TODAY);
    expect(await months(id)).toEqual(["2026-12", "2027-01", "2027-02", "2027-03"]);
  });

  it("renewing: the old lease still charges its remaining months, the new one takes over, no month lost or doubled", async () => {
    const { id } = await activeLease({ endDate: "2027-05-31" });
    const renewed = await send("post", `/api/leases/${id}/renew`, { newEndDate: "2028-05-31" });
    expect(renewed.status, JSON.stringify(renewed.body)).toBe(201);
    expect(renewed.body.earlierStartNotice).toBeNull();
    await runCycle("2027-07-02");
    expect(await months(id)).toEqual(["2027-03", "2027-04", "2027-05"]);
    expect(await months(renewed.body.lease.id)).toEqual(["2027-06", "2027-07"]);
  });

  it("a renewal recorded late keeps the months since the old lease ended, through two renewals", async () => {
    await setToday("2027-03-01");
    const { id } = await activeLease({ startDate: "2027-01-01", endDate: "2027-04-30" });
    // Entered in July: the term it records began in May, on a tenancy Eighty Chains has tracked since March.
    await setToday("2027-07-10");
    const second = await send("post", `/api/leases/${id}/renew`, { newEndDate: "2027-05-31" });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body.earlierStartNotice, "May is posted, so there is nothing to explain").toBeNull();
    const third = await send("post", `/api/leases/${second.body.lease.id}/renew`, { newEndDate: "2028-05-31" });
    expect(third.status, JSON.stringify(third.body)).toBe(201);
    await runCycle("2027-07-10");
    expect(await months(id)).toEqual(["2027-03", "2027-04"]);
    expect(await months(second.body.lease.id)).toEqual(["2027-05"]);
    expect(await months(third.body.lease.id)).toEqual(["2027-06", "2027-07"]);
  });

  it("a renewed lease counts back to the first month on the old ledger, not only to when the old one was entered", async () => {
    const { id } = await activeLease({ startDate: "2026-01-01", endDate: "2027-01-31" });
    await send("post", "/api/rent-charges/generate-scheduled", { leaseId: id, fromMonth: "2026-12-01" });
    const renewed = await send("post", `/api/leases/${id}/renew`, { newEndDate: "2028-01-31" });
    expect(renewed.status, JSON.stringify(renewed.body)).toBe(201);
    await runCycle(TODAY);
    expect(await months(id)).toEqual(["2026-12", "2027-01"]);
    expect(await months(renewed.body.lease.id)).toEqual(["2027-02", "2027-03"]);
  });

  it("a parent id that is not a renewal does not move the floor", async () => {
    await setToday("2027-01-05");
    const old = await activeLease();
    await setToday(TODAY);
    const { id } = await activeLease({ parentLeaseId: old.id });
    await runCycle(TODAY);
    expect(await months(id)).toEqual(["2027-03"]);
  });

  it("an imported lease never offers the seller's months", async () => {
    const parcel = await newProperty();
    const res = await send("post", `/api/parcels/${parcel}/rent-roll/import`, {
      state: "TX", units: [{ unit: "1A", tenantFirst: "Pat", tenantLast: "Sample", rentCents: 140_000, leaseStart: "2024-01-01" }],
    });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    const [lease] = await q(`SELECT id FROM rental_leases WHERE property_id=${parcel}`);
    await runCycle("2027-04-02");
    expect(await months(String(lease.id))).toEqual(["2027-03", "2027-04"]);
    expect(await rentDue(String(lease.id))).toBeUndefined();
  });

  it("asking Pax to post the rent posts no history either, and says so", async () => {
    const { id } = await activeLease();
    const { paxGenerateScheduledRentCharges } = await import("../../server/ai/buyHoldTools");
    const out = await paxGenerateScheduledRentCharges(orgId, "test-operator", { lease_id: id });
    expect(out.ok && out.data.inserted).toBe(1);
    expect(out.ok && out.data.message).toContain("Months from before Eighty Chains was tracking a lease are not posted this way");
    expect(await months(id)).toEqual(["2027-03"]);
  });

  // ── Finding 5: stays on the T-12 ─────────────────────────────────────────
  it("checked-out stays are their own T-12 income line by check-out; a missing payout is counted, never estimated", async () => {
    const parcel = await newProperty();
    const { id } = await activeLease({}, parcel);
    await q(`INSERT INTO rent_payments (organization_id, lease_id, received_at, amount_cents, payor_type) VALUES (${orgId}, '${id}', '2027-02-03', 100000, 'tenant')`);
    await q(`INSERT INTO property_expenses (organization_id, property_id, category, amount_cents, incurred_on, is_operating) VALUES (${orgId}, ${parcel}, 'repairs', 40000, '2027-02-10', true)`);
    const stay = async (guest: string, checkIn: string, checkOut: string, money: object, status: string, on = parcel, org = orgId) => {
      const res = await send("post", `/api/properties/${on}/reservations`, { guestName: guest, checkIn, checkOut, ...money, status }, org);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    };
    await stay("a", "2027-01-29", "2027-02-02", { grossBookingCents: 90_000, payoutCents: 80_000 }, "checked_out");
    await stay("b", "2027-02-10", "2027-02-12", { grossBookingCents: 55_000 }, "checked_out");
    await stay("c", "2027-02-14", "2027-02-16", { grossBookingCents: 70_000, payoutCents: 66_000 }, "cancelled");
    await stay("d", "2027-03-01", "2027-03-04", { payoutCents: 30_000 }, "booked");
    await stay("e", "2027-03-16", "2027-03-20", { payoutCents: 31_000 }, "booked");
    await stay("old", "2025-01-01", "2025-01-04", { payoutCents: 32_000 }, "checked_out");
    await stay("elsewhere", "2027-02-01", "2027-02-03", { payoutCents: 33_000 }, "checked_out", await newProperty());

    const res = await send("get", `/api/properties/${parcel}/t12`);
    const feb = res.body.months.find((m: { month: string }) => m.month === "2027-02");
    expect(feb).toMatchObject({ rentIncomeCents: 100_000, stayIncomeCents: 80_000, incomeCents: 180_000, noiCents: 140_000 });
    expect(res.body.totals).toMatchObject({ rentIncomeCents: 100_000, stayIncomeCents: 80_000, incomeCents: 180_000, noiCents: 140_000 });
    expect(res.body.stays).toEqual({ checkedOut: 2, withoutPayout: 1, notMarkedCheckedOut: 1 });
    expect((await send("get", `/api/properties/${parcel}/t12`, undefined, otherOrgId)).status).toBe(404);

    const { paxGetPropertyPerformance } = await import("../../server/ai/buyHoldTools");
    const pax = await paxGetPropertyPerformance(orgId, { property_id: parcel });
    expect(pax.ok && pax.data.t12).toMatchObject({ totals: { stayIncomeCents: 80_000, incomeCents: 180_000 } });
    expect(pax.ok && pax.data.staysLeftOut).toEqual([
      "1 checked-out stay(s) have no payout recorded, so they add nothing to income",
      "1 stay(s) whose check-out date has passed are not marked checked out, so they are not counted",
    ]);
    expect(pax.ok && pax.data.coverage).toContain("recorded payout of each checked-out short-term stay");
  });

  it("Pax does not say nothing is recorded when the only stays have no payout", async () => {
    const parcel = await newProperty();
    await send("post", `/api/properties/${parcel}/reservations`, { guestName: "z", checkIn: "2027-02-01", checkOut: "2027-02-03", status: "checked_out" });
    const { paxGetPropertyPerformance } = await import("../../server/ai/buyHoldTools");
    const pax = await paxGetPropertyPerformance(orgId, { property_id: parcel });
    expect(pax.ok).toBe(true);
    expect(pax.ok && pax.data.staysLeftOut).toHaveLength(1);
  });

  // ── Finding 6: lead paint ────────────────────────────────────────────────
  it("no year built: the lease goes ahead and says the rule could not be checked", async () => {
    const { created, activated } = await activeLease();
    expect([created.leadPaintUnchecked, activated.leadPaintUnchecked]).toEqual([true, true]);
  });

  it("the year saved to the property decides the gate, and the confirmation clears it", async () => {
    const { id, parcel } = await draftLease();
    expect((await send("put", `/api/properties/${parcel}`, { yearBuilt: 1950 }, otherOrgId)).status).toBe(404);
    expect((await send("put", `/api/properties/${parcel}`, { yearBuilt: 1950 })).status).toBe(200);
    const refused = await send("post", `/api/leases/${id}/activate`, {});
    expect(refused.status).toBe(400);
    expect(refused.body.details.code).toBe("LEAD_PAINT_DISCLOSURE_REQUIRED");
    expect(refused.body.message).toContain("Protect Your Family From Lead in Your Home");
    expect(refused.body.message, "no field names in a sentence a landlord reads").not.toMatch(/leadPaint|_/);
    const ok = await send("post", `/api/leases/${id}/activate`, { leadPaintDisclosureConfirmed: true });
    expect(ok.status).toBe(200);
    expect(ok.body.lease.leadPaintDisclosureAttachedAt).not.toBeNull();
    expect(ok.body.leadPaintUnchecked).toBe(false);
  });

  it("a corrected year replaces the old answer, one property at a time or in bulk", async () => {
    const parcel = await newProperty({ year: 1990, flag: false });
    const { id } = await draftLease({}, parcel);
    await send("put", `/api/properties/${parcel}`, { yearBuilt: 1950 });
    expect((await send("post", `/api/leases/${id}/activate`, {})).status).toBe(400);
    const { storage } = await import("../../server/storage");
    await storage.bulkUpdateProperties(orgId, [parcel], { yearBuilt: 1990 });
    const ok = await send("post", `/api/leases/${id}/activate`, {});
    expect(ok.status).toBe(200);
    expect(ok.body.leadPaintUnchecked).toBe(false);
  });

  it("renewing a pre-1978 home asks for the confirmation and takes it, on the renewal only", async () => {
    const { id, parcel } = await activeLease({ endDate: "2027-05-31" });
    await send("put", `/api/properties/${parcel}`, { yearBuilt: 1950 });
    const refused = await send("post", `/api/leases/${id}/renew`, { newEndDate: "2028-05-31" });
    expect([refused.status, refused.body.details.code]).toEqual([400, "LEAD_PAINT_DISCLOSURE_REQUIRED"]);
    const ok = await send("post", `/api/leases/${id}/renew`, { newEndDate: "2028-05-31", leadPaintDisclosureConfirmed: true });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body.lease.leadPaintDisclosureAttachedAt).not.toBeNull();
    expect(await q(`SELECT lead_paint_disclosure_attached_at AS at FROM rental_leases WHERE id='${id}'`)).toEqual([{ at: null }]);
  });
});
