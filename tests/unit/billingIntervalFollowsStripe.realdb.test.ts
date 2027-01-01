/**
 * organizations.billing_interval follows the Stripe subscription — against a
 * REAL database. SYNTHETIC data; Stripe is a fake.
 *
 * Nothing wrote the column, so it stayed 'monthly' for everyone: a yearly
 * subscriber never matched the annual renewal notice's query, and the notice
 * promised at checkout would never be sent.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("billingIntervalFollowsStripe.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/stripeClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/stripeClient")>()),
  getUncachableStripeClient: async () => ({
    // The handler applies what Stripe says now, not what the event said.
    subscriptions: { retrieve: async () => current },
    prices: { retrieve: async (id: string) => ({ id, product: { metadata: { tier: "pro" } } }) },
  }),
}));

const tag = `f5${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;
let current: unknown = null;

type Row = Record<string, unknown>;
async function q(text: string): Promise<Row[]> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  return ((await db.execute(sql.raw(text))) as unknown as { rows: Row[] }).rows;
}

const NOW = Date.UTC(2026, 11, 21);
const RENEWS = NOW / 1000 + 25 * 86_400;

async function subscriptionEvent(interval: string) {
  const { WebhookHandlers } = await import("../../server/webhookHandlers");
  current = {
    id: `sub_${tag}`, customer: `cus_${tag}`, status: "active", metadata: {},
    items: { data: [{ current_period_start: RENEWS - 365 * 86_400, current_period_end: RENEWS, price: { id: `p_${interval}`, unit_amount: 99_000, recurring: { interval } } }] },
  };
  await WebhookHandlers.processSubscriptionUpdated(current as never);
  return (await q(`SELECT billing_interval FROM organizations WHERE id = ${orgId}`))[0].billing_interval;
}

describe.runIf(realDbAvailable)("the org's billing interval follows its Stripe subscription", () => {
  beforeAll(async () => {
    orgId = Number((await q(
      `INSERT INTO organizations (name, slug, owner_id, stripe_customer_id)
       VALUES ('${tag}', '${tag}', '${tag}-o', 'cus_${tag}') RETURNING id`,
    ))[0].id);
  });
  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgId) {
      for (const t of ["subscription_history", "subscription_events", "system_alerts"]) {
        await q(`DELETE FROM ${t} WHERE organization_id = ${orgId}`).catch(() => undefined);
      }
      await q(`DELETE FROM system_alerts WHERE metadata->>'organizationId' = '${orgId}'`).catch(() => undefined);
      await q(`DELETE FROM organizations WHERE id = ${orgId}`).catch(() => undefined);
    }
    await pool.end();
  });

  it("a yearly subscription is stored as yearly, and then gets the annual renewal notice", async () => {
    expect((await q(`SELECT billing_interval FROM organizations WHERE id = ${orgId}`))[0].billing_interval).toBe("monthly");
    expect(await subscriptionEvent("year")).toBe("yearly");

    const { runAnnualRenewalNotices } = await import("../../server/services/annualRenewalNotice");
    const sent: number[] = [];
    await runAnnualRenewalNotices({
      nowMs: NOW,
      deps: {
        // Only this test's org: any other yearly org in the database is skipped.
        getSubscription: async (id) =>
          id === `sub_${tag}` ? { items: { data: [{ current_period_end: RENEWS, quantity: 1, price: { unit_amount: 99_000, currency: "usd" } }] } } : null,
        ownerEmail: async () => "owner@example.test",
        send: async (o) => { sent.push(o.organizationId); return { success: true }; },
      },
    });
    expect(sent).toEqual([orgId]);
  });

  it("an interval RangeMeridian does not sell leaves the stored one alone; moving to monthly is written", async () => {
    expect(await subscriptionEvent("week")).toBe("yearly");
    expect(await subscriptionEvent("month")).toBe("monthly");
  });
});
