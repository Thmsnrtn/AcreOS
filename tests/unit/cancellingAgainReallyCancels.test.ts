/**
 * Cancel, change your mind, cancel again — the same day.
 *
 * Drives the REAL stripeService over a Stripe stand-in that keeps idempotency
 * keys the way Stripe documents them: a repeated key gets the first response
 * back and changes nothing. With one fixed key per subscription the second
 * cancel was answered "cancelled" while the subscription went on renewing
 * (Cal. Bus. & Prof. Code § 17602(d)(1): cancelling online must cancel).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const stripe = vi.hoisted(() => {
  const state = { cancelAtPeriodEnd: false, answered: new Map<string, unknown>() };
  return {
    state,
    client: {
      subscriptions: {
        update: async (id: string, params: { cancel_at_period_end: boolean }, options?: { idempotencyKey?: string }) => {
          const key = options?.idempotencyKey;
          if (key && state.answered.has(key)) return state.answered.get(key);
          state.cancelAtPeriodEnd = params.cancel_at_period_end;
          const answer = { id, cancel_at_period_end: params.cancel_at_period_end };
          if (key) state.answered.set(key, answer);
          return answer;
        },
      },
    },
  };
});
vi.mock("../../server/stripeClient", () => ({ getUncachableStripeClient: async () => stripe.client }));

import { stripeService } from "../../server/stripeService";

beforeEach(() => {
  stripe.state.cancelAtPeriodEnd = false;
  stripe.state.answered.clear();
});

describe("stripeService.cancelAtPeriodEnd", () => {
  it("a second cancel the same day cancels, after the first was undone", async () => {
    await stripeService.cancelAtPeriodEnd("sub_1");
    expect(stripe.state.cancelAtPeriodEnd).toBe(true);

    // "Don't cancel subscription" in Stripe's billing portal.
    await stripe.client.subscriptions.update("sub_1", { cancel_at_period_end: false });
    expect(stripe.state.cancelAtPeriodEnd).toBe(false);

    await stripeService.cancelAtPeriodEnd("sub_1");
    expect(stripe.state.cancelAtPeriodEnd).toBe(true);
  });

  it("a double-click still leaves it cancelled once", async () => {
    await Promise.all([stripeService.cancelAtPeriodEnd("sub_1"), stripeService.cancelAtPeriodEnd("sub_1")]);
    expect(stripe.state.cancelAtPeriodEnd).toBe(true);
  });
});
