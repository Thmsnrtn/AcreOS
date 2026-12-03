import { expect, type Frame, type Locator, type Page } from "@playwright/test";

/**
 * Shared Stripe hosted-page driver for the payment smokes
 * (e2e-smoke-expansion-step0-2026-12.md §6: ONE helper for Suite A
 * Land and Suite B Buy-and-Hold, so the hosted-page selectors are
 * captured once, not per suite).
 *
 * Drives a Stripe-hosted payment page (payment link or Checkout)
 * with the standard test card.
 *
 * WHAT THE FIRST LIVE RUN PINNED (BH run 47021639741, 2026-12-02;
 * error-context snapshot + failure screenshot + trace, read
 * first-hand):
 * - The whole Checkout UI lives inside ONE outer iframe in the
 *   top document; only the banner/footer are top-frame. A driver
 *   that searches `page.locator` (top frame only) can NEVER see
 *   the form — the original 30s timeout was exactly that. Every
 *   lookup below therefore searches the page AND all its frames.
 * - NO payment method is pre-selected: the Card/Bank/Klarna
 *   accordion renders with every radio empty and NO card inputs
 *   mounted anywhere. The driver must click the "Card" method
 *   button first; only then do the card fields mount, inside the
 *   Stripe Elements inner frame (js.stripe.com/v3
 *   elements-inner-*) nested in the app frame.
 * - The submit button's accessible name is exactly "Pay".
 *   Matching /pay/i loosely across frames would also hit the
 *   express-checkout frame's "Apple Pay" / "Pay securely with
 *   Link" buttons, so the name is pinned anchored: /^pay$/i.
 *
 * STILL CONVENTION, NOT YET OBSERVED: the input attribute chains
 * (autocomplete cc-number / cc-exp / cc-csc + name/placeholder
 * fallbacks) inside the Elements frame. The failed run never got
 * the fields mounted, so no snapshot of them exists; the chains
 * are Stripe Elements' long-standing conventions, never disproven
 * (never reached). If a re-run still misses them, its retained
 * trace captures the mounted fields for the final pin.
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

type Scope = Page | Frame;

const CARD_NUMBER_SELECTORS = [
  'input[autocomplete="cc-number"]',
  'input[name="cardNumber"]',
  'input[placeholder*="1234"]',
];
const CARD_EXPIRY_SELECTORS = [
  'input[autocomplete="cc-exp"]',
  'input[name="cardExpiry"]',
  'input[placeholder*="MM"]',
];
const CARD_CVC_SELECTORS = [
  'input[autocomplete="cc-csc"]',
  'input[name="cardCvc"]',
  'input[placeholder*="CVC"]',
];

/** The original .or() chain, built against one frame scope. */
function chainIn(scope: Scope, selectors: string[]): Locator {
  let loc = scope.locator(selectors[0]);
  for (const s of selectors.slice(1)) loc = loc.or(scope.locator(s));
  return loc.first();
}

/**
 * Poll the page and every frame until `build` yields a VISIBLE
 * locator in some scope, or the deadline passes (returns null).
 * Frame sets change as Stripe mounts iframes, so the scopes are
 * re-read on every pass.
 */
async function findVisible(
  page: Page,
  build: (scope: Scope) => Locator,
  timeoutMs: number,
): Promise<Locator | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const scopes: Scope[] = [page, ...page.frames()];
    for (const scope of scopes) {
      const loc = build(scope);
      if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) {
        return loc;
      }
    }
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(250);
  }
}

/**
 * Make the card fields exist and return the card-number input.
 * Payment links and some Checkout layouts pre-select Card (fields
 * already mounted); the observed Checkout layout selects NOTHING,
 * so the "Card" accordion button must be clicked to mount the
 * Elements frame before any card input exists.
 */
async function mountCardFields(page: Page): Promise<Locator> {
  const already = await findVisible(page, (s) => chainIn(s, CARD_NUMBER_SELECTORS), 5_000);
  if (already) return already;

  const cardMethod = await findVisible(
    page,
    (s) =>
      s
        .getByRole("button", { name: /^card/i })
        .or(s.getByRole("radio", { name: /^card/i }))
        .first(),
    20_000,
  );
  if (cardMethod) await cardMethod.click();

  const mounted = await findVisible(page, (s) => chainIn(s, CARD_NUMBER_SELECTORS), 30_000);
  if (!mounted) {
    throw new Error(
      "stripe-hosted-page: card number input never became visible in any frame " +
        "(searched top page + all iframes for 30s after selecting the Card method). " +
        "The retained trace's snapshot shows the mounted Elements frame — pin its real input selectors here.",
    );
  }
  return mounted;
}

export async function payOnStripeHostedPage(page: Page): Promise<void> {
  const cardNumber = await mountCardFields(page);
  await cardNumber.fill(STRIPE_TEST_CARD.number);

  // Expiry / CVC mount in the same Elements frame as the number;
  // resolve them cross-frame the same way (frame sets are polled,
  // so the sibling fields are found wherever they live).
  const expiry = await findVisible(page, (s) => chainIn(s, CARD_EXPIRY_SELECTORS), 15_000);
  if (!expiry) throw new Error("stripe-hosted-page: card expiry input never became visible in any frame.");
  await expiry.fill(STRIPE_TEST_CARD.expiry);

  const cvc = await findVisible(page, (s) => chainIn(s, CARD_CVC_SELECTORS), 15_000);
  if (!cvc) throw new Error("stripe-hosted-page: card CVC input never became visible in any frame.");
  await cvc.fill(STRIPE_TEST_CARD.cvc);

  // Optional fields: fill only when present (layouts vary between
  // payment links and Checkout, and by account country settings).
  const name = await findVisible(
    page,
    (s) => s.locator('input[autocomplete="cc-name"], input[name="billingName"]').first(),
    2_500,
  );
  if (name) await name.fill(STRIPE_TEST_CARD.name);
  const zip = await findVisible(
    page,
    (s) => s.locator('input[autocomplete="postal-code"], input[name="billingPostalCode"]').first(),
    2_500,
  );
  if (zip) await zip.fill(STRIPE_TEST_CARD.zip);
  // Checkout asks for an email (contact information); payment
  // links may ask for one for the receipt. It renders in the app
  // frame at load, alongside the payment section.
  const email = await findVisible(page, (s) => s.locator('input[type="email"]').first(), 5_000);
  if (email) await email.fill("stripe-smoke@acreos.test");

  // Pinned name: exactly "Pay" (see header). The submit fallback
  // stays last so an express-checkout button can never win.
  const payButton = await findVisible(
    page,
    (s) =>
      s
        .getByRole("button", { name: /^pay$/i })
        .or(s.getByRole("button", { name: /^subscribe/i }))
        .or(s.locator('button[type="submit"]'))
        .first(),
    15_000,
  );
  if (!payButton) throw new Error("stripe-hosted-page: no Pay/submit button became visible in any frame.");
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
        // The confirmation text, when Stripe shows one, renders
        // inside the app iframe — search every frame, not just
        // the top document.
        const scopes: Scope[] = [page, ...page.frames()];
        for (const scope of scopes) {
          const confirmation = scope.getByText(/payment successful|thank you|payment received/i).first();
          if (await confirmation.isVisible().catch(() => false)) return "confirmation-shown";
        }
        return "still-on-stripe";
      },
      { timeout: 60_000, intervals: [1_000, 2_000, 5_000] },
    )
    .not.toBe("still-on-stripe");
}
