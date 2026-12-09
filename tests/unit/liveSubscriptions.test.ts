/**
 * Which of a customer's Stripe subscriptions still bill, or can still start
 * billing (risk-money audit M1, #1099). Checkout sends a customer holding any
 * of these to the billing portal instead of opening a second subscription, so
 * a status missing here is a second subscription waiting to happen.
 *
 * Drives the REAL stripeService over a mocked Stripe client.
 */
import { describe, expect, it, vi } from "vitest";

const list = vi.hoisted(() => vi.fn());
vi.mock("../../server/stripeClient", () => ({
  getUncachableStripeClient: async () => ({ subscriptions: { list } }),
}));

import { LIVE_SUBSCRIPTION_STATUSES, stripeService } from "../../server/stripeService";

const ALL_STATUSES = ["active", "trialing", "past_due", "unpaid", "paused", "incomplete", "incomplete_expired", "canceled"];

describe("stripeService.liveSubscriptions", () => {
  it("keeps every status that bills or can start billing, and drops only the terminal ones", async () => {
    list.mockResolvedValueOnce({ data: ALL_STATUSES.map((status) => ({ id: `sub_${status}`, status })) });
    const live = await stripeService.liveSubscriptions("cus_1");
    expect(live.map((s) => s.status).sort()).toEqual(
      ["active", "incomplete", "past_due", "paused", "trialing", "unpaid"],
    );
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ customer: "cus_1" }));
    // Exhaustive over Stripe's statuses: each is either live or terminal.
    expect([...LIVE_SUBSCRIPTION_STATUSES, "incomplete_expired", "canceled"].sort()).toEqual([...ALL_STATUSES].sort());
  });

  it("does not answer 'none' when Stripe cannot be read", async () => {
    list.mockRejectedValueOnce(new Error("Stripe is down"));
    await expect(stripeService.liveSubscriptions("cus_1")).rejects.toThrow(/Stripe is down/);
  });
});
