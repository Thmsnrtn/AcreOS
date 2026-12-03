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
 * THE CARD CHAINS ARE NOW OBSERVED WORKING: BH run 47032406313
 * (2026-12-02) mounted the Elements fields and the retained
 * attribute chains filled them correctly (error-context snapshot:
 * Card number 4242…, Expiration 12/29, Security code, Name on
 * card — all populated).
 *
 * WHAT THAT RUN PINNED ABOUT EMAIL + ZIP (round 4): both fills
 * MISSED. The live fields are textboxes with accessible names
 * "Email" (app frame, Contact information group) and "ZIP code"
 * (Elements billing section), carrying NEITHER guessed attribute
 * — no input[type="email"], no postal-code/billingPostalCode
 * attribute — so the attribute-only lookups silently skipped
 * both, the Pay click hit Stripe's own validation ("Your email
 * address is incomplete" / "Your ZIP code is invalid"), and the
 * charge stayed unpaid. Email + ZIP are therefore located by
 * accessible name (attribute chains kept as fallbacks) and every
 * fill is ASSERTED by read-back: a value that doesn't stick
 * throws at the fill, never downstream at Stripe validation.
 *
 * WHAT ROUND 5 PINNED (BH run 47044569566, 2026-12-03; snapshot
 * read first-hand): with email + ZIP + card all valid, ONE more
 * field stood between the driver and submission — the Link
 * "Save my information for faster checkout" section (checkbox
 * checked by default in this layout) renders a textbox
 * "Mobile number" (app frame, US +1 preselected, placeholder
 * "(201) 555-0123") that sat EMPTY and [invalid] with the alert
 * "Your phone number is incomplete.", and Stripe's client-side
 * validation refused submission for the full 60s acceptance
 * window (charge unpaid). The snapshot shows NO dismiss/skip
 * affordance for the field, so the driver fills it — asserted,
 * like email/ZIP — with Stripe's canonical test number in the
 * placeholder's own format. Layouts that never render the Link
 * section simply never match, and fillAsserted moves on.
 *
 * WHAT ROUND 6 PINNED (Land run 47051398430, 2026-12-03;
 * error-context snapshot read first-hand): the PAYMENT LINK
 * layout's method rows are NOT the Checkout accordion. Its Card
 * row's only actionable control is a button named exactly
 * "Pay with card" — the Checkout-pinned chain (button or radio
 * /^card/i) matches NOTHING on that page ("Pay with card" fails
 * the anchored /^card/i, and the "Card" label is a generic, not
 * a button/radio), so no click happened, the Elements fields
 * never mounted, and no card was ever entered. The chain now
 * also accepts button /^pay with card$/i — ANCHORED, because
 * the same snapshot carries sibling buttons "Pay with Cash
 * App" / "Pay with Affirm" / "Pay with Crypto" / "Pay with
 * Klarna" that an unanchored /pay with/i would collide with.
 * The Checkout entries stay first in the chain, so the layout
 * BH B1 passed on (run 47051409552) resolves exactly as before.
 *
 * WHAT ROUND 7 PINNED (Land run 47061739659, 2026-12-03;
 * error-context snapshot + trace DOM/network read first-hand):
 * the round-6 chain never produced an expansion. The failure
 * snapshot shows the Card accordion in its un-expanded cover
 * state with NO card inputs in any frame, and the trace network
 * log shows the Elements session created correctly while NO
 * elements-inner-payment frame was ever requested (only the
 * express-checkout inner frames loaded). The pay test's 57.2s
 * duration ≈ this driver's own 5s + 20s + 30s polls, i.e. the
 * union lookup plausibly never matched at all: the snapshot's
 * "Pay with card" button carries NEITHER the ref NOR the
 * cursor annotation the page's actionable buttons ("Pay",
 * "Expand for more payment methods") carry, so the
 * visibility-gated findVisible can starve on exactly the
 * control it must click. The trace DOM pins the toggle's
 * stable anchor — button data-testid=
 * "card-accordion-item-button", aria-label "Pay with card" —
 * so the Payment Link path now (1) locates that toggle by
 * PRESENCE, not visibility, (2) clicks it and ASSERTS the
 * expanded state (an elements-inner-payment frame in
 * page.frames(), or the card inputs visible) before polling
 * inputs, and (3) retries the click ONCE if the assert fails.
 * The Checkout chain is untouched and still serves layouts
 * with no such toggle; the two layouts remain disjoint (the
 * #1007 audit's note), and both paths converge on the same
 * mount poll + loud throw.
 */

export const STRIPE_TEST_CARD = {
  number: "4242424242424242",
  // A future expiry, computed so the suite never rots on a
  // calendar boundary: December, three years out.
  expiry: `12/${String((new Date().getFullYear() + 3) % 100).padStart(2, "0")}`,
  cvc: "424",
  name: "Stripe Smoke",
  zip: "01752",
  // Stripe's canonical test mobile number, in the exact format
  // the Link phone field's placeholder shows ("(201) 555-0123")
  // so the asserted read-back compares like with like.
  phone: "(201) 555-0123",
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
 * Poll the page and every frame until `build` yields a locator
 * with count > 0 in some scope — PRESENCE only, no visibility
 * gate — or the deadline passes (returns null). Exists for the
 * Payment Link accordion toggle (round 7, see header): the
 * retained snapshot shows that button without the annotations
 * the page's actionable buttons carry, so a visibility-gated
 * lookup can starve on it. Presence is enough HERE because the
 * click that follows is proven by the expansion assert, not by
 * the button's rendering state.
 */
async function findPresent(
  page: Page,
  build: (scope: Scope) => Locator,
  timeoutMs: number,
): Promise<Locator | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const scopes: Scope[] = [page, ...page.frames()];
    for (const scope of scopes) {
      const loc = build(scope);
      if ((await loc.count().catch(() => 0)) > 0) {
        return loc;
      }
    }
    if (Date.now() >= deadline) return null;
    await page.waitForTimeout(250);
  }
}

