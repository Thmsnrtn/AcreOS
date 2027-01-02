/**
 * A lease's part first or last month, charged at the amount the landlord and
 * tenant agreed. The real routes and the real scheduled posting, on a real
 * database. SYNTHETIC data.
 *
 * Nothing could charge one, so a tenant's $548 for 15 to 31 January was held as
 * credit and taken off February, which then read as half paid.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("partMonthRent.realdb.test.ts");

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("../../server/utils/logger", () => ({ logger: log }));
vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: ((req, res, next) => {
      const id = req.header("x-test-user");
      if (!id) return res.status(401).json({ error: "unauthorized" });
      Object.assign(req, { user: { id, email: `${id}@part-month.test` } });
      next();
    }) as express.RequestHandler,
  };
});
vi.mock("../../server/services/eventMeshPublisher", () => ({ eventMeshPublisher: { publish: async () => undefined } }));

type Row = Record<string, unknown>;
type Part = { chargedForMonth: string; maxCents: number; beforeTracking: boolean };

describe.runIf(realDbAvailable)("a part month of rent — real routes, real database", () => {
  const tag = `pmr${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const owner = `${tag}-owner`;
  const member = `${tag}-member`;
  const stranger = `${tag}-other`;
  let app: express.Express;
  let orgId = 0;
  let otherOrgId = 0;
  let n = 0;

  const q = async (text: string): Promise<Row[]> => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    return ((await db.execute(sql.raw(text))) as unknown as { rows: Row[] }).rows;
  };
  const send = async (method: "get" | "post" | "patch", path: string, body?: object, user = owner) =>
    request(app)[method](path).set("x-test-user", user).send(body);
  const ok = async (method: "get" | "post" | "patch", path: string, body?: object) => {
    const res = await send(method, path, body);
    expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
    return res.body;
  };
  const today = async (day: string) => {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(Date.parse(`${day}T12:00:00Z`) - Date.now());
  };

  /** A $1,000.00 lease from 2027-01-15, entered on 2027-01-10, on its own property. */
  async function lease(over: Record<string, unknown> = {}, property: Record<string, string> = {}) {
    n += 1;
    const sql = (v: unknown) => (v === null ? "NULL" : typeof v === "number" ? String(v) : `'${String(v)}'`);
    const p = { apn: `${tag}-${n}`, county: "Test", state: "TX", size_acres: "0.2", status: "owned", address: `${n} Example Ln`, city: "Austin", ...property };
    const [place] = await q(`INSERT INTO properties (organization_id, ${Object.keys(p).join(",")}) VALUES (${orgId}, ${Object.values(p).map(sql).join(",")}) RETURNING id`);
    const f = {
      status: "active", start_date: "2027-01-15", end_date: null, security_deposit_cents: 0, monthly_rent_cents: 100_000,
      state: "TX", created_at: "2027-01-10T12:00:00Z", property_id: Number(place.id), ...over,
    };
    const [l] = await q(`INSERT INTO rental_leases (organization_id, ${Object.keys(f).join(",")}) VALUES (${orgId}, ${Object.values(f).map(sql).join(",")}) RETURNING id`);
    return { id: String(l.id), propertyId: Number(place.id) };
  }
  const post = (leaseId: string, month: string, body: object | number = 54_800, user = owner) =>
    send("post", `/api/leases/${leaseId}/part-month-rent`, { month: `${month}-01`, ...(typeof body === "number" ? { amountCents: body } : body) }, user);
  const posted = async (leaseId: string, month: string, body: object | number = 54_800) => {
    const res = await post(leaseId, month, body);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body;
  };
  const refused = async (leaseId: string, month: string, body: object | number, code: string, says: string) => {
    const before = await charges(leaseId);
    const res = await post(leaseId, month, body);
    expect(res.status, JSON.stringify(res.body)).toBe(409);
    expect(res.body.error).toBe(code);
    expect(res.body.message).toContain(says);
    expect(await charges(leaseId), "nothing was written").toEqual(before);
  };
  const charges = (leaseId: string) => q(
    `SELECT to_char(charged_for_month,'YYYY-MM') AS month, amount_cents::int AS amount, paid_cents::int AS paid, balance_cents::int AS balance
     FROM rent_charges WHERE lease_id='${leaseId}' ORDER BY 1`);
  const row = async (leaseId: string, month: string) => (await charges(leaseId)).find((c) => c.month === month);
  const ledger = (leaseId: string) => ok("get", `/api/leases/${leaseId}/ledger`);
  const open = async (leaseId: string): Promise<string[]> => (await ledger(leaseId)).partMonths.open.map((p: Part) => p.chargedForMonth.slice(0, 7));
  const pay = (leaseId: string, amountCents: number, receivedAt: string) =>
    ok("post", `/api/leases/${leaseId}/payments`, { amountCents, receivedAt, method: "check", payorType: "tenant" });
  const credit = async (leaseId: string) => Number((await q(`SELECT coalesce(sum(unapplied_cents),0)::int AS c FROM rent_payments WHERE lease_id='${leaseId}'`))[0].c);
  /** Hold the leases until both requests are seen waiting for one, then let go. Their statuses. */
  async function together(leaseIds: string[], acts: Array<() => Promise<{ status: number }>>): Promise<number[]> {
    const { pool } = await import("../../server/db");
    const holder = await pool.connect();
    let running: Array<Promise<number>> = [];
    try {
      await holder.query("BEGIN");
      const { rows: [{ pid }] } = await holder.query("SELECT pg_backend_pid() AS pid");
      await holder.query("SELECT id FROM rental_leases WHERE id = ANY($1::uuid[]) FOR UPDATE", [leaseIds]);
      running = acts.map(async (act) => (await act()).status);
      // Waiting for this session, or queued behind one that is.
      await vi.waitFor(async () => {
        const { rows } = await pool.query(
          `WITH RECURSIVE w AS (SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
             UNION SELECT a.pid FROM pg_stat_activity a JOIN w ON w.pid = ANY(pg_blocking_pids(a.pid)))
           SELECT count(*)::int AS c FROM w`, [pid]);
        expect(rows[0].c).toBeGreaterThanOrEqual(2);
      }, { timeout: 20_000, interval: 50 });
    } finally {
      await holder.query("COMMIT");
      holder.release();
    }
    return Promise.all(running);
  }
  /** Exactly what the nightly job posts: months from when the lease was entered. */
  const nightly = async (throughDate: string, leaseId: string) => {
    const { generateScheduledCharges } = await import("../../server/services/rental/rentChargeGenerator");
    return generateScheduledCharges({ organizationId: orgId, throughDate, leaseId, fromTrackedMonth: true, realLeasesOnly: true });
  };

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, teamMembers } = await import("@shared/schema");
    const make = async (slug: string, ownerId: string) => {
      const [o] = await db.insert(organizations).values({ name: slug, slug, ownerId, timezone: "UTC" } as never).returning();
      await db.insert(teamMembers).values({ organizationId: o.id, userId: ownerId, role: "owner", isActive: true } as never);
      return o.id;
    };
    orgId = await make(`${tag}-a`, owner);
    otherOrgId = await make(`${tag}-b`, stranger);
    await db.insert(teamMembers).values({ organizationId: orgId, userId: member, role: "member", isActive: true } as never);
    app = express();
    app.use(express.json());
    (await import("../../server/routes-rentals")).registerRentalRoutes(app);
    (await import("../../server/routes-rent-ledger")).registerRentLedgerRoutes(app);
  }, 120_000);
  afterEach(async () => {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(0);
  });
  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    await deleteOrgRows(db, [orgId, otherOrgId]);
    await q(`DELETE FROM organizations WHERE id IN (${orgId}, ${otherOrgId})`).catch(() => undefined);
    await pool.end();
  }, 120_000);

  it("starts on the 15th, $548 agreed and paid: February still shows $1,000 owed", async () => {
    await today("2027-01-16");
    const l = await lease();
    expect(await open(l.id)).toEqual(["2027-01"]);
    log.info.mockClear();
    const done = await posted(l.id, "2027-01");
    expect(done).toMatchObject({ paidFromCreditCents: 0, heldCreditCents: 0, charge: { dueDate: "2027-01-15", chargeType: "base_rent", amountCents: 54_800, balanceCents: 54_800, hapPortionCents: null } });
    expect(log.info.mock.calls.some(([m, d]) => m === "[BH-3] part month rent charged" && d.userId === owner && d.amountCents === 54_800 && d.month === "2027-01-01")).toBe(true);
    await pay(l.id, 54_800, "2027-01-16");

    await nightly("2027-02-01", l.id);
    await nightly("2027-02-02", l.id);
    expect(await charges(l.id), "the job neither posts over it nor doubles it").toEqual([
      { month: "2027-01", amount: 54_800, paid: 54_800, balance: 0 },
      { month: "2027-02", amount: 100_000, paid: 0, balance: 100_000 },
    ]);
    expect((await ledger(l.id)).partMonths).toEqual({ open: [], nowWholeChargeIds: [] });
  });

  it("money already held for that month pays the new charge first", async () => {
    await today("2027-01-16");
    const l = await lease();
    await pay(l.id, 60_000, "2027-01-15");
    expect(await credit(l.id)).toBe(60_000);
    expect(await posted(l.id, "2027-01")).toMatchObject({ paidFromCreditCents: 54_800, heldCreditCents: 5_200, charge: { balanceCents: 0 } });
    await nightly("2027-02-01", l.id);
    expect(await row(l.id, "2027-02"), "only what was paid ahead comes off February").toMatchObject({ paid: 5_200, balance: 94_800 });
  });

  it("where the money already went to February, the part month is added as owed and February is left alone", async () => {
    await today("2027-02-10");
    const l = await lease();
    const { payment } = await pay(l.id, 54_800, "2027-01-15");
    await nightly("2027-02-01", l.id);
    expect(await row(l.id, "2027-02")).toMatchObject({ paid: 54_800, balance: 45_200 });
    expect(await posted(l.id, "2027-01")).toMatchObject({ paidFromCreditCents: 0, heldCreditCents: 0 });
    expect(await charges(l.id)).toEqual([
      { month: "2027-01", amount: 54_800, paid: 0, balance: 54_800 },
      { month: "2027-02", amount: 100_000, paid: 54_800, balance: 45_200 },
    ]);
    expect((await ledger(l.id)).totals.totalBalanceCents, "the total is right either way").toBe(100_000);
    // Voiding that payment and recording it again puts it where it belongs.
    await ok("post", `/api/rent-payments/${payment.id}/void`, { reason: "it was for January" });
    await pay(l.id, 54_800, "2027-01-15");
    expect(await row(l.id, "2027-01")).toMatchObject({ balance: 0 });
    expect(await row(l.id, "2027-02")).toMatchObject({ paid: 0, balance: 100_000 });
  });

  it("charging an old part first month doesn't post the years since", async () => {
    await today("2027-02-10");
    // A sitting tenant from 2023, entered in January with their real start date.
    const l = await lease({ start_date: "2023-05-15" });
    expect((await ledger(l.id)).partMonths.open).toMatchObject([{ chargedForMonth: "2023-05-01", beforeTracking: true }]);
    await posted(l.id, "2023-05", 20_000);
    await nightly("2027-02-10", l.id);
    expect((await charges(l.id)).map((c) => c.month)).toEqual(["2023-05", "2027-01", "2027-02"]);

    // And the same when a renewal looks back at the lease it came from.
    const old = await lease({ start_date: "2023-05-15", end_date: "2026-07-31", status: "renewed" });
    await posted(old.id, "2023-05", 20_000);
    const term = await lease({ start_date: "2026-08-01", parent_lease_id: old.id });
    await nightly("2027-02-10", term.id);
    expect((await charges(term.id)).map((c) => c.month)).toEqual(["2027-01", "2027-02"]);
  });

  it("the last part month is charged once it has begun, on a lease that has ended too", async () => {
    await today("2027-05-20");
    const l = await lease({ start_date: "2027-01-01", end_date: "2027-06-10", rent_due_day_of_month: 20 });
    await refused(l.id, "2027-06", 30_000, "MONTH_NOT_BEGUN", "June 2027 hasn't begun yet");
    expect(await open(l.id)).toEqual([]);
    await today("2027-06-12");
    const ended = await ok("post", `/api/leases/${l.id}/end`, { endDate: "2027-06-10", outcome: "ended" });
    expect(ended).toMatchObject({ unchargedPartMonth: "2027-06-01", fullChargeForPartialMonth: null });
    expect(await open(l.id)).toEqual(["2027-06"]);
    // Due on the 20th, which the lease never reached: due on its last day.
    expect((await posted(l.id, "2027-06", 30_000)).charge).toMatchObject({ dueDate: "2027-06-10" });
  });

  it("ending the lease doesn't call an agreed part month a full one", async () => {
    await today("2027-06-12");
    const l = await lease({ start_date: "2027-01-01", end_date: "2027-06-10" });
    await posted(l.id, "2027-06", 30_000);
    expect(await ok("post", `/api/leases/${l.id}/end`, { endDate: "2027-06-10", outcome: "ended" }))
      .toMatchObject({ unchargedPartMonth: null, fullChargeForPartialMonth: null });
  });

  it("due on the 20th, for a lease that starts on the 15th, is due on the 20th", async () => {
    await today("2027-01-16");
    const l = await lease({ rent_due_day_of_month: 20 });
    expect((await posted(l.id, "2027-01")).charge.dueDate).toBe("2027-01-20");
  });

  it("refuses what isn't a part month of a lease that charges rent, in plain words", async () => {
    await today("2027-02-10");
    const l = await lease();
    await refused(l.id, "2027-02", 50_000, "NOT_A_PART_MONTH", "February 2027 isn't a part month of this lease");
    await refused(l.id, "2027-01", 100_001, "MORE_THAN_A_FULL_MONTH", "can't be charged more than that month's full rent of $1,000.00");
    await refused((await lease({ start_date: "2027-01-01" })).id, "2027-01", 50_000, "NOT_A_PART_MONTH", "January 2027");
    await refused((await lease({ status: "draft" })).id, "2027-01", 50_000, "LEASE_IS_A_DRAFT", "still a draft");
    await refused((await lease({ end_date: "2027-01-10", status: "ended" })).id, "2027-01", 50_000, "LEASE_NEVER_STARTED", "ended before it started");
    await refused((await lease({}, { status: "deleted" })).id, "2027-01", 50_000, "PROPERTY_DELETED", "was deleted");
    await refused((await lease({}, { status: "sold", sold_date: "2026-12-20T12:00:00Z" })).id, "2027-01", 50_000, "PROPERTY_SOLD", "sold on 2026-12-20, before January 2027");
    await refused((await lease({}, { status: "sold" })).id, "2027-01", 50_000, "PROPERTY_SOLD", "no sold date");
    for (const amountCents of [0, -1, 10.5, "548"]) expect((await post(l.id, "2027-01", { amountCents })).status, String(amountCents)).toBe(422);
    for (const month of ["2027-01-15", "2027-13-01", "January"]) {
      expect((await send("post", `/api/leases/${l.id}/part-month-rent`, { month, amountCents: 100 })).status, month).toBe(422);
    }
    expect(await charges(l.id)).toEqual([]);
  });

  it("an owner or admin of the lease's own account, and nobody else", async () => {
    await today("2027-02-10");
    const l = await lease();
    expect((await post(l.id, "2027-01", 54_800, member)).status).toBe(403);
    expect((await post(l.id, "2027-01", 54_800, stranger)).status).toBe(404);
    expect((await post("not-a-lease", "2027-01")).status).toBe(404);
    expect(await charges(l.id)).toEqual([]);
  });

  it("once per month: a second press, two at once, and a voided one are all refused", async () => {
    await today("2027-01-20");
    const l = await lease();
    const { charge } = await posted(l.id, "2027-01");
    await refused(l.id, "2027-01", 54_800, "MONTH_ALREADY_CHARGED", "January 2027 is already charged");

    const two = await lease();
    const both = await together([two.id], [() => post(two.id, "2027-01", 54_800), () => post(two.id, "2027-01", 40_000)]);
    expect(both.sort()).toEqual([200, 409]);
    expect(await charges(two.id)).toHaveLength(1);

    // Undo works as for any charge, and the month then comes back from its own row.
    await ok("post", `/api/rent-charges/${charge.id}/void`, { reason: "typed wrong" });
    await refused(l.id, "2027-01", 50_000, "MONTH_WAS_VOIDED", "Use Charge again");
    expect(await open(l.id)).toEqual([]);
    await nightly("2027-01-31", l.id);
    expect(await row(l.id, "2027-01")).toMatchObject({ amount: 0, balance: 0 });
    await ok("post", `/api/rent-charges/${charge.id}/charge-again`, { amountCents: 50_000 });
    expect(await row(l.id, "2027-01")).toMatchObject({ amount: 50_000, balance: 50_000 });
  });

  it("the most is that month's rent with its increase, not the rent the lease started at", async () => {
    await today("2027-06-12");
    const l = await lease({ start_date: "2027-01-01", end_date: "2027-06-28" });
    await q(`INSERT INTO lease_rent_schedule (organization_id, lease_id, effective_month, step_type, amount_cents) VALUES (${orgId}, '${l.id}', '2027-06-01', 'fixed_amount', 120000)`);
    expect((await ledger(l.id)).partMonths.open).toMatchObject([{ maxCents: 120_000 }]);
    await refused(l.id, "2027-06", 120_001, "MORE_THAN_A_FULL_MONTH", "$1,200.00");
    await posted(l.id, "2027-06", 120_000);
  });

  it("a housing authority's part is asked for, never guessed", async () => {
    await today("2027-01-20");
    const l = await lease({ is_section_8: true, hap_portion_cents: 70_000, tenant_portion_cents: 30_000 });
    await refused(l.id, "2027-01", 54_800, "SPLIT_NEEDED", "how much the tenant pays");
    await refused(l.id, "2027-01", { amountCents: 54_800, hapPortionCents: 40_000, tenantPortionCents: 14_000 }, "SPLIT_DOES_NOT_ADD_UP", "$540.00, not $548.00");
    expect((await posted(l.id, "2027-01", { amountCents: 54_800, hapPortionCents: 40_000, tenantPortionCents: 14_800 })).charge)
      .toMatchObject({ hapPortionCents: 40_000, tenantPortionCents: 14_800 });
    expect((await ledger(l.id)).tenantShare).toMatchObject({ tenantCents: 14_800, housingAuthorityCents: 40_000, unassignedCents: 0 });
    await refused((await lease()).id, "2027-01", { amountCents: 54_800, hapPortionCents: 40_000, tenantPortionCents: 14_800 }, "SPLIT_NOT_USED", "No housing authority");
  });

  it("a late fee is worked out on it as on any rent", async () => {
    await today("2027-01-30");
    const l = await lease();
    const { charge } = await posted(l.id, "2027-01");
    const aging = (await ok("get", "/api/rent/aging")).charges.find((c: { id: string }) => c.id === charge.id);
    expect([Number(aging.balance_cents), aging.days_overdue]).toEqual([54_800, 15]);
    const { proposal } = await ok("get", `/api/rent-charges/${charge.id}/late-fee-proposal`);
    // Texas: at most 12% of the rent for a small building, here of the $548.00.
    expect(proposal.proposedFeeCents).toBeGreaterThan(0);
    expect(proposal.proposedFeeCents).toBeLessThanOrEqual(Math.round(54_800 * 0.12));
  });

  it("when a new term starts mid-month, the two leases together can't pass a full month", async () => {
    await today("2027-05-10");
    const l = await lease({ start_date: "2027-01-01", end_date: "2027-05-14" });
    await posted(l.id, "2027-05", 45_000);
    const res = await ok("post", `/api/leases/${l.id}/renew`, { newEndDate: "2028-05-14", newMonthlyRentCents: 110_000 });
    expect(res.unpostedChangeoverMonth, "the rest of May is still uncharged").toBe("2027-05-01");
    const term = res.lease.id as string;
    expect((await ledger(term)).partMonths.open).toMatchObject([{ chargedForMonth: "2027-05-01", maxCents: 65_000 }]);
    await refused(term, "2027-05", 65_001, "MORE_THAN_A_FULL_MONTH", "already charges $450.00 for May 2027");
    await posted(term, "2027-05", 65_000);

    // Nor when both are charged at the same moment.
    const old = await lease({ start_date: "2027-01-01", end_date: "2027-05-14", status: "renewed" });
    const newer = await lease({ start_date: "2027-05-15", parent_lease_id: old.id });
    const pair = await together([old.id, newer.id], [() => post(old.id, "2027-05", 60_000), () => post(newer.id, "2027-05", 60_000)]);
    expect(pair.sort()).toEqual([200, 409]);

    // A month already charged whole on the old lease leaves nothing for the new one.
    const whole = await lease({ start_date: "2027-01-01" });
    await ok("post", "/api/rent-charges/generate-scheduled", { throughDate: "2027-05-10", leaseId: whole.id });
    const next = await ok("post", `/api/leases/${whole.id}/renew`, { newStartDate: "2027-05-15", newEndDate: "2028-05-14" });
    expect(next.unpostedChangeoverMonth).toBeNull();
    expect(await open(next.lease.id)).toEqual([]);
    await refused(next.lease.id, "2027-05", 100, "MORE_THAN_A_FULL_MONTH", "already charges a full month's rent for May 2027");
  });

  it("if the lease's dates change so it isn't a part month any more, the charge stays and the ledger says so", async () => {
    await today("2027-06-12");
    const l = await lease({ start_date: "2027-01-01", end_date: "2027-06-10" });
    const { charge } = await posted(l.id, "2027-06", 30_000);
    await ok("patch", `/api/leases/${l.id}`, { endDate: "2027-08-31" });
    await nightly("2027-06-12", l.id);
    expect(await row(l.id, "2027-06")).toMatchObject({ amount: 30_000 });
    expect((await ledger(l.id)).partMonths).toEqual({ open: [], nowWholeChargeIds: [charge.id] });
    await ok("post", `/api/rent-charges/${charge.id}/void`, { reason: "they stayed" });
    await ok("post", `/api/rent-charges/${charge.id}/charge-again`, { amountCents: 100_000 });
    expect((await ledger(l.id)).partMonths.nowWholeChargeIds).toEqual([]);
  });

  it("Pax won't record a payment as credit while the part month is uncharged, and says how to charge it", async () => {
    await today("2027-01-16");
    const l = await lease();
    const { paxRecordRentPayment, paxGenerateScheduledRentCharges } = await import("../../server/ai/buyHoldTools");
    const args = { lease_id: l.id, amount_cents: 54_800, received_at: "2027-01-15" };
    const no = await paxRecordRentPayment(orgId, owner, args);
    expect(no).toMatchObject({ ok: false, refusal: { why: expect.stringContaining("January 2027"), unlock: expect.stringContaining("Post part month") } });
    expect(await q(`SELECT id FROM rent_payments WHERE lease_id='${l.id}'`)).toEqual([]);
    expect((await paxRecordRentPayment(orgId, owner, { ...args, amount_cents: 1_000, part_month_not_charged_ok: true })).ok).toBe(true);
    await posted(l.id, "2027-01");
    expect((await paxRecordRentPayment(orgId, owner, args)).ok).toBe(true);

    const other = await lease();
    const ran = await paxGenerateScheduledRentCharges(orgId, owner, { lease_id: other.id, through_date: "2027-01-31" });
    const skipped = (ran as unknown as { data: { skippedPartialPeriods: Row[] } }).data.skippedPartialPeriods;
    expect(skipped).toHaveLength(1);
    expect(String(skipped[0].reason)).toContain("Post part month");
    expect(JSON.stringify(skipped), "no amount for Pax to suggest").not.toMatch(/cents|100000/i);
  });
});
