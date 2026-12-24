import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * webhookRevenueIsolation.test.ts — shared-Stripe-account isolation on the
 * autopilot revenue-sense bus (commit 4ad77411).
 *
 * Eighty Chains shares one live Stripe account with Foundry and personal land sales,
 * so `invoice.paid` / dispute / churn events for THOSE businesses arrive on the
 * same webhook. `emitRevenueSense` must only feed the autopilot perception bus
 * (`recordSense`) for events whose customer resolves to an Eighty Chains org —
 * otherwise Foundry's revenue and land-sale churn would pollute the brain's
 * money signals. This pins that gate in both directions.
 *
 * P-4 D3-b contract update: a skip of a CONSUMED event type is no longer
 * silent — it is ledgered as a `revenue_sense_skipped` sense row carrying
 * the reason (foreign_customer vs unresolved_customer). The isolation
 * property is unchanged: no revenue/churn SIGNAL is ever recorded for a
 * non-Eighty Chains event; the ledger row is an audit count, not a signal, and
 * outwardSignalFrom never reads it. The old boolean gate also conflated
 * "not ours" with "the lookup threw" — the unresolved case is pinned
 * separately below.
 */

// Controllable set of Stripe customer ids that resolve to an Eighty Chains org.
const acreos = vi.hoisted(() => ({ ids: new Set<string>(), fail: false }));

vi.mock("../../server/stripeClient", () => ({
  getUncachableStripeClient: vi.fn(),
  getStripeSecretKey: vi.fn(() => "sk_test_123"),
}));

vi.mock("../../server/storage", () => ({
  storage: {
    getOrganizationByStripeCustomerId: vi.fn(async (id: string) => {
      if (acreos.fail) throw new Error("storage unavailable");
      return acreos.ids.has(id) ? { id: 1, name: "Eighty Chains Org" } : undefined;
    }),
  },
  db: {
    select: vi.fn(() => ({ from: vi.fn(() => ({ where: vi.fn(() => ({ limit: vi.fn(() => []) })) })) })),
    insert: vi.fn(() => ({ values: vi.fn(() => ({ onConflictDoNothing: vi.fn() })) })),
  },
}));

// Typed with recordSense's real signature so mock.calls tuples are
// [kind, value, detail?] — an untyped vi.fn() makes them [] and the
// signalCalls/ledgerCalls destructuring below becomes a TS diagnostic
// (check:tests ratchet, audit-pr984 D1).
const recordSense = vi.hoisted(() =>
  vi.fn(
    async (
      _kind: string,
      _value: number,
      _detail?: Record<string, unknown>,
    ): Promise<boolean> => true,
  ),
);
vi.mock("../../server/services/autopilot/perception", () => ({ recordSense }));

import { WebhookHandlers } from "../../server/webhookHandlers";
import type Stripe from "stripe";

// emitRevenueSense is private + fire-and-forget (`void isAcreosCustomer().then`).
// Reach it directly and let the microtask/promise chain settle before asserting.
function emit(event: Stripe.Event): void {
  (WebhookHandlers as unknown as { emitRevenueSense(e: Stripe.Event): void }).emitRevenueSense(event);
}
const settle = () => new Promise((r) => setImmediate(r));

function invoicePaid(customer: string | null, amountPaid = 4900): Stripe.Event {
  return {
    type: "invoice.paid",
    data: { object: { id: "in_1", customer, amount_paid: amountPaid } },
  } as unknown as Stripe.Event;
}

beforeEach(() => {
  acreos.ids = new Set();
  acreos.fail = false;
  recordSense.mockClear();
});

// The sense calls that are SIGNALS (the brain's money perception). A skip
// ledger row is not in this set — isolation is judged on these.
const SIGNAL_KINDS = new Set([
  "revenue_delta",
  "dunning_pressure",
  "payment_recovered",
  "churn_signal",
  "trial_ending",
]);
const signalCalls = () =>
  recordSense.mock.calls.filter(([kind]) => SIGNAL_KINDS.has(kind));
const ledgerCalls = () =>
  recordSense.mock.calls.filter(([kind]) => kind === "revenue_sense_skipped");