/**
 * The Payment Link card accordion counts as EXPANDED when the
 * card Elements frame has been requested — an
 * `elements-inner-payment` frame among page.frames() — or the
 * card inputs themselves are already visible. Round 7's trace
 * network log is the pin: the un-expanded page requested the
 * express-checkout inner frames only, so the payment frame's
 * appearance is a hard signal the accordion opened,
 * independent of any button's rendering state.
 */
async function cardAccordionExpanded(page: Page, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (page.frames().some((f) => f.url().includes("elements-inner-payment"))) return true;
    const scopes: Scope[] = [page, ...page.frames()];
    for (const scope of scopes) {
      const loc = chainIn(scope, CARD_NUMBER_SELECTORS);
      if ((await loc.count().catch(() => 0)) > 0 && (await loc.isVisible().catch(() => false))) {
        return true;
      }
    }
    if (Date.now() >= deadline) return false;
    await page.waitForTimeout(250);
  }
}

/**
 * Fill a field and prove the value stuck. Returns false when the
 * field never appears (a layout that doesn't collect it — the
 * fill is then genuinely optional and the caller moves on).
 * Throws when the field IS present but the value doesn't read
 * back: a controlled input's re-render can swallow a first fill,
 * so one retry is allowed, then the failure is loud HERE, at the
 * fill — not after the Pay click, where it would surface only
 * as Stripe's own validation refusal with the charge unpaid.
 */
async function fillAsserted(
  page: Page,
  build: (scope: Scope) => Locator,
  value: string,
  what: string,
  timeoutMs: number,
): Promise<boolean> {
  const loc = await findVisible(page, build, timeoutMs);
  if (!loc) return false;
  let got = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    await loc.fill(value);
    got = await loc.inputValue().catch(() => "");
    if (got === value) return true;
  }
  throw new Error(
    `stripe-hosted-page: ${what} fill did not stick (wrote "${value}", read back "${got}"). ` +
      "Refusing to click Pay into Stripe's own validation refusal — the retained trace shows the field; pin its real locator here.",
  );
}

