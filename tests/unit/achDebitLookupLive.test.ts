/**
 * What the LIVE processor does when a debit's answer goes missing.
 * `achAutopayMoneyPath.test.ts` drives the engine with a stand-in; this pins
 * the two facts the engine relies on: which Stripe errors mean "no", and that
 * the lookup finds this attempt's debit and no other, on the lender's account.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  createError: null as unknown,
  clientError: null as Error | null,
  intents: [] as Array<{ id: string; status: string; metadata: Record<string, string> }>,
  lists: [] as unknown[],
}));

vi.mock("../../server/stripeClient", () => ({
  getUncachableStripeClient: async () => {
    if (h.clientError) throw h.clientError;
    return {
      paymentIntents: {
        create: async () => { throw h.createError; },
        // The real client returns a list that pages itself when iterated.
        list: (params: unknown, options: unknown) => {
          h.lists.push({ params, options });
          return (async function* () { yield* h.intents; })();
        },
      },
    };
  },
}));

import { stripeAchProcessor } from "../../server/services/achAutopay";

const CLAIMED = new Date("2026-08-01T12:00:00Z");
const submit = () => stripeAchProcessor.submitDebit({
  processorAccountId: "acct_lender", processorCustomerId: "cus_1", processorPaymentMethodId: "pm_1", amountCents: 100_000,
  idempotencyKey: "k", description: "d", metadata: {},
});
const find = () => stripeAchProcessor.findDebit({
  processorAccountId: "acct_lender", processorCustomerId: "cus_1", claimedAt: CLAIMED, noteId: 42, periodKey: "2026-08-01", attemptNumber: 1,
});
const mine = { type: "borrower_ach_autopay", noteId: "42", periodKey: "2026-08-01", attemptNumber: "1" };

beforeEach(() => {
  h.createError = null;
  h.clientError = null;
  h.intents = [];
  h.lists = [];
});

describe("what a failed request says about the debit", () => {
  const err = (over: object) => Object.assign(new Error("stripe"), over);
  it.each([
    ["a timeout or dropped connection", err({ type: "StripeConnectionError" }), "none"],
    ["Stripe's own 500", err({ type: "StripeAPIError", statusCode: 500 }), "none"],
    ["the same key still in use", err({ type: "StripeInvalidRequestError", statusCode: 409 }), "none"],
    ["the same key used for another request", err({ type: "StripeIdempotencyError", statusCode: 400 }), "none"],
    ["a declined debit", err({ type: "StripeCardError", statusCode: 402, code: "debit_not_authorized" }), "refused"],
    ["a bad request", err({ type: "StripeInvalidRequestError", statusCode: 400 }), "refused"],
    ["a lender who disconnected", err({ type: "StripePermissionError", statusCode: 403 }), "refused"],
    ["too many requests", err({ type: "StripeRateLimitError", statusCode: 429 }), "not_tried"],
    ["our own key turned away", err({ type: "StripeAuthenticationError", statusCode: 401 }), "not_tried"],
  ])("%s", async (_name, error, answer) => {
    h.createError = error;
    expect(await submit()).toMatchObject({ ok: false, answer });
  });

  it("no client to send with means nothing was sent", async () => {
    h.clientError = new Error("no key");
    expect(await submit()).toMatchObject({ ok: false, answer: "not_tried" });
  });
});

describe("looking a debit up", () => {
  it("finds this attempt's debit on the lender's account, whatever else the borrower has there", async () => {
    h.intents = [
      { id: "pi_card", status: "succeeded", metadata: { ...mine, type: "borrower_portal_payment" } },
      { id: "pi_other_note", status: "succeeded", metadata: { ...mine, noteId: "43" } },
      { id: "pi_other_month", status: "succeeded", metadata: { ...mine, periodKey: "2026-07-01" } },
      { id: "pi_other_try", status: "succeeded", metadata: { ...mine, attemptNumber: "2" } },
      { id: "pi_mine", status: "processing", metadata: mine },
    ];
    expect(await find()).toEqual({ paymentIntentId: "pi_mine", state: { state: "pending" } });
    expect(h.lists).toEqual([{
      params: { customer: "cus_1", created: { gte: CLAIMED.getTime() / 1000 - 300 }, limit: 100 },
      options: { stripeAccount: "acct_lender" },
    }]);
  });

  it("none there is an answer", async () => {
    h.intents = [{ id: "pi_other", status: "succeeded", metadata: { ...mine, noteId: "7" } }];
    expect(await find()).toBeNull();
  });

  it("no answer is not none", async () => {
    h.clientError = new Error("connection refused");
    await expect(find()).rejects.toThrow("connection refused");
  });
});
