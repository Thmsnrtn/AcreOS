/**
 * When a rented property is sold, no rent is charged for a month that starts
 * after the sale, and the landlord is asked to end the lease (founder decision
 * 2026-12-30). The real daily job, the real routes and a real database.
 * SYNTHETIC data.
 *
 *  - The month the sale falls in is charged whole, as before (2026-12-08: no
 *    part month is ever made up).
 *  - What is on the ledger stays, stays owed, and can be paid.
 *  - The lease is not ended. The sold mark taken off, or its date moved later,
 *    and the months in between are charged by the next run.
 *  - Sold with no date: nothing new until the date is given.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("rentStopsWhenSold.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: ((req, res, next) => {
      const id = req.header("x-test-user");
      if (!id) return res.status(401).json({ error: "unauthorized" });
      Object.assign(req, { user: { id, email: `${id}@rent-sold.test` } });
      next();
    }) as express.RequestHandler,
  };
});

type Row = Record<string, unknown>;

describe.runIf(realDbAvailable)("rent on a sold property — real job, real routes, real database", () => {
  const tag = `rsw${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const owner = `${tag}-owner`;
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
  const ok = async (method: "get" | "post" | "put", path: string, body?: object, user = owner) => {
    const res = await request(app)[method](path).set("x-test-user", user).send(body);
    expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
    return res.body;
  };
  const setToday = async (day: string) => {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(Date.parse(`${day}T12:00:00Z`) - Date.now());
  };
  /** The daily job on that day. */
  const cycle = async (day: string) => {
    await setToday(day);
    const { runRentCycle } = await import("../../server/services/rentCycle");
    expect((await runRentCycle()).errors).toBe(0);
  };
  const scan = async (day: string) => {
    await setToday(day);
    const { runLeaseExpiryScan } = await import("../../server/services/leaseExpiryDetector");
    return runLeaseExpiryScan();
  };
  /** A lease at $1,000 a month from 2027-01-01, month to month, on its own property. */
  async function lease(over: Record<string, string | null> = {}, org = orgId) {
    n += 1;
    const [p] = await q(
      `INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address, city)
       VALUES (${org}, '${tag}-${n}', 'Test', 'TX', '0.2', 'owned', '${n} Example Ln', 'Austin') RETURNING id`,
    );
    const f = { status: "active", start_date: "2027-01-01", end_date: null, ...over };
    const [l] = await q(
      `INSERT INTO rental_leases (organization_id, property_id, monthly_rent_cents, state, ${Object.keys(f).join(",")})
       VALUES (${org}, ${p.id}, 100000, 'TX', ${Object.values(f).map((v) => (v === null ? "NULL" : `'${v}'`)).join(",")}) RETURNING id`,
    );
    return { id: String(l.id), propertyId: Number(p.id) };
  }
  const months = async (leaseId: string) =>
    (await q(`SELECT to_char(charged_for_month,'YYYY-MM') AS m FROM rent_charges WHERE lease_id='${leaseId}' ORDER BY 1`)).map((r) => r.m);
  /** The landlord edits the property on its own page. */
  const property = (id: number, body: object, user = owner) => ok("put", `/api/properties/${id}`, body, user);
  const sold = (id: number, soldDate: string | null) => property(id, { status: "sold", soldDate });
  const listed = async (leaseId: string) => (await ok("get", "/api/leases")).leases.find((l: { id: string }) => l.id === leaseId);
  const alerts = (leaseId: string) =>
    q(`SELECT organization_id::int AS org, status, title, message FROM system_alerts WHERE type='lease_property_sold' AND metadata->>'leaseId'='${leaseId}' ORDER BY id`);

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, teamMembers } = await import("@shared/schema");
    const make = async (slug: string, ownerId: string) => {
      const [o] = await db.insert(organizations).values({ name: slug, slug, ownerId, timezone: "America/Chicago" } as never).returning();
      await db.insert(teamMembers).values({ organizationId: o.id, userId: ownerId, role: "owner", isActive: true } as never);
      return o.id;
    };
    orgId = await make(`${tag}-a`, owner);
    otherOrgId = await make(`${tag}-b`, stranger);
    app = express();
    app.use(express.json());
    (await import("../../server/routes-rentals")).registerRentalRoutes(app);
    (await import("../../server/routes-rent-ledger")).registerRentLedgerRoutes(app);
    (await import("../../server/routes-rent-roll-import")).registerRentRollImportRoutes(app);
    (await import("../../server/routes-properties")).registerPropertyRoutes(app);
    (await import("../../server/routes-deals")).registerDealRoutes(app as never);
  }, 120_000);
  afterEach(async () => {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(0);
  });
  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    await new Promise((r) => setTimeout(r, 1000));
    // audit_log is hash-chained and stays; its organization then stays as an empty shell.
    await deleteOrgRows(db, [orgId, otherOrgId]).catch(() => undefined);
    await pool.end();
  }, 120_000);

  it.each([
    ["on the 1st: that month is charged", "2027-02-01", ["2027-01", "2027-02"]],
    ["mid-month: the month it falls in is charged whole", "2027-02-17", ["2027-01", "2027-02"]],
    ["on the last day: the next month is not", "2027-01-31", ["2027-01"]],
  ])("the daily job, sold %s", async (_n, day, expected) => {
    const l = await lease();
    const still = await lease();
    await cycle("2027-01-10");
    await sold(l.propertyId, day);
    for (const run of ["2027-02-10", "2027-03-10", "2027-04-10"]) await cycle(run);
    expect(await months(l.id)).toEqual(expected);
    expect(await months(still.id), "a property that was not sold").toEqual(["2027-01", "2027-02", "2027-03", "2027-04"]);
    expect((await q(`SELECT status FROM rental_leases WHERE id='${l.id}'`))[0].status).toBe("active");
  });

  it("closing the sale deal is enough: the job stops by the deal's closing date", async () => {
    const l = await lease();
    await cycle("2027-02-20");
    const [d] = await q(`INSERT INTO deals (organization_id, property_id, type, status, accepted_amount, closing_date)
      VALUES (${orgId}, ${l.propertyId}, 'disposition', 'in_escrow', '210000', '2027-02-18') RETURNING id`);
    await ok("put", `/api/deals/${d.id}`, { status: "closed" });
    expect((await listed(l.id)).soldProperty).toEqual({ soldOn: "2027-02-18", endDate: null, propertyId: l.propertyId });
    await cycle("2027-04-10");
    expect(await months(l.id)).toEqual(["2027-01", "2027-02"]);
  });

  it("the sold mark comes off, or its date moves later: the months in between are charged by the next run", async () => {
    const back = await lease();
    const later = await lease();
    await cycle("2027-01-10");
    await sold(back.propertyId, "2027-01-20");
    await sold(later.propertyId, "2027-01-20");
    await cycle("2027-04-10");
    expect([await months(back.id), await months(later.id)]).toEqual([["2027-01"], ["2027-01"]]);
    await property(back.propertyId, { status: "owned" });
    await sold(later.propertyId, "2027-03-05");
    await cycle("2027-05-10");
    expect(await months(back.id)).toEqual(["2027-01", "2027-02", "2027-03", "2027-04", "2027-05"]);
    expect(await months(later.id)).toEqual(["2027-01", "2027-02", "2027-03"]);
  });

  it("sold with no date: nothing new is charged and the date is asked for; once given, rent is charged up to it", async () => {
    const l = await lease();
    await cycle("2027-01-10");
    await sold(l.propertyId, null);
    await cycle("2027-04-10");
    expect(await months(l.id)).toEqual(["2027-01"]);
    expect((await listed(l.id)).soldProperty).toEqual({ soldOn: null, endDate: null, propertyId: l.propertyId });
    await scan("2027-04-10");
    expect((await alerts(l.id)).map((a) => a.message)).toEqual([expect.stringContaining("Add the sold date")]);

    await sold(l.propertyId, "2027-03-15");
    await cycle("2027-04-11");
    expect(await months(l.id)).toEqual(["2027-01", "2027-02", "2027-03"]);
  });

  it("rent already charged stays, is still late and can be paid; no month that was never charged is chased", async () => {
    const l = await lease();
    await cycle("2027-01-10");
    // Posted ahead by the landlord, before the sale was known.
    await ok("post", "/api/rent-charges/generate-scheduled", { throughDate: "2027-03-31", leaseId: l.id });
    await sold(l.propertyId, "2027-01-20");
    await cycle("2027-05-20");
    expect(await months(l.id)).toEqual(["2027-01", "2027-02", "2027-03"]);
    const { loadOpenRentCharges } = await import("../../server/services/rental/rentCollection");
    // What a tenant's payment page and every late notice are worked out from.
    expect((await loadOpenRentCharges(orgId, l.id)).map((c) => String(c.chargedForMonth).slice(0, 7))).toEqual(["2027-01", "2027-02", "2027-03"]);
    const late = await q(`SELECT payload->>'dueDate' AS due FROM event_mesh_events WHERE channel='rent:late' AND payload->>'leaseId'='${l.id}' ORDER BY 1`);
    expect(late.map((r) => String(r.due).slice(0, 7))).toEqual(["2027-01", "2027-02", "2027-03"]);
    await ok("post", `/api/leases/${l.id}/payments`, { amountCents: 100_000, receivedAt: "2027-05-20", method: "check", payorType: "tenant" });
    expect((await loadOpenRentCharges(orgId, l.id)).map((c) => String(c.chargedForMonth).slice(0, 7))).toEqual(["2027-02", "2027-03"]);
  });

  it("the same stop on Rent due, on a chosen first month, by Pax, on a renewed lease, on the receipt's next due date and in the forecast", async () => {
    const l = await lease();
    const renewed = await lease({ status: "renewed", end_date: "2027-06-30" });
    await setToday("2027-04-10");
    for (const x of [l, renewed]) await sold(x.propertyId, "2027-02-10");
    const due = await ok("get", `/api/rent-charges/scheduled-preview?leaseId=${l.id}`);
    expect(due.leases[0].create.map((c: { chargedForMonth: string }) => c.chargedForMonth)).toEqual(["2027-01-01", "2027-02-01"]);
    await ok("post", "/api/rent-charges/generate-scheduled", { leaseId: l.id, fromMonth: "2027-02-01" });
    expect(await months(l.id)).toEqual(["2027-02"]);
    await cycle("2027-04-10");
    expect(await months(renewed.id)).toEqual(["2027-01", "2027-02"]);

    const { paxGenerateScheduledRentCharges } = await import("../../server/ai/buyHoldTools");
    const byPax = await paxGenerateScheduledRentCharges(orgId, owner, { lease_id: l.id, through_date: "2027-12-31" });
    expect(JSON.stringify(byPax)).toContain("on a property marked sold");
    expect(await months(l.id)).toEqual(["2027-02"]);

    const { cashFlowForecasterService } = await import("../../server/services/cashFlowForecaster");
    expect(await cashFlowForecasterService.projectPropertyIncome(l.propertyId, orgId, 6)).toEqual([]);
    const kept = await lease();
    expect(await cashFlowForecasterService.projectPropertyIncome(kept.propertyId, orgId, 6)).toHaveLength(6);

    await ok("post", `/api/leases/${l.id}/payments`, { amountCents: 100_000, receivedAt: "2027-04-10", method: "check", payorType: "tenant" });
    const { previewScheduledCharges } = await import("../../server/services/rental/rentChargeGenerator");
    expect((await previewScheduledCharges({ organizationId: orgId, leaseId: l.id, throughDate: "2029-12-31" })).chargeCount).toBe(0);
  });

  it("a rent roll imported onto a sold property is charged no month after the sale", async () => {
    await setToday("2027-04-10");
    const charged = async (soldDate: string | null, status = "sold") => {
      const { propertyId } = await lease({ status: "ended", end_date: "2027-01-31" });
      await property(propertyId, { status, ...(status === "sold" ? { soldDate } : {}) });
      const roll = {
        state: "TX",
        units: [
          { unit: "A", tenantFirst: "Pat", tenantLast: "Sample", rentCents: 120000 },
          { unit: "B", tenantFirst: "Lee", tenantLast: "Sample", rentCents: 120000, leaseStart: "2026-06-01" },
        ],
      };
      // 2027-01-01: the preview names the same rows the import does.
      const preview = await ok("post", `/api/parcels/${propertyId}/rent-roll/preview`, roll);
      const res = await ok("post", `/api/parcels/${propertyId}/rent-roll/import`, roll);
      expect(preview.rowsLeftOut).toEqual(res.rowsLeftOut);
      const message = "the property is marked sold, so the lease is added but this month's rent isn't charged.";
      expect(res.rowsLeftOut).toEqual(res.soldPropertyLeases === 0 ? [] : [
        { row: 1, unit: "A", reason: "property_sold", message }, { row: 2, unit: "B", reason: "property_sold", message },
      ]);
      return [res.createdLeases, res.createdCharges, res.soldPropertyLeases];
    };
    expect(await charged("2027-03-20")).toEqual([2, 0, 2]);
    expect(await charged(null)).toEqual([2, 0, 2]);
    expect(await charged("2027-04-02")).toEqual([2, 2, 0]);
    expect(await charged(null, "owned")).toEqual([2, 2, 0]);
  });

  it("the landlord is asked once per sold date, in their own account, until the lease is ended", async () => {
    const l = await lease();
    const elsewhere = await lease({}, otherOrgId);
    const kept = await lease();
    const over = await lease({ end_date: "2027-01-31" });
    await setToday("2027-02-10");
    await sold(over.propertyId, "2027-02-05");
    await sold(l.propertyId, "2027-02-05");
    await property(elsewhere.propertyId, { status: "sold", soldDate: "2027-02-06" }, stranger);
    await scan("2027-02-10");
    await scan("2027-02-11");
    const [ask, ...more] = await alerts(l.id);
    expect(more).toEqual([]);
    expect(ask).toMatchObject({ org: orgId, status: "new", title: expect.stringContaining(`Property sold, lease still running: `) });
    expect(ask.message).toContain("sold on 2027-02-05, so new rent charges have stopped");
    expect(await alerts(elsewhere.id)).toMatchObject([{ org: otherOrgId }]);
    expect(await alerts(kept.id)).toEqual([]);
    expect(await alerts(over.id), "past its end, which has its own ask").toEqual([]);
    // Today lists it, with a link to where the lease is ended.
    const { CUSTOMER_ALERT_TYPES } = await import("@shared/alerts/customerAlertTypes");
    const { ACCOUNT_ALERT_LINKS } = await import("../../server/services/today/accountItems");
    expect(CUSTOMER_ALERT_TYPES).toContain("lease_property_sold");
    expect(ACCOUNT_ALERT_LINKS.lease_property_sold.href).toBe("/leases");

    // The date was wrong: that ask closes and the right one is made.
    await sold(l.propertyId, "2027-02-08");
    await scan("2027-02-12");
    expect((await alerts(l.id)).map((a) => a.status)).toEqual(["resolved", "new"]);
    await ok("post", `/api/leases/${l.id}/end`, { endDate: "2027-02-08", outcome: "ended" });
    expect((await alerts(l.id)).map((a) => a.status)).toEqual(["resolved", "resolved"]);
    expect((await listed(l.id)).soldProperty).toBeNull();

    await property(elsewhere.propertyId, { status: "owned" }, stranger);
    await scan("2027-02-13");
    expect((await alerts(elsewhere.id)).map((a) => a.status), "no longer sold").toEqual(["resolved"]);
  });
});
