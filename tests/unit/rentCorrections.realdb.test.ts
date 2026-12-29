/**
 * Correcting a rental's ledger: void a rent charge, waive its late fee, add a
 * deposit left off the lease, clear a deposit record without losing the
 * inspection's amounts, and say so when a sold property's lease still charges.
 * The real routes and the real scheduled posting, on a real database.
 * SYNTHETIC data.
 *
 * Every case reads back what the operator would see through the same routes the
 * Rent roll and Leases pages use, plus the stored cents.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("rentCorrections.realdb.test.ts");

const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("../../server/utils/logger", () => ({ logger: log }));
vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: ((req, res, next) => {
      const id = req.header("x-test-user");
      if (!id) return res.status(401).json({ error: "unauthorized" });
      Object.assign(req, { user: { id, email: `${id}@rent-corrections.test` } });
      next();
    }) as express.RequestHandler,
  };
});
vi.mock("../../server/services/eventMeshPublisher", () => ({ eventMeshPublisher: { publish: async () => undefined } }));

type Row = Record<string, unknown>;

describe.runIf(realDbAvailable)("correcting a rental's ledger — real routes, real database", () => {
  const tag = `rco${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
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
  const send = async (method: "get" | "post" | "put", path: string, body?: object, user = owner) =>
    request(app)[method](path).set("x-test-user", user).send(body);
  const ok = async (method: "get" | "post" | "put", path: string, body?: object) => {
    const res = await send(method, path, body);
    expect(res.status, `${method} ${path}: ${JSON.stringify(res.body)}`).toBeLessThan(300);
    return res.body;
  };
  const today = async (day: string) => {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(Date.parse(`${day}T12:00:00Z`) - Date.now());
  };

  /** A lease at $1,000.00 a month from 2027-01-01, on its own property. */
  async function lease(over: Record<string, unknown> = {}, propertyStatus = "owned") {
    n += 1;
    const [p] = await q(
      `INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address, city)
       VALUES (${orgId}, '${tag}-${n}', 'Test', 'TX', '0.2', '${propertyStatus}', '${n} Example Ln', 'Austin') RETURNING id`,
    );
    const f = { status: "active", start_date: "2027-01-01", end_date: null, security_deposit_cents: 0, ...over };
    const cols = Object.entries(f).map(([k, v]) => [k, v === null ? "NULL" : typeof v === "number" ? String(v) : `'${String(v)}'`]);
    const [l] = await q(
      `INSERT INTO rental_leases (organization_id, property_id, monthly_rent_cents, state, ${cols.map(([k]) => k).join(",")})
       VALUES (${orgId}, ${p.id}, 100000, 'TX', ${cols.map(([, v]) => v).join(",")}) RETURNING id`,
    );
    return { id: String(l.id), propertyId: Number(p.id) };
  }
  const tenantOn = async (leaseId: string) => {
    const [t] = await q(`INSERT INTO tenants (organization_id, first_name, last_name, status) VALUES (${orgId}, 'Pat', 'Sample', 'active') RETURNING id`);
    await q(`INSERT INTO lease_tenants (organization_id, lease_id, tenant_id, is_primary) VALUES (${orgId}, '${leaseId}', '${t.id}', true)`);
    return String(t.id);
  };
  async function charge(leaseId: string, month: string, over: Record<string, string | number> = {}) {
    const f = { amount_cents: 100000, late_fee_cents: 0, paid_cents: 0, charge_type: "base_rent", ...over };
    const balance = Number(f.amount_cents) + Number(f.late_fee_cents) - Number(f.paid_cents);
    const cols = Object.entries({ ...f, balance_cents: balance });
    const [c] = await q(
      `INSERT INTO rent_charges (organization_id, lease_id, charged_for_month, due_date, ${cols.map(([k]) => k).join(",")})
       VALUES (${orgId}, '${leaseId}', '${month}-01', '${month}-01', ${cols.map(([, v]) => (typeof v === "number" ? v : `'${v}'`)).join(",")}) RETURNING id`,
    );
    return String(c.id);
  }
  const pay = (leaseId: string, amountCents: number, receivedAt: string) =>
    ok("post", `/api/leases/${leaseId}/payments`, { amountCents, receivedAt, method: "check", payorType: "tenant" });
  const row = async (id: string) =>
    (await q(`SELECT amount_cents::int AS amount, late_fee_cents::int AS fee, paid_cents::int AS paid, balance_cents::int AS balance FROM rent_charges WHERE id='${id}'`))[0];
  const ledger = (leaseId: string) => ok("get", `/api/leases/${leaseId}/ledger`);
  const listed = async (leaseId: string) => (await ok("get", "/api/leases")).leases.find((l: { id: string }) => l.id === leaseId);
  /** Every payment's split still adds up to what was received. */
  const paymentsAddUp = async (leaseId: string) => {
    const bad = await q(`SELECT id FROM rent_payments WHERE lease_id='${leaseId}' AND allocated_cents + unapplied_cents <> amount_cents`);
    expect(bad).toEqual([]);
  };
  const credit = async (leaseId: string) => Number((await q(`SELECT coalesce(sum(unapplied_cents),0)::int AS c FROM rent_payments WHERE lease_id='${leaseId}'`))[0].c);
  const generate = (throughDate: string, leaseId: string) => ok("post", "/api/rent-charges/generate-scheduled", { throughDate, leaseId });
  const reason = { reason: "posted in error" };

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
    (await import("../../server/routes-move-inspections")).registerMoveInspectionRoutes(app);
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

  describe("voiding a rent charge", () => {
    it("takes it off everything owed, keeps what it was and why, and the month is never posted again", async () => {
      await today("2027-02-10");
      const l = await lease();
      const jan = await charge(l.id, "2027-01");
      const feb = await charge(l.id, "2027-02", { late_fee_cents: 5_000 });

      log.info.mockClear();
      const done = await ok("post", `/api/rent-charges/${feb}/void`, reason);
      expect(done).toMatchObject({ removedCents: 105_000, freedCents: 0, appliedToOtherChargesCents: 0, heldCreditCents: 0 });
      expect(log.info.mock.calls.some(([m, d]) => m === "[BH-3] rent charge corrected" && d.chargeId === feb && d.userId === owner && d.removedCents === 105_000)).toBe(true);

      const book = await ledger(l.id);
      expect(book.totals).toMatchObject({ totalDueCents: 100_000, totalBalanceCents: 100_000, totalLateFeesCents: 0 });
      const kept = book.charges.find((c: { id: string }) => c.id === feb);
      expect(kept).toMatchObject({ balanceCents: 0, voidReason: "posted in error", voidedBy: owner, voidedAmountCents: 100_000, voidedLateFeeCents: 5_000 });
      expect(kept.voidedAt).toBeTruthy();

      const aging = (await ok("get", "/api/rent/aging")).charges.map((c: { id: string }) => c.id);
      expect(aging).toContain(jan);
      expect(aging).not.toContain(feb);

      // The nightly job and the hand button share one planner.
      const months = async () => (await q(`SELECT to_char(charged_for_month,'YYYY-MM') AS m FROM rent_charges WHERE lease_id='${l.id}' ORDER BY 1`)).map((r) => r.m);
      await generate("2027-02-28", l.id);
      expect(await months()).toEqual(["2027-01", "2027-02"]);
      expect(await row(feb)).toEqual({ amount: 0, fee: 0, paid: 0, balance: 0 });
      await generate("2027-03-31", l.id);
      expect(await months(), "the next month still posts").toEqual(["2027-01", "2027-02", "2027-03"]);
    });

    it("money already on it goes to the lease's other open charges, and the rest is held for the next", async () => {
      await today("2027-02-10");
      const l = await lease();
      const jan = await charge(l.id, "2027-01");
      const feb = await charge(l.id, "2027-02");
      // $1,400.00 pays January and part of February: one payment, two charges.
      await pay(l.id, 140_000, "2027-02-05");
      expect(await row(feb)).toMatchObject({ paid: 40_000, balance: 60_000 });

      const done = await ok("post", `/api/rent-charges/${jan}/void`, reason);
      expect(done).toMatchObject({ freedCents: 100_000, appliedToOtherChargesCents: 60_000, heldCreditCents: 40_000 });
      expect(await row(feb), "the same payment tops up a charge it had part-paid").toMatchObject({ paid: 100_000, balance: 0 });
      expect(await credit(l.id)).toBe(40_000);
      await paymentsAddUp(l.id);
      const janPayment = (await ledger(l.id)).charges.find((c: { id: string }) => c.id === jan).payments[0];
      expect(janPayment).toMatchObject({ appliedToThisChargeCents: 0, allocation: { appliedCents: 100_000, releasedCents: 100_000 } });

      await generate("2027-03-31", l.id);
      const [mar] = await q(`SELECT id FROM rent_charges WHERE lease_id='${l.id}' AND charged_for_month='2027-03-01'`);
      expect(await row(String(mar.id)), "credit meets the next charge").toMatchObject({ paid: 40_000, balance: 60_000 });
      await paymentsAddUp(l.id);
    });

    it("voiding the payment afterwards reopens only what is still charged", async () => {
      await today("2027-02-10");
      const l = await lease();
      const jan = await charge(l.id, "2027-01");
      const feb = await charge(l.id, "2027-02");
      const { payment } = await pay(l.id, 140_000, "2027-02-05");
      await ok("post", `/api/rent-charges/${jan}/void`, reason);
      const voided = await ok("post", `/api/rent-payments/${payment.id}/void`, { reason: "never cleared" });
      expect(await row(jan), "a voided charge stays at nothing").toEqual({ amount: 0, fee: 0, paid: 0, balance: 0 });
      expect(await row(feb)).toMatchObject({ paid: 0, balance: 100_000 });
      expect(voided.charges.map((c: { chargeId: string; reopenedByCents: number }) => [c.chargeId, c.reopenedByCents])).toEqual([[feb, 100_000]]);
      const [sum] = await q(`SELECT coalesce(sum(amount_cents),0)::int AS a, coalesce(sum(allocated_cents),0)::int AS b, coalesce(sum(unapplied_cents),0)::int AS c FROM rent_payments WHERE lease_id='${l.id}'`);
      expect(sum).toEqual({ a: 0, b: 0, c: 0 });
    });

    it("a payment from before payment lines existed gives its money back too", async () => {
      await today("2027-02-10");
      const l = await lease();
      const jan = await charge(l.id, "2027-01", { paid_cents: 100_000 });
      const feb = await charge(l.id, "2027-02");
      await q(
        `INSERT INTO rent_payments (organization_id, lease_id, rent_charge_id, amount_cents, allocated_cents, unapplied_cents, received_at, payor_type)
         VALUES (${orgId}, '${l.id}', '${jan}', 100000, 100000, 0, '2027-01-03', 'tenant')`,
      );
      const done = await ok("post", `/api/rent-charges/${jan}/void`, reason);
      expect(done).toMatchObject({ freedCents: 100_000, appliedToOtherChargesCents: 100_000 });
      expect(await row(feb)).toMatchObject({ paid: 100_000, balance: 0 });
      await paymentsAddUp(l.id);
    });

    it("refuses, changing nothing, when the payments don't explain what the charge shows paid", async () => {
      const l = await lease();
      const jan = await charge(l.id, "2027-01", { paid_cents: 30_000 });
      const res = await send("post", `/api/rent-charges/${jan}/void`, reason);
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({ error: "PAID_AMOUNT_UNEXPLAINED" });
      expect(res.body.message).toContain("Nothing was changed");
      expect(await row(jan)).toEqual({ amount: 100_000, fee: 0, paid: 30_000, balance: 70_000 });
    });

    it("needs a reason, an owner or admin, and the lease's own organization, and works once", async () => {
      const l = await lease();
      const jan = await charge(l.id, "2027-01", { late_fee_cents: 5_000 });
      for (const action of ["void", "waive-late-fee"]) {
        const path = `/api/rent-charges/${jan}/${action}`;
        expect((await send("post", path, { reason: " x " })).status).toBe(422);
        expect((await send("post", path, reason, member)).status).toBe(403);
        expect((await send("post", path, reason, stranger)).status).toBe(404);
        expect((await send("post", `/api/rent-charges/not-an-id/${action}`, reason)).status).toBe(404);
      }
      expect(await row(jan)).toMatchObject({ amount: 100_000, fee: 5_000 });
      const both = await Promise.all([0, 1].map(() => send("post", `/api/rent-charges/${jan}/void`, reason)));
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      const again = await send("post", `/api/rent-charges/${jan}/void`, reason);
      expect(again.body).toMatchObject({ error: "ALREADY_VOIDED" });
    });

    it("a voided charge takes no late fee and no posture", async () => {
      await today("2027-03-20");
      const l = await lease();
      const jan = await charge(l.id, "2027-01", { legal_posture: "late" });
      await ok("post", `/api/rent-charges/${jan}/void`, reason);
      expect((await q(`SELECT legal_posture AS p FROM rent_charges WHERE id='${jan}'`))[0].p).toBe("ok");
      for (const [method, path, body] of [
        ["get", `/api/rent-charges/${jan}/late-fee-proposal`, undefined],
        ["post", `/api/rent-charges/${jan}/apply-late-fee`, {}],
        ["post", `/api/rent-charges/${jan}/legal-posture`, { legalPosture: "late" }],
        ["post", `/api/rent-charges/${jan}/waive-late-fee`, reason],
      ] as const) {
        const res = await send(method, path, body);
        expect(res.status, `${path} ${JSON.stringify(res.body)}`).toBe(409);
        expect(res.body.error).toBe("ALREADY_VOIDED");
      }
      expect(await row(jan)).toEqual({ amount: 0, fee: 0, paid: 0, balance: 0 });
    });

    it("rent posted past a move-out: ending the lease lists it, and voiding it takes it off that list and off 'rent posted through'", async () => {
      await today("2027-03-20");
      const l = await lease({ end_date: "2027-02-28" });
      await charge(l.id, "2027-02");
      const mar = await charge(l.id, "2027-03");
      expect((await listed(l.id)).pastEnd).toMatchObject({ rentPostedThrough: "2027-03-01" });
      await ok("post", `/api/rent-charges/${mar}/void`, reason);
      expect((await listed(l.id)).pastEnd).toMatchObject({ rentPostedThrough: "2027-02-01" });
      const ended = await ok("post", `/api/leases/${l.id}/end`, { endDate: "2027-02-28", outcome: "ended" });
      expect(JSON.stringify(ended)).not.toContain(mar);
    });

    it("a renewal can start in a month that was voided on the old lease, and carries no voided payment's credit", async () => {
      await today("2027-03-20");
      const l = await lease({ end_date: "2027-02-28" });
      await tenantOn(l.id);
      await charge(l.id, "2027-02");
      const mar = await charge(l.id, "2027-03");
      const { payment } = await pay(l.id, 900_000, "2027-03-02");
      await ok("post", `/api/rent-payments/${payment.id}/void`, { reason: "typed wrong" });
      const terms = { newStartDate: "2027-03-01", newEndDate: "2028-02-29" };
      expect((await send("post", `/api/leases/${l.id}/renew`, terms)).status, "March is on the old lease").toBeGreaterThanOrEqual(400);
      await ok("post", `/api/rent-charges/${mar}/void`, reason);
      const renewed = await ok("post", `/api/leases/${l.id}/renew`, terms);
      expect(renewed.heldCreditCents).toBe(0);
    });

    it("a voided CAM estimate was not billed, and a voided lot month is not what the pad rents for", async () => {
      await today("2027-03-20");
      const l = await lease({ cam_pro_rata_bps: 10_000, lease_type: "nnn" });
      await q(`INSERT INTO property_expenses (organization_id, property_id, category, amount_cents, is_operating, incurred_on) VALUES (${orgId}, ${l.propertyId}, 'repairs', 50000, true, '2027-01-15')`);
      const { pool } = await ok("post", `/api/properties/${l.propertyId}/cam-pools`, {
        poolKind: "cam", periodStart: "2027-01-01", periodEnd: "2027-01-31", recoverableCategories: ["repairs"],
      });
      const cam = await charge(l.id, "2027-01", { charge_type: "cam", amount_cents: 20_000 });
      const generatePool = () => send("post", `/api/cam-pools/${pool.id}/reconciliations/generate`, { leaseId: l.id });
      const first = await generatePool();
      expect(first.body.reconciliation, JSON.stringify(first.body)).toMatchObject({ estimatedBilledCents: 20_000 });
      await ok("post", `/api/rent-charges/${cam}/void`, reason);
      const second = await generatePool();
      expect(second.status, "refused: no record of what was billed, never $0").toBe(400);

      const [pad] = await q(`INSERT INTO rental_units (organization_id, property_id, label, kind, home_ownership) VALUES (${orgId}, ${l.propertyId}, 'Pad 1', 'pad', 'toh') RETURNING id`);
      await q(`UPDATE rental_leases SET unit_id='${pad.id}' WHERE id='${l.id}'`);
      await charge(l.id, "2027-02", { rent_component: "lot", amount_cents: 45_000 });
      const wrong = await charge(l.id, "2027-03", { rent_component: "lot", amount_cents: 99_000 });
      await ok("post", `/api/rent-charges/${wrong}/void`, reason);
      const split = JSON.stringify(await ok("get", `/api/properties/${l.propertyId}/mobile-home/lot-rent-split`));
      expect(split).toContain("45000");
    });

    it("Pax reads the void and its reason, not a $0 charge", async () => {
      const l = await lease();
      const jan = await charge(l.id, "2027-01");
      await ok("post", `/api/rent-charges/${jan}/void`, reason);
      const { paxGetLeaseLedger } = await import("../../server/ai/buyHoldTools");
      expect(JSON.stringify(await paxGetLeaseLedger(orgId, l.id))).toContain(`"reason":"posted in error","amountCents":100000`);
    });
  });

  it("a voided payment's credit is not applied to the next charge", async () => {
    await today("2027-02-10");
    const l = await lease();
    await charge(l.id, "2027-01");
    const { payment } = await pay(l.id, 1_000_000, "2027-01-05");
    await ok("post", `/api/rent-payments/${payment.id}/void`, { reason: "typed $10,000 for $1,000" });
    await generate("2027-02-28", l.id);
    const [feb] = await q(`SELECT paid_cents::int AS paid, balance_cents::int AS balance FROM rent_charges WHERE lease_id='${l.id}' AND charged_for_month='2027-02-01'`);
    expect(feb).toEqual({ paid: 0, balance: 100_000 });
  });

  describe("waiving a late fee", () => {
    it("takes the fee off, keeps the rent, and gives back what was paid on it", async () => {
      await today("2027-02-10");
      const l = await lease();
      const jan = await charge(l.id, "2027-01", { late_fee_cents: 5_000, legal_posture: "late" });
      const feb = await charge(l.id, "2027-02");
      await pay(l.id, 103_000, "2027-02-05");
      const paidJan = await row(jan);
      expect(paidJan).toMatchObject({ fee: 5_000, paid: 103_000, balance: 2_000 });

      const done = await ok("post", `/api/rent-charges/${jan}/waive-late-fee`, { reason: "bank holiday" });
      expect(done).toMatchObject({ removedCents: 5_000, freedCents: 3_000, appliedToOtherChargesCents: 3_000, heldCreditCents: 0 });
      expect(await row(jan)).toEqual({ amount: 100_000, fee: 0, paid: 100_000, balance: 0 });
      expect(await row(feb)).toMatchObject({ paid: 3_000, balance: 97_000 });
      await paymentsAddUp(l.id);
      const kept = (await ledger(l.id)).charges.find((c: { id: string }) => c.id === jan);
      expect(kept).toMatchObject({ lateFeeWaivedCents: 5_000, lateFeeWaiveReason: "bank holiday", lateFeeWaivedBy: owner, legalPosture: "ok", voidedAt: null });
      expect((await send("post", `/api/rent-charges/${jan}/waive-late-fee`, reason)).body).toMatchObject({ error: "NO_LATE_FEE" });
    });

    it("the payment that covered the fee gets it back, not a later one that covered rent", async () => {
      await today("2027-02-10");
      const l = await lease();
      const jan = await charge(l.id, "2027-01", { late_fee_cents: 5_000 });
      const rent = await pay(l.id, 100_000, "2027-02-05");
      // Entered second, received first.
      const fee = await pay(l.id, 5_000, "2027-01-20");
      await ok("post", `/api/rent-charges/${jan}/waive-late-fee`, reason);
      const held = await q(`SELECT id, unapplied_cents::int AS c FROM rent_payments WHERE lease_id='${l.id}' ORDER BY unapplied_cents DESC`);
      expect(held).toEqual([{ id: fee.payment.id, c: 5_000 }, { id: rent.payment.id, c: 0 }]);
    });

    it("unpaid rent keeps its posture, and the fee is not suggested or charged again", async () => {
      await today("2027-01-20");
      const l = await lease();
      const jan = await charge(l.id, "2027-01", { legal_posture: "demand_sent" });
      const first = (await ok("get", `/api/rent-charges/${jan}/late-fee-proposal`)).proposal;
      expect(first.proposedFeeCents, JSON.stringify(first)).toBeGreaterThan(0);
      await ok("post", `/api/rent-charges/${jan}/apply-late-fee`, { confirmFeeCents: first.proposedFeeCents });
      await ok("post", `/api/rent-charges/${jan}/waive-late-fee`, reason);
      expect((await q(`SELECT legal_posture AS p FROM rent_charges WHERE id='${jan}'`))[0].p).toBe("demand_sent");
      const next = (await ok("get", `/api/rent-charges/${jan}/late-fee-proposal`)).proposal;
      expect(next.proposedFeeCents).toBe(0);
      expect(next.explanation).toContain("waived on this charge");
      const queue = (await ok("get", "/api/rent/late-fee-proposals")).proposals;
      expect(queue.find((p: { rentChargeId: string }) => p.rentChargeId === jan).proposal.status).toBe("already_charged");
    });
  });

  describe("a deposit left off the lease", () => {
    const add = (id: string, amountCents: unknown, user = owner) => send("post", `/api/leases/${id}/security-deposit`, { amountCents } as object, user);
    const deposits = (id: string) => q(`SELECT held_cents::int AS held, refund_cents::int AS refund, statutory_deadline IS NOT NULL AS clocked FROM security_deposits WHERE lease_id='${id}'`);

    it("on an ended lease, opens the record and its deadline; a second add changes nothing", async () => {
      await today("2027-03-05");
      const l = await lease({ status: "ended", end_date: "2027-02-28" });
      await tenantOn(l.id);
      expect((await listed(l.id)).deposit).toMatchObject({ totalCents: 0, securityMissing: true });
      expect((await add(l.id, 150_000, member)).status).toBe(403);
      expect((await add(l.id, 150_000, stranger)).status).toBe(404);
      for (const bad of [0, -5, 1.5, "150000"]) expect((await add(l.id, bad)).status).toBe(422);
      const both = await Promise.all([add(l.id, 150_000), add(l.id, 160_000)]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      const [stored] = await deposits(l.id);
      expect([150_000, 160_000]).toContain(stored.held);
      expect(stored.clocked).toBe(true);
      expect((await listed(l.id)).deposit).toMatchObject({ totalCents: stored.held, securityMissing: false });
      expect((await add(l.id, 1)).body.message).toContain("already recorded");
      expect(await deposits(l.id)).toEqual([stored]);
    });

    it("on a running lease, the amount waits for the lease to end", async () => {
      await today("2027-03-05");
      const l = await lease();
      await tenantOn(l.id);
      expect((await add(l.id, 120_000)).status).toBe(200);
      expect(await deposits(l.id)).toEqual([]);
      await ok("post", `/api/leases/${l.id}/end`, { endDate: "2027-02-28", outcome: "ended" });
      expect((await deposits(l.id))[0]).toMatchObject({ held: 120_000, clocked: true });
    });

    it("never touches a deposit already on the lease, a returned one, or a renewed lease", async () => {
      await today("2027-03-05");
      const has = await lease({ security_deposit_cents: 90_000 });
      expect((await add(has.id, 1)).status).toBe(409);
      expect(Number((await q(`SELECT security_deposit_cents AS c FROM rental_leases WHERE id='${has.id}'`))[0].c)).toBe(90_000);
      const renewed = await lease({ status: "renewed" });
      expect((await add(renewed.id, 1)).status).toBe(409);
      const back = await lease({ status: "ended", end_date: "2027-02-28", pet_deposit_cents: 30_000 });
      const t = await tenantOn(back.id);
      await q(`INSERT INTO security_deposits (organization_id, lease_id, tenant_id, held_cents, refunded_at, refund_cents) VALUES (${orgId}, '${back.id}', '${t}', 0, '2027-03-01', 30000)`);
      expect((await add(back.id, 1)).status).toBe(409);
      expect((await deposits(back.id))[0]).toMatchObject({ held: 0, refund: 30_000 });
    });
  });

  it("'Clear it' keeps the amounts worked out from a move-out inspection, and clears typed ones", async () => {
    await today("2027-03-10");
    const none = { returned: null, statement: null, kept: [] };
    const read = async (id: string) =>
      (await q(`SELECT refunded_at, disposition_letter_delivered_at AS sent, refund_cents::int AS refund, deductions, deductions_total_cents::int AS total FROM security_deposits WHERE lease_id='${id}'`))[0];
    const inspected = await lease({ status: "ended", end_date: "2027-02-28", security_deposit_cents: 150_000 });
    const t = await tenantOn(inspected.id);
    const [insp] = await q(`INSERT INTO move_inspections (organization_id, property_id, lease_id, kind, inspection_date) VALUES (${orgId}, ${inspected.propertyId}, '${inspected.id}', 'move_out', '2027-02-28') RETURNING id`);
    const lines = [{ description: "Broken blind", amountCents: 20_000 }];
    await q(
      `INSERT INTO security_deposits (organization_id, lease_id, tenant_id, held_cents, move_out_inspection_id, deductions, deductions_total_cents, refund_cents)
       VALUES (${orgId}, '${inspected.id}', '${t}', 150000, '${insp.id}', '${JSON.stringify(lines)}', 20000, 130000)`,
    );
    expect((await listed(inspected.id)).deposit).toMatchObject({ fromInspection: true });
    const path = `/api/leases/${inspected.id}/security-deposit/return`;
    await ok("put", path, { returned: { on: "2027-03-08", amountCents: 100_000 }, statement: null, kept: lines });
    await ok("put", path, none);
    expect(await read(inspected.id)).toMatchObject({ refunded_at: null, sent: null, refund: 130_000, deductions: lines, total: 20_000 });
    // Other amounts, even with the same total, are no longer the inspection's.
    for (const kept of [[{ description: "Typed by hand", amountCents: 90_000 }], [{ ...lines[0], amountCents: 90_000 }], [{ ...lines[0], description: "Typed" }], [...lines, ...lines], []]) {
      await q(`UPDATE security_deposits SET move_out_inspection_id='${insp.id}', deductions='${JSON.stringify(lines)}' WHERE lease_id='${inspected.id}'`);
      const res = await ok("put", path, { returned: { on: "2027-03-08", amountCents: 60_000 }, statement: null, kept });
      expect(res.deposit.fromInspection, "the page says it will clear these too").toBe(false);
      await ok("put", path, none);
      expect(await read(inspected.id), JSON.stringify(kept)).toMatchObject({ refunded_at: null, refund: null, deductions: [], total: 0 });
    }

    const typed = await lease({ status: "ended", end_date: "2027-02-28", security_deposit_cents: 150_000 });
    await tenantOn(typed.id);
    const typedPath = `/api/leases/${typed.id}/security-deposit/return`;
    await ok("put", typedPath, { returned: { on: "2027-03-08", amountCents: 100_000 }, statement: null, kept: lines });
    await ok("put", typedPath, none);
    expect(await read(typed.id)).toMatchObject({ refunded_at: null, refund: null, deductions: [], total: 0 });
  });

  it("a sold property's active lease still posts rent, and both pages' reads say so", async () => {
    await today("2027-02-10");
    const sold = await lease({}, "sold");
    await q(`UPDATE properties SET sold_date='2027-01-20' WHERE id=${sold.propertyId}`);
    const owned = await lease();
    const over = await lease({ end_date: "2027-01-31" }, "sold");
    await generate("2027-02-28", sold.id);
    expect(await q(`SELECT 1 AS one FROM rent_charges WHERE lease_id='${sold.id}'`), "it is still charging").not.toHaveLength(0);
    expect((await listed(sold.id)).soldProperty).toEqual({ soldOn: "2027-01-20", endDate: null });
    expect((await listed(owned.id)).soldProperty).toBeNull();
    expect((await listed(over.id)).soldProperty, "past its end it charges nothing").toBeNull();
    const due = await ok("get", "/api/rent-charges/scheduled-preview");
    expect(due.soldProperty.map((s: { leaseId: string }) => s.leaseId)).toEqual([sold.id]);
    expect(due.soldProperty[0].label).toContain("Example Ln");
    await ok("post", `/api/leases/${sold.id}/end`, { endDate: "2027-02-05", outcome: "ended" });
    expect((await listed(sold.id)).soldProperty).toBeNull();
  });
});
