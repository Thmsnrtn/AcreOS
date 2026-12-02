import { expect, type Page } from "@playwright/test";

/**
 * Shared Stripe hosted-page driver for the payment smokes
 * (e2e-smoke-expansion-step0-2026-12.md §6: ONE helper for Suite A
 * Land and Suite B Buy-and-Hold, so the hosted-page selectors are
 * captured once, not per suite).
 *
 * Drives a Stripe-hosted payment page (payment link or Checkout)
 * with the standard test card. SELECTOR HONESTY: the locator
 * chains below are written from Stripe's hosted-page conventions
 * (autocomplete-driven inputs, a single pay/subscribe button) but
 * are UNPROVEN against the live page until a first run captures
 * them — Step-0 §7 budgets exactly that discovery: the smokes run
 * with traces/video retained on failure so the first red run
 * yields the real selectors, which then get pinned here.
 */

export const STRIPE_TEST_CARD = {
  number: "4242424242424242",
  // A future expiry, computed so the suite never rots on a
  // calendar boundary: December, three years out.
  expiry: `12/${String((new Date().getFullYear() + 3) % 100).padStart(2, "0")}`,
  cvc: "424",
  name: "Stripe Smoke",
  zip: "01752",
};

export async function payOnStripeHostedPage(page: Page): Promise<void> {
  // Card number — Stripe's hosted pages use autocomplete="cc-number"
  // (current Payment Element / payment links) or a name attribute.
  const cardNumber = page
    .locator('input[autocomplete="cc-number"]')
    .or(page.locator('input[name="cardNumber"]'))
    .or(page.locator('input[placeholder*="1234"]'))
    .first();
  await cardNumber.waitFor({ state: "visible", timeout: 30_000 });
  await cardNumber.fill(STRIPE_TEST_CARD.number);

  const expiry = page
    .locator('input[autocomplete="cc-exp"]')
    .or(page.locator('input[name="cardExpiry"]'))
    .or(page.locator('input[placeholder*="MM"]'))
    .first();
  await expiry.fill(STRIPE_TEST_CARD.expiry);

  const cvc = page
    .locator('input[autocomplete="cc-csc"]')
    .or(page.locator('input[name="cardCvc"]'))
    .or(page.locator('input[placeholder*="CVC"]'))
    .first();
  await cvc.fill(STRIPE_TEST_CARD.cvc);

  // Optional fields: fill only when present (layouts vary between
  // payment links and Checkout, and by account country settings).
  const name = page.locator('input[autocomplete="cc-name"], input[name="billingName"]').first();
  if (await name.isVisible().catch(() => false)) await name.fill(STRIPE_TEST_CARD.name);
  const zip = page.locator('input[autocomplete="postal-code"], input[name="billingPostalCode"]').first();
  if (await zip.isVisible().catch(() => false)) await zip.fill(STRIPE_TEST_CARD.zip);
  // Payment links may ask for an email for the receipt.
  const email = page.locator('input[type="email"]').first();
  if (await email.isVisible().catch(() => false)) await email.fill("stripe-smoke@acreos.test");

  const payButton = page
    .getByRole("button", { name: /pay|subscribe/i })
    .or(page.locator('button[type="submit"]'))
    .first();
  await payButton.click();
}

/**
 * The payment completed when the hosted page leaves Stripe (the
 * link's configured redirect back to the app) or shows its own
 * confirmation. Either surface proves the card was charged; the
 * LEDGER posting is the fixture's verify step, never inferred
 * from this page.
 */
/** Host check by parsed hostname — never a substring regex on a
 * URL (an unanchored match would accept lookalike hosts). */
export function isStripeHostedUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname;
    return host === "stripe.com" || host.endsWith(".stripe.com");
  } catch {
    return false;
  }
}

export async function expectStripePaymentAccepted(page: Page): Promise<void> {
  await expect
    .poll(
      async () => {
        const url = page.url();
        if (!isStripeHostedUrl(url)) return "redirected-off-stripe";
        const confirmation = page.getByText(/payment successful|thank you|payment received/i).first();
        if (await confirmation.isVisible().catch(() => false)) return "confirmation-shown";
        return "still-on-stripe";
      },
      { timeout: 60_000, intervals: [1_000, 2_000, 5_000] },
    )
    .not.toBe("still-on-stripe");
}
