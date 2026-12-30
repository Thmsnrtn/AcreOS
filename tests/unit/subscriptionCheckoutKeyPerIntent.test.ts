/**
 * A subscription checkout's Stripe idempotency key covers what the session
 * actually contains (risk-money audit M15, #1099).
 *
 * The key was customer + price + org, kept 24h by Stripe. Inside that day a
 * checkout with any parameter changed (a promo code, a trial length, the
 * renewal terms) reused the key with different parameters, which Stripe
 * refuses — the customer saw a 500 — and re-subscribing to the same plan was
 * handed the first, stale session.
 *
 * Driven through the real `createCheckoutSession`, reading the key it hands
 * the (mocked) Stripe client.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ keys: [] as string[], now: 1_800_000_000_000 }));

vi.mock("../../server/stripeClient", () => ({
  getUncachableStripeClient: async () => ({
    checkout: {
      sessions: {
        create: async (_params: unknown, opts: { idempotencyKey: string }) => {
          h.keys.push(opts.idempotencyKey);
          return { id: `cs_${h.keys.length}`, url: "https://checkout.stripe.test/s" };
        },
        list: async () => ({ data: [], has_more: false }),
      },
    },
  }),
}));
vi.mock("../../server/utils/clock", () => ({ clock: { nowMs: () => h.now, now: () => new Date(h.now) } }));

import { stripeService } from "../../server/stripeService";

const checkout = (opts: { trialDays?: number; couponId?: string; renewalTerms?: string } = {}) =>
  stripeService.createCheckoutSession(
    "cus_1",
    "price_pro_month",
    "https://app.test/settings?subscription=success",
    "https://app.test/settings?subscription=cancelled",
    { organizationId: "7" },
    opts.trialDays,
    { couponId: opts.couponId, renewalTerms: opts.renewalTerms },
  );

beforeEach(() => {
  h.keys = [];
  h.now = 1_800_000_000_000;
});

describe("M15: one key per checkout intent", () => {
  it("a double-click (same parameters, same moment) folds into one session", async () => {
    await checkout();
    h.now += 2_000;
    await checkout();
    expect(h.keys[0]).toBe(h.keys[1]);
  });

  it.each([
    ["a promo code applied", { couponId: "FLASH20" }],
    ["a different trial length", { trialDays: 14 }],
    ["different renewal terms", { renewalTerms: "Renews monthly at $49.00." }],
  ])("%s within the day gets its own key (Stripe would refuse the reuse)", async (_label, changed) => {
    await checkout();
    h.now += 2_000;
    await checkout(changed);
    expect(h.keys[0]).not.toBe(h.keys[1]);
  });

  it("re-subscribing to the same plan later the same day is not handed the old session", async () => {
    await checkout();
    h.now += 3 * 60 * 60 * 1000;
    await checkout();
    expect(h.keys[0]).not.toBe(h.keys[1]);
  });
});