/**
 * Make the card fields exist and return the card-number input.
 * Payment links and some Checkout layouts pre-select Card (fields
 * already mounted); the observed Checkout layout selects NOTHING,
 * so the "Card" accordion button must be clicked to mount the
 * Elements frame before any card input exists. The Payment Link
 * layout's toggle is pinned by data-testid (round 7, see header):
 * it is located by presence, clicked, and the expansion is
 * ASSERTED from frame state — with one retry — before the mount
 * poll below is allowed to run.
 */
async function mountCardFields(page: Page): Promise<Locator> {
  const already = await findVisible(page, (s) => chainIn(s, CARD_NUMBER_SELECTORS), 5_000);
  if (already) return already;

  const accordionToggle = await findPresent(
    page,
    (s) => s.locator('[data-testid="card-accordion-item-button"]').first(),
    5_000,
  );
  if (accordionToggle) {
    // The click carries an explicit timeout so a non-actionable
    // toggle fails fast into the retry instead of eating the
    // test budget; a failed click is not fatal HERE because the
    // expansion assert — not the click — is the proof, and the
    // mount poll below stays the loud backstop. The accordion
    // is radio-style (AccordionItem--selected in the trace
    // DOM), so a retry click on an item that expanded late
    // cannot collapse it.
    let expanded = false;
    for (let attempt = 0; attempt < 2 && !expanded; attempt++) {
      await accordionToggle.click({ timeout: 10_000 }).catch(() => undefined);
      expanded = await cardAccordionExpanded(page, 15_000);
    }
  } else {
    const cardMethod = await findVisible(
      page,
      (s) =>
        s
          .getByRole("button", { name: /^card/i })
          .or(s.getByRole("radio", { name: /^card/i }))
          // Payment Link layout (round 6, see header): the Card
          // row's button is "Pay with card" — anchored so the
          // sibling "Pay with Cash App/Affirm/…" buttons in the
          // same row set can never match.
          .or(s.getByRole("button", { name: /^pay with card$/i }))
          .first(),
      20_000,
    );
    if (cardMethod) await cardMethod.click();
  }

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
  // ZIP + email: pinned by accessible name from run
  // 47032406313's snapshot (see header) — the attribute chains
  // below are fallbacks only, and both fills are asserted by
  // read-back via fillAsserted. Filled here, AFTER the card
  // fields mounted, per the hand-back.
  await fillAsserted(
    page,
    (s) =>
      s
        .getByRole("textbox", { name: /^zip code$/i })
        .or(s.locator('input[autocomplete="postal-code"], input[name="billingPostalCode"]'))
        .first(),
    STRIPE_TEST_CARD.zip,
    "ZIP code",
    10_000,
  );
  // Checkout asks for an email (contact information); payment
  // links may ask for one for the receipt. It renders in the app
  // frame at load, alongside the payment section.
  await fillAsserted(
    page,
    (s) => s.getByRole("textbox", { name: /^email$/i }).or(s.locator('input[type="email"]')).first(),
    "stripe-smoke@acreos.test",
    "email",
    10_000,
  );
  // Link mobile number: pinned by accessible name from run
  // 47044569566's snapshot (see header). The field renders only
  // when the "Save my information" (Link) section is shown —
  // fillAsserted returns false and the driver moves on when a
  // layout never renders it; when it IS rendered, an empty or
  // invalid value blocks submission at Stripe's own validation,
  // so the fill is asserted like email/ZIP.
  await fillAsserted(
    page,
    (s) => s.getByRole("textbox", { name: /^mobile number$/i }).or(s.locator('input[type="tel"]')).first(),
    STRIPE_TEST_CARD.phone,
    "mobile number",
    10_000,
  );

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
