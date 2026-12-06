/**
 * One auto top-up charge is credited once — against a REAL database, with two
 * top-ups racing. SYNTHETIC data; Stripe is a stub.
 *
 * Risk-money audit M4 (#1099): every credit debit fires executeAutoTopUp after
 * commit, and its "one per hour" guard is a read of credit_transactions that
 * is only written after the charge. Two debits together (a campaign, parallel
 * sends) both pass it, both call Stripe with the same hour idempotency key,
 * Stripe hands both the SAME PaymentIntent, and each credited it. The extra
 * credits are "purchased", which house mail spends on AcreOS's Lob account.
 *
 * The stub behaves as Stripe does for a repeated idempotency key: the same
 * PaymentIntent for both calls. The two calls run concurrently on the real
 * pool, so the lock and the ledger read are what decide.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("autoTopUpOncePerCharge.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/systemActivityLogger", () => ({ logActivity: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../server/services/emailService", () => ({ emailService: { sendEmail: vi.fn().mockResolvedValue(undefined) } }));
vi.mock("../../server/services/alertSpine", () => ({ raiseAlert: vi.fn().mockResolvedValue({}) }));

const stripe = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../../server/stripeClient", () => ({
  getUncachableStripeClient: async () => ({
    customers: { retrieve: async () => ({ invoice_settings: { default_payment_method: "pm_synthetic" } }) },
    paymentMethods: { list: async () => ({ data: [] }) },
    paymentIntents: {
      // Same key → same PaymentIntent, after a network-shaped pause so the
      // two callers overlap.
      create: async (_params: unknown, opts: { idempotencyKey: string }) => {
        stripe.calls += 1;
        await new Promise((r) => setTimeout(r, 40));
        return { id: `pi_${opts.idempotencyKey.replace(/[^a-z0-9]/gi, "_")}`, status: "succeeded" };
      },
    },
  }),
}));

const tag = `m4${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;

type Row = Record<string, unknown>;
async function q(text: string): Promise<Row[]> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  return ((await db.execute(sql.raw(text))) as unknown as { rows: Row[] }).rows;
}

describe.runIf(realDbAvailable)("an auto top-up charge is credited once (risk-money audit M4)", () => {
  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgId) {
      await q(`DELETE FROM credit_transactions WHERE organization_id = ${orgId}`).catch(() => undefined);
      await q(`DELETE FROM organizations WHERE id = ${orgId}`).catch(() => undefined);
    }
    await pool.end();
  });

  it("two top-ups racing on the same charge add its credits once", async () => {
    orgId = Number(
      (
        await q(
          `INSERT INTO organizations (name, slug, owner_id, stripe_customer_id, auto_top_up_enabled, auto_top_up_threshold_cents, auto_top_up_amount_cents, credit_balance)
           VALUES ('${tag}', '${tag}', '${tag}-o', 'cus_${tag}', true, 500, 2500, '100') RETURNING id`,
        )
      )[0].id,
    );
    const { usageMeteringService } = await import("../../server/services/credits");
    const { creditsForPackPrice } = await import("@shared/billing/credit-packs");

    const results = await Promise.all([usageMeteringService.executeAutoTopUp(orgId), usageMeteringService.executeAutoTopUp(orgId)]);

    // Both reached Stripe — the hourly read let both through, which is the race.
    expect(stripe.calls).toBe(2);
    expect(results.map((r) => r.reason).sort()).toEqual(["already_credited", "charged"]);

    const topups = await q(`SELECT amount_cents::int AS credits, metadata->>'paymentIntentId' AS pi FROM credit_transactions WHERE organization_id = ${orgId} AND type = 'topup'`);
    expect(topups).toHaveLength(1);
    expect(topups[0].credits).toBe(creditsForPackPrice(2500));
    const [org] = await q(`SELECT credit_balance::numeric::int AS balance FROM organizations WHERE id = ${orgId}`);
    expect(org.balance).toBe(100 + creditsForPackPrice(2500));
  });
});
