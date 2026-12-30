/**
 * A webhook handler whose state-critical write fails makes the webhook fail,
 * so Stripe redelivers (risk-money audit M7, #1099).
 *
 * These five handlers caught every error, logged it and returned: the route
 * acked 200, processWebhook kept the claim, and Stripe never retried. A
 * database blip during invoice.payment_failed started no dunning; during
 * subscription.paused / resumed the org's pause state was never written;
 * during invoice.paid / payment_succeeded the dunning stage was never cleared,
 * so a customer who had paid stayed past due.
 *
 * STATE_CRITICAL is the population: every handler the audit named, each with
 * the write that carries its state. Each case asserts the write was reached
 * (so a handler that returns early cannot pass by never failing) and that the
 * handler rejects. The last two cases pin the other side: a best-effort side
 * effect failing still does not fail the webhook.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../server/utils/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/referralReward", () => ({ markReferralPaid: vi.fn(async () => ({ marked: false })) }));
vi.mock("../../server/services/creatorProgram", () => ({ recordCreatorConversion: vi.fn(async () => undefined) }));
vi.mock("../../server/services/recognitionWorker", () => ({ recordStripeInvoicePaid: vi.fn(async () => undefined) }));
vi.mock("../../server/services/financial-ledger", () => ({ postRevenue: vi.fn(async () => undefined) }));
vi.mock("../../server/services/creditPoolGrandfather", () => ({ endGrandfatherAtRenewal: vi.fn(async () => undefined) }));

const h = vi.hoisted(() => ({
  org: { id: 41, subscriptionTier: "pro", dunningStage: "grace_period" as string, stripeSubscriptionId: "sub_plan" },
  handlePaymentFailed: vi.fn(async (..._a: unknown[]) => undefined),
  handlePaymentSucceeded: vi.fn(async (..._a: unknown[]) => undefined),
  updateOrganization: vi.fn(async (..._a: unknown[]) => undefined),
  logSubscriptionEvent: vi.fn(async (..._a: unknown[]) => undefined),
}));
// 2026-12-30: a paid invoice is also checked against plans that have ended,
// which reads the database. Tested in planEndWriteOff.realdb.test.ts.
vi.mock("../../server/services/planEndWriteOff", () => ({ notePaymentAfterPlanEnd: vi.fn(async () => {}) }));

vi.mock("../../server/services/dunning", () => ({
  dunningService: { handlePaymentFailed: h.handlePaymentFailed, handlePaymentSucceeded: h.handlePaymentSucceeded },
}));
vi.mock("../../server/storage", () => ({
  storage: {
    getOrganizationByStripeCustomerId: vi.fn(async () => h.org),
    updateOrganization: h.updateOrganization,
    logSubscriptionEvent: h.logSubscriptionEvent,
  },
  db: new Proxy({}, { get: () => () => { throw new Error("db not available in this test"); } }),
}));

import { WebhookHandlers } from "../../server/webhookHandlers";

const invoice = {
  id: "in_m7",
  customer: "cus_m7",
  billing_reason: "subscription_cycle",
  amount_due: 4900,
  amount_paid: 4900,
  attempt_count: 1,
  created: 1_790_000_000,
  currency: "usd",
  status_transitions: { paid_at: 1_790_000_100 },
  parent: { subscription_details: { subscription: "sub_plan" } },
  lines: { data: [] },
} as never;
const subscription = { id: "sub_plan", customer: "cus_m7", pause_collection: { resumes_at: 1_790_100_000 } } as never;

const blip = () => Promise.reject(new Error("synthetic database blip"));

const STATE_CRITICAL: Array<{ handler: string; write: ReturnType<typeof vi.fn>; run: () => Promise<void> }> = [
  { handler: "processPaymentFailed", write: h.handlePaymentFailed, run: () => WebhookHandlers.processPaymentFailed(invoice) },
  { handler: "processPaymentSucceeded", write: h.handlePaymentSucceeded, run: () => WebhookHandlers.processPaymentSucceeded(invoice) },
  { handler: "processSubscriptionPaused", write: h.updateOrganization, run: () => WebhookHandlers.processSubscriptionPaused(subscription) },
  { handler: "processSubscriptionResumed", write: h.updateOrganization, run: () => WebhookHandlers.processSubscriptionResumed(subscription) },
  { handler: "processInvoicePaid", write: h.handlePaymentSucceeded, run: () => WebhookHandlers.processInvoicePaid(invoice) },
];

beforeEach(() => {
  h.org.dunningStage = "grace_period";
  for (const f of [h.handlePaymentFailed, h.handlePaymentSucceeded, h.updateOrganization, h.logSubscriptionEvent]) {
    f.mockReset();
    f.mockResolvedValue(undefined);
  }
});

describe("state-critical webhook failures reach Stripe as failures (risk-money audit M7)", () => {
  it("covers every handler the audit named", () => {
    expect(STATE_CRITICAL.map((c) => c.handler).sort()).toEqual(
      ["processInvoicePaid", "processPaymentFailed", "processPaymentSucceeded", "processSubscriptionPaused", "processSubscriptionResumed"],
    );
  });

  for (const c of STATE_CRITICAL) {
    it(`${c.handler}: a failed state write rejects, so the claim is released and Stripe retries`, async () => {
      c.write.mockImplementationOnce(blip);
      await expect(c.run()).rejects.toThrow(/blip/);
      expect(c.write).toHaveBeenCalledTimes(1);
    });

    it(`${c.handler}: with the write succeeding, it resolves`, async () => {
      await expect(c.run()).resolves.toBeUndefined();
      expect(c.write).toHaveBeenCalledTimes(1);
    });
  }

  it("processWebhook releases the claim and rethrows when the dunning write fails", async () => {
    const internals = WebhookHandlers as unknown as {
      releaseClaim: (id: string) => Promise<void>;
      verifyAndParseEvent: (p: Buffer, s: string) => Promise<unknown>;
      claimEvent: (id: string, type: string) => Promise<boolean>;
    };
    const release = vi.spyOn(internals, "releaseClaim").mockResolvedValue(undefined);
    vi.spyOn(internals, "verifyAndParseEvent").mockResolvedValue({ id: "evt_m7", type: "invoice.payment_failed", data: { object: invoice } });
    vi.spyOn(internals, "claimEvent").mockResolvedValue(true);
    h.handlePaymentFailed.mockImplementationOnce(blip);
    await expect(WebhookHandlers.processWebhook(Buffer.from("{}"), "sig")).rejects.toThrow();
    expect(release).toHaveBeenCalledWith("evt_m7");
  });

  it("a best-effort failure (referral) still does not fail invoice.paid", async () => {
    const { markReferralPaid } = await import("../../server/services/referralReward");
    vi.mocked(markReferralPaid).mockRejectedValueOnce(new Error("referral down"));
    await expect(WebhookHandlers.processInvoicePaid(invoice)).resolves.toBeUndefined();
    expect(h.handlePaymentSucceeded).toHaveBeenCalledTimes(1);
  });

  it("an org not in dunning is not a failure: invoice.paid resolves without touching dunning", async () => {
    h.org.dunningStage = "none";
    await expect(WebhookHandlers.processInvoicePaid(invoice)).resolves.toBeUndefined();
    expect(h.handlePaymentSucceeded).not.toHaveBeenCalled();
  });
});
