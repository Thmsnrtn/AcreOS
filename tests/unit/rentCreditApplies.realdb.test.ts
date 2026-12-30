/**
 * Rent a tenant paid ahead is applied to the next charge — against a REAL
 * database. SYNTHETIC data.
 *
 * Risk-money audit M3 (#1099): a payment that outlived every open charge was
 * kept as `rent_payments.unapplied_cents` and nothing ever read it back. A
 * tenant who paid January on 28 December had January created at its full
 * balance, flagged late after grace, and a late fee proposed.
 *
 *   1. Paid ahead → the next generated charge is covered by the held credit,
 *      by an allocation row FROM THE PAYMENT THAT HELD IT; the payment's
 *      allocated + unapplied still equals its amount. A second run changes
 *      nothing.
 *   2. A credit smaller than the charge covers part of it, oldest charge
 *      first.
 *   3. A charge under a notice to vacate is not touched: accepting money
 *      against it is the operator's decision.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("rentCreditApplies.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `m3${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;
let propertyId = 0;

type Row = Record<string, unknown>;
async function q(text: string): Promise<Row[]> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  return ((await db.execute(sql.raw(text))) as unknown as { rows: Row[] }).rows;
}

async function newLease(rentCents: number, label: string): Promise<string> {
  const rows = await q(
    `INSERT INTO rental_leases (organization_id, property_id, status, start_date, monthly_rent_cents, rent_due_day_of_month, state, unit_label)
     VALUES (${orgId}, ${propertyId}, 'active', '2026-11-01', ${rentCents}, 1, 'TX', '${tag}-${label}') RETURNING id`,
  );
  return String(rows[0].id);
}

async function pay(leaseId: string, amountCents: number, receivedAt: string) {
  const { db } = await import("../../server/db");
  const { recordRentPayment } = await import("../../server/services/rental/paymentPosting");
  return db.transaction((tx) =>
    recordRentPayment(tx, {
      organizationId: orgId,
      leaseId,
      amountCents,
      receivedAt,
      method: "check",
      referenceNumber: null,
      payorType: "tenant",
      payorTenantId: null,
      acceptedDespitePartial: false,
      notes: null,
    }),
  );
}

async function generate(leaseId: string, throughDate: string) {
  const { generateScheduledCharges } = await import("../../server/services/rental/rentChargeGenerator");
  return generateScheduledCharges({ organizationId: orgId, throughDate, leaseId });
}

const charges = (leaseId: string) =>
  q(
    `SELECT to_char(charged_for_month, 'YYYY-MM') AS month, amount_cents::int AS amount, paid_cents::int AS paid, balance_cents::int AS balance, legal_posture AS posture
     FROM rent_charges WHERE lease_id = '${leaseId}' ORDER BY charged_for_month`,
  );
const payments = (leaseId: string) =>
  q(
    `SELECT id, amount_cents::int AS amount, allocated_cents::int AS allocated, unapplied_cents::int AS unapplied
     FROM rent_payments WHERE lease_id = '${leaseId}' ORDER BY received_at, created_at`,
  );
const lines = (paymentId: unknown) =>
  q(
    `SELECT to_char(c.charged_for_month, 'YYYY-MM') AS month, a.sequence, a.applied_cents::int AS applied
     FROM rent_payment_allocations a JOIN rent_charges c ON c.id::text = a.rent_charge_id::text
     WHERE a.payment_id = '${String(paymentId)}' ORDER BY a.sequence`,
  );

describe.runIf(realDbAvailable)("rent paid ahead is applied to the next charge (risk-money audit M3)", () => {
  afterAll(async () => {
    const { pool } = await import("../../server/db");
    const attempt = (p: Promise<unknown>) => p.catch(() => undefined);
    if (orgId) {
      await attempt(q(`DELETE FROM rent_payment_allocations WHERE organization_id = ${orgId}`));
      await attempt(q(`DELETE FROM rent_payments WHERE organization_id = ${orgId}`));
      await attempt(q(`DELETE FROM rent_charges WHERE organization_id = ${orgId}`));
      await attempt(q(`DELETE FROM rental_leases WHERE organization_id = ${orgId}`));
      await attempt(q(`DELETE FROM properties WHERE organization_id = ${orgId}`));
      await attempt(q(`DELETE FROM organizations WHERE id = ${orgId}`));
    }
    await pool.end();
  });

  it("a month paid ahead covers the next charge, from the payment that held it", async () => {
    orgId = Number((await q(`INSERT INTO organizations (name, slug, owner_id) VALUES ('${tag}', '${tag}', '${tag}-o') RETURNING id`))[0].id);
    propertyId = Number(
      (
        await q(
          `INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address)
           VALUES (${orgId}, '${tag}-apn', 'Travis', 'TX', '0.2', 'owned', '1 ${tag} St') RETURNING id`,
        )
      )[0].id,
    );
    const lease = await newLease(100_000, "ahead");

    await generate(lease, "2026-11-30");
    // November and December paid on 15 November.
    const posted = await pay(lease, 200_000, "2026-11-15");
    expect(posted.allocation.unappliedCents).toBe(100_000);

    const run = await generate(lease, "2026-12-31");
    expect(run.inserted).toBe(1);
    expect(run.creditAppliedCents).toBe(100_000);

    expect(await charges(lease)).toEqual([
      { month: "2026-11", amount: 100_000, paid: 100_000, balance: 0, posture: "ok" },
      { month: "2026-12", amount: 100_000, paid: 100_000, balance: 0, posture: "ok" },
    ]);
    const [p] = await payments(lease);
    expect(p).toMatchObject({ amount: 200_000, allocated: 200_000, unapplied: 0 });
    expect(await lines(p.id)).toEqual([
      { month: "2026-11", sequence: 1, applied: 100_000 },
      { month: "2026-12", sequence: 2, applied: 100_000 },
    ]);

    // Idempotent: a second run over the same horizon changes nothing.
    const again = await generate(lease, "2026-12-31");
    expect(again.creditAppliedCents).toBe(0);
    expect((await payments(lease))[0]).toMatchObject({ allocated: 200_000, unapplied: 0 });
    expect(await lines(p.id)).toHaveLength(2);
  });

  it("a credit smaller than the charge covers part of it, and the rest stays owed", async () => {
    const lease = await newLease(100_000, "part");
    await generate(lease, "2026-11-30");
    await pay(lease, 130_000, "2026-11-20");

    const run = await generate(lease, "2026-12-31");
    expect(run.creditAppliedCents).toBe(30_000);
    expect((await charges(lease))[1]).toEqual({ month: "2026-12", amount: 100_000, paid: 30_000, balance: 70_000, posture: "ok" });
    expect((await payments(lease))[0]).toMatchObject({ amount: 130_000, allocated: 130_000, unapplied: 0 });
  });

  it("a charge under a notice to vacate is left for the operator", async () => {
    const lease = await newLease(100_000, "notice");
    // November is generated and left unpaid; the operator serves notice on it.
    await generate(lease, "2026-11-30");
    await q(`UPDATE rent_charges SET legal_posture = 'notice_served' WHERE lease_id = '${lease}'`);
    // A credit from an earlier overpayment, recorded straight on the ledger:
    // there was no open charge for it to land on when it arrived.
    await q(
      `INSERT INTO rent_payments (organization_id, lease_id, payor_type, amount_cents, received_at, allocated_cents, unapplied_cents, allocation_order_rule)
       VALUES (${orgId}, '${lease}', 'tenant', 40000, '2026-10-30', 0, 40000, 'oldest_charge_first_rent_before_late_fee')`,
    );

    const run = await generate(lease, "2026-12-31");
    // December takes the credit; November, under notice, is not touched.
    expect(run.creditAppliedCents).toBe(40_000);
    expect(await charges(lease)).toEqual([
      { month: "2026-11", amount: 100_000, paid: 0, balance: 100_000, posture: "notice_served" },
      { month: "2026-12", amount: 100_000, paid: 40_000, balance: 60_000, posture: "ok" },
    ]);
  });

  it("waits for anyone else changing the same lease, and then uses what they left", async () => {
    const lease = await newLease(100_000, "waits");
    await generate(lease, "2026-11-30");
    await pay(lease, 130_000, "2026-11-20");
    const { db } = await import("../../server/db");
    const { applyHeldRentCredit, lockRentLedger } = await import("../../server/services/rental/paymentPosting");
    let applied: ReturnType<typeof applyHeldRentCredit> | undefined;
    await db.transaction(async (tx) => {
      const { sql } = await import("drizzle-orm");
      await lockRentLedger(tx, { organizationId: orgId, leaseId: lease });
      let done = false;
      applied = db.transaction((other) => applyHeldRentCredit(other, { organizationId: orgId, leaseId: lease }));
      void applied.finally(() => { done = true; });
      await new Promise((r) => setTimeout(r, 300));
      expect(done).toBe(false);
      await tx.execute(sql.raw(`UPDATE rent_charges SET paid_cents = 0, balance_cents = 100000 WHERE lease_id = '${lease}'`));
    });
    expect(await applied).toMatchObject({ appliedCents: 30_000, stillHeldCents: 0 });
  });
});
