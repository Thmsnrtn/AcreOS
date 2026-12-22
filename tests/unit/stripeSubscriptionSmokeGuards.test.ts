/**
 * The subscription checkout smoke (scripts/stripe-subscription-smoke-fixture.mjs)
 * pays on a Stripe-hosted page with a test card. Two pure guards decide what
 * it pays for and where:
 *   - testModeCheckoutUrl: the browser may pay only on a checkout.stripe.com
 *     session whose id starts cs_test_, so a staging misconfigured with live
 *     keys can never take real money through this suite.
 *   - pickStarterMonthly: the plan bought is Starter, monthly, $49 — the one
 *     the founder's live test buys — and nothing that merely resembles it.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import yaml from "js-yaml";
import {
  pickStarterMonthly,
  testModeCheckoutUrl,
  // @ts-expect-error — plain ESM script module with no type declarations
} from "../../scripts/stripe-subscription-smoke-fixture.mjs";

describe("testModeCheckoutUrl", () => {
  it("accepts a test-mode Checkout session", () => {
    const r = testModeCheckoutUrl("https://checkout.stripe.com/c/pay/cs_test_a1B2c3#fidkdWxOYHwnPyd1blpxYHZxWjA0");
    expect(r.ok).toBe(true);
    expect(r.sessionId).toBe("cs_test_a1B2c3");
  });

  it("refuses a live-mode session", () => {
    const r = testModeCheckoutUrl("https://checkout.stripe.com/c/pay/cs_live_a1B2c3");
    expect(r.ok).toBe(false);
    expect(r.reason).toMatch(/test-mode/);
  });

  it("refuses look-alike hosts, plain http, and URLs with no session", () => {
    expect(testModeCheckoutUrl("https://checkout.stripe.com.evil.example/c/pay/cs_test_x").ok).toBe(false);
    expect(testModeCheckoutUrl("https://evil.example/checkout.stripe.com/c/pay/cs_test_x").ok).toBe(false);
    expect(testModeCheckoutUrl("http://checkout.stripe.com/c/pay/cs_test_x").ok).toBe(false);
    expect(testModeCheckoutUrl("https://checkout.stripe.com/c/pay/").ok).toBe(false);
    expect(testModeCheckoutUrl("https://billing.stripe.com/p/session/test_x").ok).toBe(false);
    expect(testModeCheckoutUrl(undefined).ok).toBe(false);
  });
});

const price = (over: Record<string, unknown> = {}) => ({
  id: "price_starter_m",
  unit_amount: 4900,
  currency: "usd",
  recurring: { interval: "month" },
  active: true,
  metadata: { tier: "starter" },
  ...over,
});

describe("pickStarterMonthly", () => {
  it("picks the Starter monthly $49 price", () => {
    const catalog = [
      { name: "AcreOS Pro", metadata: {}, prices: [price({ id: "price_pro_m", unit_amount: 9900, metadata: { tier: "pro" } })] },
      { name: "AcreOS Starter", metadata: {}, prices: [price({ id: "price_starter_y", unit_amount: 49000, recurring: { interval: "year" } }), price()] },
    ];
    expect(pickStarterMonthly(catalog).priceId).toBe("price_starter_m");
  });

  it("reads the tier from the product when the price carries none", () => {
    const catalog = [{ name: "AcreOS Starter", metadata: { tier: "starter" }, prices: [price({ metadata: {} })] }];
    expect(pickStarterMonthly(catalog).priceId).toBe("price_starter_m");
  });

  it("finds nothing when only near-misses exist, and lists what it saw", () => {
    const catalog = [
      {
        name: "AcreOS Starter",
        metadata: {},
        prices: [
          price({ id: "a", unit_amount: 4100 }),
          price({ id: "b", recurring: { interval: "year" } }),
          price({ id: "c", active: false }),
          price({ id: "d", recurring: null }),
          price({ id: "e", metadata: { tier: "pro" } }),
        ],
      },
    ];
    const r = pickStarterMonthly(catalog);
    expect(r.priceId).toBeNull();
    expect(r.seen).toHaveLength(5);
  });

  it("survives an empty or malformed catalog", () => {
    expect(pickStarterMonthly([]).priceId).toBeNull();
    expect(pickStarterMonthly({ error: "x" }).priceId).toBeNull();
    expect(pickStarterMonthly(null).priceId).toBeNull();
  });
});

describe("the workflow", () => {
  const wf = yaml.load(readFileSync(".github/workflows/stripe-subscription-smoke.yml", "utf8")) as {
    on: Record<string, unknown>;
    jobs: Record<string, { env: Record<string, string>; steps: { id?: string; if?: string; run?: string }[] }>;
  };
  const job = wf.jobs["stripe-subscription-smoke"];

  it("runs against staging only", () => {
    expect(job.env.STRIPE_SUBSCRIPTION_SMOKE_URL).toBe("https://acreos-staging.fly.dev");
  });

  it("is on demand, not after every staging deploy", () => {
    expect(Object.keys(wf.on)).not.toContain("workflow_run");
    expect(Object.keys(wf.on)).toContain("workflow_dispatch");
  });

  it("verifies whenever setup succeeded and always cleans up", () => {
    const verify = job.steps.find((s) => s.id === "verify");
    expect(verify?.if).toContain("steps.setup.outcome == 'success'");
    const cleanup = job.steps.find((s) => s.run?.includes("fixture.mjs cleanup"));
    expect(cleanup?.if).toContain("always()");
  });
});