describe("webhook revenue-sense isolation (shared Stripe account)", () => {
  it("feeds the perception bus for an Eighty Chains-customer invoice.paid", async () => {
    acreos.ids = new Set(["cus_acme"]);
    emit(invoicePaid("cus_acme", 4900));
    await settle();
    expect(recordSense).toHaveBeenCalledTimes(1);
    expect(recordSense).toHaveBeenCalledWith("revenue_delta", 4900, { invoice: "in_1" });
  });

  it("records NO SIGNAL for a non-Eighty Chains customer, and ledgers the skip as foreign (D3-b)", async () => {
    // Customer resolves to no Eighty Chains org → foreign revenue: no signal may
    // be perceived, but the drop is ledgered, never silent.
    emit(invoicePaid("cus_foundry", 250000));
    await settle();
    expect(signalCalls()).toHaveLength(0);
    expect(ledgerCalls()).toHaveLength(1);
    expect(recordSense).toHaveBeenCalledWith(
      "revenue_sense_skipped",
      1,
      expect.objectContaining({
        type: "invoice.paid",
        reason: "foreign_customer",
        customer: "cus_foundry",
      }),
    );
  });

  it("records NO SIGNAL when the event carries no customer, and ledgers it as unresolved (D3-b)", async () => {
    emit(invoicePaid(null));
    await settle();
    expect(signalCalls()).toHaveLength(0);
    expect(ledgerCalls()).toHaveLength(1);
    expect(recordSense).toHaveBeenCalledWith(
      "revenue_sense_skipped",
      1,
      expect.objectContaining({ type: "invoice.paid", reason: "unresolved_customer" }),
    );
  });

  it("ledgers an UNRESOLVED skip when the org lookup itself throws (D3-b)", async () => {
    // The old boolean gate returned false on a storage error, so a real
    // Eighty Chains event vanished exactly like a foreign one. Now the lookup
    // failure is its own ledgered reason, distinct from foreign.
    acreos.fail = true;
    emit(invoicePaid("cus_acme", 4900));
    await settle();
    expect(signalCalls()).toHaveLength(0);
    expect(ledgerCalls()).toHaveLength(1);
    expect(recordSense).toHaveBeenCalledWith(
      "revenue_sense_skipped",
      1,
      expect.objectContaining({ reason: "unresolved_customer", customer: "cus_acme" }),
    );
  });

  it("does not even ledger a foreign event of a type the sense path never consumes", async () => {
    // emitRevenueSense is called for every dispatched event; only the six
    // consumed types can be "skipped" in the D3-b sense. Anything else was
    // never going to be perceived, so it stays uncounted by design.
    const foreignIntent = {
      type: "payment_intent.succeeded",
      data: { object: { id: "pi_foundry", customer: "cus_foundry" } },
    } as unknown as Stripe.Event;
    emit(foreignIntent);
    await settle();
    expect(recordSense).not.toHaveBeenCalled();
  });

  it("isolates churn signals too — foreign subscription cancels don't page", async () => {
    const foreignCancel = {
      type: "customer.subscription.deleted",
      data: { object: { id: "sub_foundry", customer: "cus_foundry" } },
    } as unknown as Stripe.Event;
    emit(foreignCancel);
    await settle();
    expect(signalCalls()).toHaveLength(0);
    expect(ledgerCalls()).toHaveLength(1);
    expect(recordSense).toHaveBeenCalledWith(
      "revenue_sense_skipped",
      1,
      expect.objectContaining({
        type: "customer.subscription.deleted",
        reason: "foreign_customer",
      }),
    );
    recordSense.mockClear();

    acreos.ids = new Set(["cus_acme"]);
    const acreosCancel = {
      type: "customer.subscription.deleted",
      data: { object: { id: "sub_acme", customer: "cus_acme" } },
    } as unknown as Stripe.Event;
    emit(acreosCancel);
    await settle();
    expect(recordSense).toHaveBeenCalledWith("churn_signal", 1, { subscription: "sub_acme", reason: "cancelled" });
  });

  it("resolves the customer whether it arrives as a string or an expanded object", async () => {
    acreos.ids = new Set(["cus_acme"]);
    const expanded = {
      type: "invoice.paid",
      data: { object: { id: "in_2", customer: { id: "cus_acme" }, amount_paid: 7900 } },
    } as unknown as Stripe.Event;
    emit(expanded);
    await settle();
    expect(recordSense).toHaveBeenCalledWith("revenue_delta", 7900, { invoice: "in_2" });
  });
});
