/**
 * A rental's second month, end to end: the real routes, the real rent cycle and
 * expiry scan, a real database. SYNTHETIC data.
 *
 * Hunt 2026-12-21 (R1-R3): a lease past its end date went silent, leases were
 * named by an id, and a returned deposit could not be recorded.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("rentMonthTwo.realdb.test.ts");

const ours = vi.hoisted(() => ({ orgs: [] as number[], published: [] as Array<{ dedupeKey?: string }>, ledgerDown: false }));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/auth")>();
  return { ...original, isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: "test-operator" }; next(); } };
});
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>();
  return { ...original, getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = { id: Number(req.header("x-test-org-id")) }; next(); } };
});
// The jobs sweep EVERY org, on dates in 2027. `realLease` is the predicate both
// carry, so narrowing it to this file's orgs keeps their writes out of other files.
vi.mock("../../server/services/onboarding/sampleFilters", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/services/onboarding/sampleFilters")>();
  const { and, inArray } = await import("drizzle-orm");
  const { rentalLeases } = await import("@shared/schema");
  return { ...original, realLease: () => and(original.realLease(), inArray(rentalLeases.organizationId, ours.orgs)) };
});
vi.mock("../../server/services/eventMeshPublisher", () => ({
  eventMeshPublisher: {
    publish: async (channel: string, type: string, payload: { dedupeKey?: string }, opts: { orgId: number; publisher: string }) => {
      if (!ours.orgs.includes(opts.orgId)) throw new Error("another test file's org");
      if (ours.ledgerDown) throw new Error("mesh down");
      ours.published.push(payload);
      const { db } = await import("../../server/db");
      const { eventMeshEvents } = await import("@shared/schema");
      await db.insert(eventMeshEvents).values({ eventId: crypto.randomUUID(), channel, eventType: type, payload, publisher: opts.publisher, orgId: opts.orgId });
    },
  },
}));
vi.mock("../../server/services/rental/rentChargeGenerator", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/services/rental/rentChargeGenerator")>();
  return {
    ...original,
    generateScheduledCharges: async (args: Parameters<typeof original.generateScheduledCharges>[0]) =>
      original.generateScheduledCharges(ours.orgs.includes(args.organizationId) ? args : { ...args, organizationId: -1 }),
  };
});

import express from "express";
import request from "supertest";

const tag = `rmt${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;
let otherOrgId = 0;
let app: express.Express;

type Row = Record<string, unknown>;
async function q(text: string): Promise<Row[]> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  return ((await db.execute(sql.raw(text))) as unknown as { rows: Row[] }).rows;
}
const send = (method: "post" | "get" | "put", path: string, body?: object, org = orgId) =>
  request(app)[method](path).set("x-test-org-id", String(org)).send(body);

async function setNow(iso: string) {
  const { setSimulatedClockOffset } = await import("../../server/utils/clock");
  setSimulatedClockOffset(Date.parse(iso) - Date.now());
}
const setToday = (day: string) => setNow(`${day}T12:00:00Z`);

async function newTenant(firstName: string, lastName: string): Promise<string> {
  const res = await send("post", "/api/tenants", { firstName, lastName, status: "applicant" });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return String(res.body.tenant.id);
}

let n = 0;
/** An active lease from 2027-01-01, entered that day through the real routes. */
async function activeLease(over: Record<string, unknown> = {}) {
  await setToday("2027-01-01");
  n += 1;
  const [p] = await q(
    `INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address, city)
     VALUES (${orgId}, '${tag}-${n}', 'Test', 'TX', '0.2', 'owned', '${n} Example Ln', 'Austin') RETURNING id`,
  );
  const created = await send("post", "/api/leases", {
    propertyId: Number(p.id), unitLabel: "3B", startDate: "2027-01-01", endDate: "2027-02-28", monthlyRentCents: 140_000,
    securityDepositCents: 150_000, state: "TX", tenantIds: [await newTenant("Pat", "Sample")], ...over,
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = String(created.body.lease.id);
  expect((await send("post", `/api/leases/${id}/activate`, {})).status).toBe(200);
  return { id, parcel: Number(p.id), place: `${n} Example Ln, Austin · unit 3B` };
}
async function runCycle(day: string) {
  await setToday(day);
  const { runRentCycle } = await import("../../server/services/rentCycle");
  await runRentCycle();
}
async function scan(day: string, time = "12:00:00") {
  await setNow(`${day}T${time}Z`);
  const { runLeaseExpiryScan } = await import("../../server/services/leaseExpiryDetector");
  return runLeaseExpiryScan();
}
const months = async (leaseId: string) =>
  (await q(`SELECT to_char(charged_for_month,'YYYY-MM') AS m FROM rent_charges WHERE lease_id='${leaseId}' ORDER BY 1`)).map((r) => r.m);
const listed = async (leaseId: string, org = orgId) =>
  (await send("get", "/api/leases", undefined, org)).body.leases.find((l: { id: string }) => l.id === leaseId);
const alertsFor = (leaseId: string) =>
  q(`SELECT status, title, message FROM system_alerts WHERE organization_id=${orgId} AND type='lease_ended_undecided' AND metadata->>'leaseId'='${leaseId}' ORDER BY id`);

describe.runIf(realDbAvailable)("a rental's second month — real routes, real database", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const make = async (slug: string, timezone: string) =>
      (await db.insert(organizations).values({ name: slug, slug, ownerId: `${slug}-o`, timezone } as never).returning())[0].id;
    orgId = await make(tag, "America/Los_Angeles");
    otherOrgId = await make(`${tag}x`, "UTC");
    ours.orgs = [orgId, otherOrgId];
    const { registerRentalRoutes } = await import("../../server/routes-rentals");
    const { registerRentLedgerRoutes } = await import("../../server/routes-rent-ledger");
    app = express();
    app.use(express.json());
    registerRentalRoutes(app);
    registerRentLedgerRoutes(app);
    const { registerMoveInspectionRoutes } = await import("../../server/routes-move-inspections");
    registerMoveInspectionRoutes(app);
  }, 120_000);

  beforeEach(() => { ours.published.length = 0; ours.ledgerDown = false; });
  afterEach(async () => {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(0);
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

  // ── 1. Past the end ──────────────────────────────────────────────────────
  it("a lease past its end is reported on the leases list and beside the rent due, and only from the org's own next day", async () => {
    const { id, place } = await activeLease();
    await runCycle("2027-02-10");
    // 03:00 UTC on 1 March is the evening of 28 February in Los Angeles.
    await setNow("2027-03-01T03:00:00Z");
    expect((await listed(id)).pastEnd).toBeNull();

    await runCycle("2027-04-10");
    expect(await months(id), "nothing is posted past the end").toEqual(["2027-01", "2027-02"]);
    const pastEnd = { endDate: "2027-02-28", rentPostedThrough: "2027-02-01" };
    expect((await listed(id)).pastEnd).toEqual(pastEnd);
    const due = (await send("get", "/api/rent-charges/scheduled-preview")).body;
    expect(due.pastEnd).toContainEqual({ leaseId: id, label: `${place} · Pat Sample`, ...pastEnd });
    expect((await send("get", "/api/rent-charges/scheduled-preview", undefined, otherOrgId)).body.pastEnd).toEqual([]);
  });

  it("a month-to-month renewal back-fills the missed months once, then keeps posting", async () => {
    const { id } = await activeLease();
    await runCycle("2027-02-10");
    await setToday("2027-04-10");
    expect((await send("post", `/api/leases/${id}/renew`, {})).status, "leaving the end date out is not month to month").toBe(422);
    const res = await send("post", `/api/leases/${id}/renew`, { newEndDate: null });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ currentLeaseEndDate: "2027-02-28", unpostedChangeoverMonth: null, earlierStartNotice: null });
    expect(res.body.lease).toMatchObject({ startDate: "2027-03-01", endDate: null, status: "active" });
    const next = String(res.body.lease.id);
    expect(await q(`SELECT title FROM lease_addendums WHERE lease_id='${id}'`)).toEqual([{ title: "Renewal — month to month" }]);

    await runCycle("2027-04-10");
    await runCycle("2027-04-11");
    expect([...(await months(id)), ...(await months(next))]).toEqual(["2027-01", "2027-02", "2027-03", "2027-04"]);
    await runCycle("2027-06-01");
    expect(await months(id)).toEqual(["2027-01", "2027-02"]);
    expect(await months(next)).toEqual(["2027-03", "2027-04", "2027-05", "2027-06"]);
    expect((await listed(next)).pastEnd).toBeNull();
    expect((await listed(id)).pastEnd, "the renewed lease is settled").toBeNull();
  });

  it("alerts once per ended lease, not daily, and closes the alert when the lease is settled", async () => {
    const { id, parcel, place } = await activeLease();
    await scan("2027-03-01", "03:00:00");
    expect(await alertsFor(id), "still the evening of the last day in Los Angeles").toEqual([]);
    await scan("2027-03-01");
    await scan("2027-03-02");
    const raised = await alertsFor(id);
    expect(raised).toHaveLength(1);
    expect(raised[0].status).toBe("new");
    expect(raised[0].title).toContain(place);
    expect(raised[0].message).toContain("ended 2027-02-28 and is still marked active");
    expect(raised[0].message).toContain("renew it");

    // Resolved by hand and swept away after 30 days, and still not decided.
    await q(`DELETE FROM system_alerts WHERE organization_id=${orgId} AND metadata->>'leaseId'='${id}'`);
    await scan("2027-04-10");
    expect(await alertsFor(id), "still once").toEqual([]);

    const settled = await activeLease();
    await scan("2027-03-05");
    expect((await alertsFor(settled.id)).map((a) => a.status)).toEqual(["new"]);
    expect((await send("post", `/api/leases/${settled.id}/renew`, { newEndDate: null })).status).toBe(201);
    expect((await alertsFor(settled.id)).map((a) => a.status)).toEqual(["resolved"]);

    // The mesh ledger being down must not turn one alert into one a day.
    const third = await activeLease();
    ours.ledgerDown = true;
    await scan("2027-03-06");
    await scan("2027-03-07");
    expect(await alertsFor(third.id)).toHaveLength(1);
    await q(`UPDATE properties SET status='deleted' WHERE id=${parcel}`);
  });

  // ── 2. Names ─────────────────────────────────────────────────────────────
  it("names a lease by address, unit and tenants, primary first, and never by another account's tenant", async () => {
    const first = await newTenant("Sam", "Ortiz");
    const second = await newTenant("Lee", "Chan");
    const { id, place } = await activeLease({ tenantIds: [first, second], endDate: "2027-12-31" });
    await q(`UPDATE lease_tenants SET is_primary = (tenant_id = '${second}') WHERE lease_id='${id}'`);
    const label = `${place} · Lee Chan and Sam Ortiz`;
    expect((await listed(id)).label).toBe(label);

    const due = (await send("get", "/api/rent-charges/scheduled-preview")).body.leases.find((l: { leaseId: string }) => l.leaseId === id);
    expect(due.label).toBe(label);
    await runCycle("2027-01-05");
    const owed = (await send("get", "/api/rent/aging")).body.charges.find((c: { lease_id: string }) => c.lease_id === id);
    expect(owed.lease_label).toBe(label);

    await q(`UPDATE tenants SET organization_id=${otherOrgId} WHERE id='${second}'`);
    expect((await listed(id)).label).toBe(`${place} · Sam Ortiz`);
    await q(`DELETE FROM lease_tenants WHERE lease_id='${id}'`);
    expect((await listed(id)).label).toBe(`${place} · no tenant attached`);
    expect(await listed(id, otherOrgId)).toBeUndefined();
  });

  // ── 3. Deposit ───────────────────────────────────────────────────────────
  const putReturn = (id: string, body: object, org = orgId) => send("put", `/api/leases/${id}/security-deposit/return`, body, org);
  const back = (on: string, amountCents: number, more: object = {}) => ({ returned: { on, amountCents }, statement: null, kept: [], ...more });
  async function endedLease(over: Record<string, unknown> = {}) {
    const lease = await activeLease(over);
    await setToday("2027-03-17");
    expect((await send("post", `/api/leases/${lease.id}/end`, { endDate: "2027-02-28", outcome: "ended" })).status).toBe(200);
    return lease;
  }

  it("records a return and a statement, corrects them, and clears them; no payment is written", async () => {
    const { id } = await endedLease();
    const res = await putReturn(id, back("2027-03-10", 120_000, {
      statement: { on: "2027-03-11", method: "mail" }, kept: [{ description: "Carpet cleaning", amountCents: 30_000 }],
    }));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const row = async () => (await q(`SELECT refunded_at::text AS returned, refund_cents::int AS cents, deductions_total_cents::int AS kept,
      to_char(disposition_letter_delivered_at AT TIME ZONE 'UTC','YYYY-MM-DD') AS letter, disposition_letter_delivery_method AS how, held_cents::int AS held
      FROM security_deposits WHERE lease_id='${id}'`))[0];
    expect(await row()).toEqual({ returned: "2027-03-10", cents: 120_000, kept: 30_000, letter: "2027-03-11", how: "mail", held: 150_000 });
    // 2026-12-28: the view also says whether a deposit is missing and whether
    // the amounts kept came from an inspection. Neither here.
    expect((await listed(id)).deposit).toEqual({
      // 2026-12-28: the security deposit alone is given too, so its amount can be corrected.
      totalCents: 150_000, securityCents: 150_000, securityMissing: false, fromInspection: false,
      record: {
        returned: { on: "2027-03-10", amountCents: 120_000 }, statement: { on: "2027-03-11", method: "mail" },
        kept: [{ description: "Carpet cleaning", amountCents: 30_000 }],
      },
    });

    expect((await putReturn(id, back("2027-03-12", 150_000))).status).toBe(200);
    expect(await row()).toEqual({ returned: "2027-03-12", cents: 150_000, kept: 0, letter: null, how: null, held: 150_000 });
    expect((await putReturn(id, { returned: null, statement: null, kept: [] })).status).toBe(200);
    expect(await row()).toEqual({ returned: null, cents: null, kept: 0, letter: null, how: null, held: 150_000 });
    expect(await q(`SELECT 1 FROM rent_payments WHERE lease_id='${id}'`)).toEqual([]);
  });

  it("refuses a date outside the move-out and the org's own today, too much money, an unexplained amount and another account", async () => {
    const { id } = await endedLease();
    const code = async (body: object) => { const r = await putReturn(id, body); return [r.status, r.body.details?.code]; };
    expect(await code(back("2027-02-27", 100))).toEqual([422, "DEPOSIT_DATE_BEFORE_MOVE_OUT"]);
    expect(await code(back("2027-03-10", 150_001))).toEqual([422, "DEPOSIT_MORE_THAN_HELD"]);
    // 03:00 UTC on the 18th is still the 17th in Los Angeles.
    await setNow("2027-03-18T03:00:00Z");
    expect(await code(back("2027-03-18", 100))).toEqual([422, "DEPOSIT_DATE_IN_FUTURE"]);
    expect((await putReturn(id, back("2027-03-10", 100, { kept: [{ description: " ", amountCents: 5 }] }))).status).toBe(422);
    expect((await putReturn(id, back("2027-02-30", 100))).status).toBe(422);
    expect((await putReturn(id, back("2027-03-10", 100), otherOrgId)).status).toBe(404);
    expect((await listed(id)).deposit.record).toEqual({ returned: null, statement: null, kept: [] });
    expect((await putReturn(id, back("2027-03-17", 100))).status).toBe(200);
  });

  it("working the deposit out from a walk-through never overwrites what was recorded", async () => {
    const { id, parcel } = await endedLease();
    const made = await send("post", `/api/properties/${parcel}/inspections`, { leaseId: id, kind: "move_out", inspectionDate: "2027-03-14" });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const inspection = made.body.inspection.id;
    const reconcile = () => send("post", `/api/inspections/${inspection}/reconcile-deposit`, { deductions: [{ description: "Blinds", amountCents: 50_000 }] });
    const stored = async () => (await q(`SELECT refund_cents::int AS cents, deductions, move_out_inspection_id AS walk FROM security_deposits WHERE lease_id='${id}'`))[0];

    // The money went back before the walk-through, and the lease's own end date is the limit.
    expect((await putReturn(id, back("2027-03-10", 120_000))).status).toBe(200);
    const recorded = await stored();
    const refused = await reconcile();
    expect([refused.status, refused.body.details?.code]).toEqual([409, "DEPOSIT_ALREADY_RECORDED"]);
    expect(await stored()).toEqual(recorded);
    expect((await listed(id)).deposit.record.returned).toEqual({ on: "2027-03-10", amountCents: 120_000 });
    expect((await q(`SELECT damages_total_cents::int AS damages FROM move_inspections WHERE id='${inspection}'`))[0].damages ?? 0).toBe(0);

    expect((await putReturn(id, { returned: null, statement: { on: "2027-03-15", method: "mail" }, kept: [{ description: "Flooring", amountCents: 200_000 }] })).status).toBe(200);
    expect((await reconcile()).status, "a delivered statement stands too").toBe(409);

    expect((await putReturn(id, { returned: null, statement: null, kept: [] })).status).toBe(200);
    const worked = await reconcile();
    expect([worked.status, worked.body.refundCents]).toEqual([200, 100_000]);
    expect((await listed(id)).deposit.record.returned, "worked out is not returned").toBeNull();
  });

  it("the pet deposit counts as money held", async () => {
    const { id } = await endedLease({ petDepositCents: 30_000 });
    expect((await listed(id)).deposit.totalCents).toBe(180_000);
    expect((await putReturn(id, back("2027-03-10", 180_001))).body.details.code).toBe("DEPOSIT_MORE_THAN_HELD");
    expect((await putReturn(id, back("2027-03-10", 180_000))).status).toBe(200);
  });

  it("no deposit and a running lease are refused; a deposit whose record was never opened gets one", async () => {
    const zero = await endedLease({ securityDepositCents: 0 });
    expect((await putReturn(zero.id, back("2027-03-10", 100))).body.details.code).toBe("DEPOSIT_NONE_RECORDED");
    expect((await listed(zero.id)).deposit.totalCents).toBe(0);
    const running = await activeLease({ endDate: "2027-12-31" });
    await setToday("2027-03-17");
    expect((await putReturn(running.id, back("2027-03-10", 100))).body.details.code).toBe("DEPOSIT_TENANCY_NOT_OVER");
    const old = await endedLease();
    await q(`DELETE FROM security_deposits WHERE lease_id='${old.id}'`);
    expect((await putReturn(old.id, back("2027-03-10", 150_000))).status).toBe(200);
    expect((await listed(old.id)).deposit.record.returned).toEqual({ on: "2027-03-10", amountCents: 150_000 });
  });
});
