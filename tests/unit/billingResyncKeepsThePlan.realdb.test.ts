/**
 * Support's "re-sync billing" against a REAL database. SYNTHETIC data; Stripe
 * is a fake.
 *
 * The re-sync stored the price's `lookup_key` ("acreos_pro_monthly") as the
 * customer's plan. No plan table knows that name, so `limitsTierFor` read it
 * as "free": a paying customer who asked support to fix their billing lost
 * the plan they pay for, until the next webhook about that subscription.
 */
import { afterAll, beforeEach, beforeAll, describe, expect, it, vi } from "vitest";
import { limitsTierFor } from "@shared/billing/tier-limits";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("billingResyncKeepsThePlan.realdb.test.ts");

const h = vi.hoisted(() => ({
  subs: [] as Array<Record<string, unknown>>,
  productTier: "pro" as string | undefined,
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("stripe", () => ({
  default: class {
    customers = { retrieve: async (id: string) => ({ id }) };
    subscriptions = { list: async (q: { limit: number }) => ({ data: h.subs.slice(0, q.limit) }) };
    prices = {
      retrieve: async (id: string) => ({ id, product: { metadata: h.productTier ? { tier: h.productTier } : {} } }),
    };
  },
}));

const tag = `rs${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;

type Row = Record<string, unknown>;
async function q(text: string): Promise<Row[]> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  return ((await db.execute(sql.raw(text))) as unknown as { rows: Row[] }).rows;
}

const sub = (id: string, status: string) => ({
  id: `sub_${tag}_${id}`,
  status,
  cancel_at_period_end: false,
  cancel_at: null,
  items: { data: [{
    current_period_start: 1_798_000_000, current_period_end: 1_800_600_000,
    price: { id: `price_${tag}`, lookup_key: "acreos_pro_monthly", unit_amount: 9_900, currency: "usd", recurring: { interval: "month" } },
  }] },
});

async function org() {
  const { db } = await import("../../server/db");
  const { organizations } = await import("@shared/schema");
  const { eq } = await import("drizzle-orm");
  return (await db.select().from(organizations).where(eq(organizations.id, orgId)))[0];
}

async function support(tool: string, args: Record<string, unknown>) {
  const { executeSupportTool } = await import("../../server/ai/supportAgent");
  return executeSupportTool(tool, args, await org(), undefined, { trustedApproval: true, userId: `${tag}-o` });
}

describe.runIf(realDbAvailable)("support's billing re-sync keeps the plan the customer pays for", () => {
  beforeAll(async () => {
    orgId = Number((await q(
      `INSERT INTO organizations (name, slug, owner_id, stripe_customer_id) VALUES ('${tag}', '${tag}', '${tag}-o', 'cus_${tag}') RETURNING id`,
    ))[0].id);
  });
  beforeEach(async () => {
    h.productTier = "pro";
    await q(`UPDATE organizations SET subscription_tier = 'pro', subscription_status = 'active', stripe_subscription_id = 'sub_${tag}_live', subscription_ended_at = NULL WHERE id = ${orgId}`);
  });
  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgId) await q(`DELETE FROM organizations WHERE id = ${orgId}`).catch(() => undefined);
    await pool.end();
  });

  it("stores the plan the product names, not the price's lookup key", async () => {
    h.subs = [sub("live", "active")];
    expect((await support("resync_stripe", { sync_type: "subscription" })).success).toBe(true);
    const after = await org();
    expect(after.subscriptionTier).toBe("pro");
    expect(limitsTierFor(after.subscriptionTier)).toBe("pro");
  });

  it("corrects a stored plan that is wrong, and answers with the plan's name", async () => {
    await q(`UPDATE organizations SET subscription_tier = 'free' WHERE id = ${orgId}`);
    h.subs = [sub("live", "active")];
    await support("resync_stripe", { sync_type: "subscription" });
    expect((await org()).subscriptionTier).toBe("pro");
    const details = await support("get_subscription_details", {});
    expect(details).toMatchObject({ success: true, data: { tier: "pro" } });
  });

  it("leaves the plan alone when Stripe does not say which plan the price is for", async () => {
    h.productTier = undefined;
    h.subs = [sub("live", "active")];
    const r = await support("resync_stripe", { sync_type: "subscription" });
    expect((await org()).subscriptionTier).toBe("pro");
    expect(r).toMatchObject({ data: { subscription: { tierReadFromStripe: false } } });
  });

  it("an unfinished second checkout does not replace the plan already running", async () => {
    h.subs = [sub("abandoned", "incomplete"), sub("live", "active")];
    await support("resync_stripe", { sync_type: "subscription" });
    expect(await org()).toMatchObject({ stripeSubscriptionId: `sub_${tag}_live`, subscriptionStatus: "active", subscriptionTier: "pro" });
    expect(await support("get_subscription_details", {})).toMatchObject({ data: { subscriptionId: `sub_${tag}_live`, status: "active" } });
  });

  it("a checkout that was never paid grants no plan", async () => {
    await q(`UPDATE organizations SET subscription_tier = 'free', subscription_status = 'trialing', stripe_subscription_id = NULL WHERE id = ${orgId}`);
    h.subs = [sub("abandoned", "incomplete")];
    await support("resync_stripe", { sync_type: "subscription" });
    expect((await org()).subscriptionTier).toBe("free");
  });

  it("stores an expired subscription in our spelling and starts the wind-down clock", async () => {
    h.subs = [sub("old", "incomplete_expired")];
    await support("resync_stripe", { sync_type: "subscription" });
    const after = await org();
    expect(after.subscriptionStatus).toBe("expired");
    expect(after.subscriptionEndedAt).not.toBeNull();
  });
});
