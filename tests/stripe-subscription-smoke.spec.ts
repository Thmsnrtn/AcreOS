import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { payOnStripeHostedPage, expectStripePaymentAccepted } from "./stripe-hosted-page";

/**
 * Subscription checkout smoke (browser half). A brand-new account buys the
 * Starter monthly plan on Stripe Checkout with the standard test card.
 *
 * Division of labor (as in the land smoke):
 * - scripts/stripe-subscription-smoke-fixture.mjs `setup` creates the
 *   account and the Checkout session through the product API, and refuses
 *   any session that is not test mode (cs_test_).
 * - THIS spec pays on the hosted page only.
 * - `verify` asserts the plan landed on the org. A green browser run with no
 *   plan on the org is a FAILED suite: the workflow runs verify whenever
 *   setup succeeded, and its failure fails the job.
 */

const FIXTURE_PATH = process.env.STRIPE_SUBSCRIPTION_FIXTURE || "stripe-subscription-fixture.json";

interface SubscriptionFixture {
  url: string;
  priceId: string;
  orgId: number;
}

function readFixture(): SubscriptionFixture {
  let raw: string;
  try {
    raw = readFileSync(FIXTURE_PATH, "utf8");
  } catch {
    throw new Error(`STRIPE SUBSCRIPTION SMOKE NOT CONFIGURED: fixture ${FIXTURE_PATH} missing — the setup step did not produce it; its own failure names why.`);
  }
  const fixture = JSON.parse(raw) as SubscriptionFixture;
  if (!fixture.url || !fixture.priceId || !fixture.orgId) {
    throw new Error(`STRIPE SUBSCRIPTION SMOKE NOT CONFIGURED: fixture is incomplete (keys: ${Object.keys(fixture).join(", ")}).`);
  }
  return fixture;
}

test("a new account pays for Starter monthly on Stripe Checkout (test card)", async ({ page }) => {
  const fixture = readFixture();
  const url = new URL(fixture.url);
  // Belt and braces with the fixture's own check: test-mode Checkout only.
  expect(url.hostname).toBe("checkout.stripe.com");
  expect(url.pathname).toContain("/cs_test_");
  await page.goto(fixture.url, { waitUntil: "domcontentloaded" });
  await payOnStripeHostedPage(page);
  await expectStripePaymentAccepted(page);
});
