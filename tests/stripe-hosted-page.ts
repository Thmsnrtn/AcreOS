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
 * WHAT ROUND 7 PINNED (Land run 47061739659, 2026-12-03 — the
 * round-6 fix's own proof run; trace call log + DOM snapshot +
 * Stripe's stylesheet, all read first-hand, plus a local
 * Playwright reproduction on the serialized snapshot): the
 * round-6 chain entry did NOT fail to match — it matched and
 * was then rejected by findVisible's visibility gate on every
 * poll. The trace's recorded calls for the union selector show
 * exactly one scope reporting count=1 with isVisible=false on
 * all 82 polls of the 20s budget (every other scope count=0),
 * and no click was ever issued. That single match is the
 * "Pay with card" button ITSELF, not a hidden /^card/i shadow:
 * the retained main-frame snapshot contains NO button or radio
 * whose accessible name starts with "Card" (the only card
 * aria-label in the whole document is the button's own), so
 * .first() resolves to the button — and the button is
 * invisible BY CONSTRUCTION. Stripe's own CSS
 * (.AccordionButton{background:none;border:0;margin:0;
 * padding:0}) collapses it around its sole child, an EMPTY
 * flex div, to a 0x0 box; its clickable area is the
 * .AccordionButton-expandedClickArea:after pseudo-element,
 * which does not count toward the element's bounding box, so
 * Playwright's isVisible() is false forever (the failure
 * screenshot likewise shows no button — the row's radio circle
 * and "Card" label are the visible surface). The card-method
 * step for this layout is therefore pinned to the button by
 * its data-testid, located by PRESENCE (count), not
 * visibility, and clicked by DISPATCHED event when it
 * reports invisible: the reproduction measured the button's
 * bounding box at exactly 0x0, a normal click times out on
 * the visibility check, and even a force click refuses
 * ("Element is outside of the viewport" — a 0x0 box has no
 * clickable point), while dispatchEvent("click") lands on
 * the button and bubbles to Stripe's handlers exactly as a
 * real user's click on the row (which lands on the :after
 * overlay and is credited to the button) does.
 * The union chain is still tried first (short budget), so a
 * layout whose card control IS visible — the Checkout layout
 * BH B1 passed on — resolves exactly as before; the pinned
 * step fires only when the visible chain finds nothing.
 *
 * WHAT ROUND 8 PINNED (Land run 47074602979, 2026-12-03 — the
 * round-7 fix's own proof run; job log + error-context
 * snapshot read first-hand): the payment itself SUCCEEDED —
 * the accordion expanded, the card was charged, and the
 * fixture's VERIFY-POST passed with the exact principal/
 * interest split — yet the run still concluded red, because
 * expectStripePaymentAccepted below never recognised the
 * page it was looking at. Payment Links do not redirect after
 * payment, so the redirect branch never fires; and Stripe's
 * Payment Link confirmation heading is "Thanks for your
 * payment", which the Checkout-era text set did not match
 * (the phrase contains neither "thank you" nor "payment
 * successful" / "payment received"), so the poll stared at
 * the confirmation for the full 60s window and reported
 * "still-on-stripe". The failure snapshot shows that heading
 * in the post-payment container — over "A payment to
 * <merchant> will appear on your statement." and the
 * contact / payment-method summary — with NO payment form
 * anywhere on the page: it is Stripe's confirmation surface
 * only and cannot appear pre-payment (the unpaid page
 * carries the method accordion and card form instead). The
 * alternation therefore includes the Payment Link wording.
 * The predicate still proves only that the charge completed
 * on the hosted page; the LEDGER posting remains the
 * fixture's verify step.
 *
 * WHAT ROUND 9 PINNED (BH run 47677290415, 2026-12-06;
 * error-context snapshot read first-hand): B1 passed end to
 * end in the same run, then B2's acceptance predicate burned
 * its full 60s at "still-on-stripe" with the charge at 0c —
 * and the log carries ZERO 429s, so this is not the BH 429
 * family. The snapshot shows why: every card field correctly
 * filled AND, over the contact section, Stripe Link's "Use
 * your saved information" AUTHENTICATION dialog — Link
 * recognised the smoke email and demanded a 6-digit code
 * ("You are currently testing and no code will be sent.
 * Enter 000000 to continue.") with the code box EMPTY. The
 * driver had no handling for it: it neither entered the
 * code nor dismissed the dialog (a Close button is pinned
 * in the same snapshot), so the Pay click landed but Stripe
 * held the submission behind the unresolved challenge and
 * no money moved. A new Link variant of the round-5 genus:
 * round 5's blocker was a FIELD Stripe's validation
 * required; this one is a DIALOG the submission waits on.
 * The driver now resolves the dialog at every point it can
 * appear — after the email fill that triggers it, again
 * before the Pay click, and once more after it, in case the
 * submit attempt itself raises the challenge. Completion
 * with the test-mode code 000000 is preferred (entering the
 * sixth digit submits; the dialog carries no verify
 * button); dismissal via its Close button is the fallback;
 * a dialog that survives both fails loud HERE, not at the
 * acceptance predicate. expectStripePaymentAccepted and
 * every verify leg are unchanged: the payment still has to
 * actually submit and post.
 *
 * WHAT ROUND 10 PINNED (Land run 47746125992, 2026-12-07 —
 * the round-9 cure's own coverage gap; job log + error-
 * context snapshot + trace, all read first-hand;
 * diag-land-smoke-d9598ce54-2026-12.md): the SAME Link
 * challenge renders DIFFERENTLY on the Payment Link surface.
 * There it is a VerificationModal overlay whose code entry
 * is SIX segmented textboxes named "Security code character
 * 1" … "Security code character 6" (character 1 focused on
 * open), with a plain button "close" — there is NO "Enter
 * 6-digit authentication code" box anywhere, so round 9's
 * only probe saw nothing at either pre-click resolve call,
 * the dismissal fallback (gated behind that probe) never
 * engaged, and the modal overlay intercepted every Pay click
 * until the unbounded click burned the full 180s test
 * timeout (290+ retries, each "subtree intercepts pointer
 * events"). The trace proves presence, not late arrival:
 * the dialog is on screen ≈18s before the click attempt,
 * squarely inside the resolve windows. The detector now
 * recognises the challenge by EITHER rendering (single box
 * or segmented first box), resolves the segmented form by
 * sequential typing into character box 1 (segmented inputs
 * auto-advance; a fill() would strand the whole string in
 * box 1), judges disappearance on BOTH renderings' code
 * controls, and reaches the dismissal fallback for any
 * recognised form. The Pay click is additionally pre-checked
 * for a pointer-intercepting occluder and bounded, so an
 * unrecognised future variant throws the driver's loud
 * error in seconds instead of consuming the test timeout
 * under the click's own misleading label. BH's Checkout
 * rendering is untouched in effect: code-fill first,
 * dismissal second, exactly as round 9 pinned.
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

/**
 * Stripe's test-mode Link authentication code. When Link
 * recognises the contact email on a hosted page it opens a
 * "Use your saved information" dialog demanding a 6-digit
 * code; in test mode no code is sent and the dialog itself
 * instructs "Enter 000000 to continue" (round 9, see header).
 */
const STRIPE_LINK_TEST_AUTH_CODE = "000000";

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
 * Poll the page and every frame until `build` yields a PRESENT
 * locator in some scope (count > 0), regardless of visibility,
 * or the deadline passes (returns null). Exists for controls
 * that are present and clickable but never "visible" under
 * Playwright's bounding-box definition — the Payment Link
 * accordion button (round 7, see header) is 0x0 by Stripe's
 * own CSS, so findVisible can never select it.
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

/** The Link authentication dialog's code box, pinned by
 * accessible name from run 47677290415's snapshot (round 9). */
function linkAuthCodeBox(scope: Scope): Locator {
  return scope.getByRole("textbox", { name: /^enter 6-digit authentication code$/i }).first();
}

/** The Payment Link rendering's first segmented code box,
 * pinned by accessible name from run 47746125992's snapshot
 * (round 10, see header): the challenge there is a modal
 * overlay carrying six textboxes "Security code character 1"
 * … "Security code character 6" and NO single code box, so
 * the round-9 probe alone can never see it. Character 1 is
 * the entry point — it is focused on open and segmented
 * inputs auto-advance as digits land. */
function linkAuthSegmentedCodeBox(scope: Scope): Locator {
  return scope.getByRole("textbox", { name: /^security code character 1$/i }).first();
}

/** The challenge is outstanding while EITHER rendering's
 * code control is visible in any scope. Disappearance is
 * judged on the code controls alone — they are what the
 * submission waits on; a residual dialog shell without
 * them demands nothing. */
async function linkAuthDialogVisible(page: Page): Promise<boolean> {
  const scopes: Scope[] = [page, ...page.frames()];
  for (const scope of scopes) {
    if (await linkAuthCodeBox(scope).isVisible().catch(() => false)) return true;
    if (await linkAuthSegmentedCodeBox(scope).isVisible().catch(() => false)) return true;
  }
  return false;
}

async function waitForLinkAuthDialogGone(page: Page, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (!(await linkAuthDialogVisible(page))) return true;
    if (Date.now() >= deadline) return false;
    await page.waitForTimeout(250);
  }
}

/**
 * Resolve Stripe Link's "Use your saved information"
 * authentication dialog when it appears (rounds 9–10, see
 * header). The dialog is triggered by the contact email:
 * Link recognises the smoke account's email and demands a
 * 6-digit code before the payment can be submitted — with
 * the dialog unresolved, the Pay click lands but Stripe
 * holds the submission, and the acceptance window expires
 * with the charge unpaid. Returns false when no dialog
 * appears within the appearance budget (the common path —
 * most runs and layouts never challenge).
 *
 * The challenge has TWO pinned renderings: Checkout's
 * single "Enter 6-digit authentication code" box (round 9)
 * and the Payment Link VerificationModal's six segmented
 * "Security code character N" boxes (round 10). Detection
 * polls for either; a rendering the detector cannot see is
 * a dialog it can neither complete nor dismiss, so both
 * probes feed every step below.
 *
 * Preferred resolution: complete the authentication with
 * Stripe's test-mode code — both renderings instruct
 * "Enter 000000 to continue". The single box takes a fill
 * (entering the sixth digit submits; the dialog carries no
 * verify button); the segmented boxes take sequential
 * typing into character box 1 (they auto-advance; a fill
 * would strand the whole string in the first box).
 * Fallback: dismiss via the dialog's own close control and
 * pay with the card fields the driver already filled —
 * reachable for ANY recognised form, never gated behind
 * one rendering's probe.
 * Throws when a dialog IS present but neither resolution
 * clears it — loud here, like fillAsserted, rather than
 * downstream at the acceptance predicate.
 */
async function resolveLinkAuthDialog(page: Page, appearanceMs: number): Promise<boolean> {
  // Poll for either rendering's code control in one pass —
  // findVisible re-reads the scopes on every poll, and .or()
  // keeps both pinned names in a single locator chain.
  const anyCodeControl = await findVisible(
    page,
    (s) => linkAuthCodeBox(s).or(linkAuthSegmentedCodeBox(s)),
    appearanceMs,
  );
  if (!anyCodeControl) return false;

  // Preferred: complete the authentication. Which control
  // matched decides the entry mechanism; re-locate each
  // form in the scopes that exist now rather than trusting
  // the polled locator's frame to still be the live one.
  const singleBox = await findVisible(page, (s) => linkAuthCodeBox(s), 1_000);
  if (singleBox) {
    // The input may clear itself on submit, so a read-back
    // that comes back empty is not fatal — the disappearance
    // wait below is the verdict. A fill that never landed at
    // all (still empty, dialog still up) gets one sequential-
    // typing attempt before that wait.
    await singleBox.fill(STRIPE_LINK_TEST_AUTH_CODE).catch(() => undefined);
    if ((await singleBox.inputValue().catch(() => "")) === "") {
      await singleBox.pressSequentially(STRIPE_LINK_TEST_AUTH_CODE).catch(() => undefined);
    }
  } else {
    const firstSegment = await findVisible(page, (s) => linkAuthSegmentedCodeBox(s), 1_000);
    if (firstSegment) {
      await firstSegment.pressSequentially(STRIPE_LINK_TEST_AUTH_CODE).catch(() => undefined);
    }
  }
  if (await waitForLinkAuthDialogGone(page, 15_000)) return true;

  // Fallback: dismiss the dialog and pay with the filled
  // card fields. The Checkout dialog's Close button's
  // accessible name carries typographic quotes (Close “Use
  // your saved information”) in its pinned snapshot, and
  // the Payment Link modal's is a plain "close" — the exact
  // Checkout name is tried first and the leading word stays
  // as the fallback, which covers both.
  const closeButton = await findVisible(
    page,
    (s) =>
      s
        .getByRole("button", { name: /^close “use your saved information”$/i })
        .or(s.getByRole("button", { name: /^close/i }))
        .first(),
    5_000,
  );
  if (closeButton) {
    await closeButton.click();
    if (await waitForLinkAuthDialogGone(page, 10_000)) return true;
  }
  throw new Error(
    "stripe-hosted-page: the Stripe Link authentication dialog appeared but neither the " +
      "test-code completion nor dismissal cleared it. Refusing to click Pay into a held " +
      "submission — the retained trace shows the dialog; pin its real controls here.",
  );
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

  const cardMethodChain = (s: Scope) =>
    s
      .getByRole("button", { name: /^card/i })
      .or(s.getByRole("radio", { name: /^card/i }))
      // Payment Link layout (round 6, see header): the Card
      // row's button is "Pay with card" — anchored so the
      // sibling "Pay with Cash App/Affirm/…" buttons in the
      // same row set can never match.
      .or(s.getByRole("button", { name: /^pay with card$/i }))
      .first();

  // Visible layouts first (Checkout, BH B1's path): the union
  // chain resolves exactly as before when its control is
  // visible. Short budget — a layout whose control will ever
  // be visible renders it at load; the long invisible case is
  // the pinned step below, not a longer wait here.
  let methodClicked = false;
  const cardMethod = await findVisible(page, cardMethodChain, 3_000);
  if (cardMethod) {
    await cardMethod.click();
    methodClicked = true;
  }

  if (!methodClicked) {
    // Payment Link layout (round 7, see header): pin the step
    // to the accordion button itself by data-testid, located
    // by presence — the button is 0x0 and never visible, so
    // no visibility-gated locator can select it, and it has
    // no clickable point for a real mouse click (force click
    // refuses a 0x0 box). Click it normally if it ever
    // reports visible; otherwise dispatch the click event on
    // the element itself, which is what a user click on the
    // row's :after overlay amounts to for Stripe's handlers.
    const payWithCard = await findPresent(
      page,
      (s) => s.locator('[data-testid="card-accordion-item-button"]').first(),
      5_000,
    );
    if (payWithCard) {
      if (await payWithCard.isVisible().catch(() => false)) {
        await payWithCard.click();
      } else {
        await payWithCard.dispatchEvent("click");
      }
      methodClicked = true;
    }
  }

  if (!methodClicked) {
    // Neither path resolved in its budget — one long union
    // poll as the final fallback (slow-rendering variants),
    // preserving the pre-round-7 total search behaviour.
    const lateCardMethod = await findVisible(page, cardMethodChain, 20_000);
    if (lateCardMethod) await lateCardMethod.click();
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
  // Link authentication dialog (round 9, see header): the
  // email fill is what triggers it — Link recognises the
  // smoke account's email and demands its 6-digit code in a
  // dialog over the contact section. Resolve it here, where
  // it appears, before any later step can be held by it.
  await resolveLinkAuthDialog(page, 6_000);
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

  // Second chance (round 9): a dialog that rendered late —
  // during the fills above — is resolved before the Pay
  // click, never during the acceptance window.
  await resolveLinkAuthDialog(page, 2_000);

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

  // Occlusion guard (round 10, see header): an overlay the
  // dialog handling did not recognise or clear — the next
  // Link variant — intercepts the Pay click, and an
  // unbounded click retries against it until the TEST
  // timeout, surfacing only as the click's own misleading
  // label (run 47746125992 burned 180s exactly this way).
  // Name whatever sits on top of the button's centre before
  // clicking, and again if the bounded click still fails:
  // the failure is then the driver's, in seconds, with the
  // occluder identified. An unmeasurable button (no box,
  // detached) reports no occluder and the click proceeds.
  const describeOccluder = async (): Promise<string | null> =>
    payButton
      .evaluate((el: Element) => {
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return null;
        const top = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        if (!top || el === top || el.contains(top)) return null;
        const cls = top.getAttribute("class") ?? "";
        return `<${top.tagName.toLowerCase()} class="${cls}">`;
      })
      .catch(() => null);
  const occludedError = (occluder: string): Error =>
    new Error(
      `stripe-hosted-page: the Pay button is covered by ${occluder}, which intercepts pointer events — ` +
        "an overlay the Link dialog handling did not recognise or clear. Refusing to burn the test " +
        "timeout on intercepted clicks — the retained trace shows the overlay; pin its real controls here.",
    );
  const occluder = await describeOccluder();
  if (occluder) throw occludedError(occluder);
  try {
    // Bounded for the same reason: an overlay that mounts
    // between the check and the click must fail in seconds,
    // never at the 180s test timeout.
    await payButton.click({ timeout: 15_000 });
  } catch (err) {
    const lateOccluder = await describeOccluder();
    if (lateOccluder) throw occludedError(lateOccluder);
    throw err;
  }

  // Final chance (round 9): if the challenge is only raised
  // by the submit attempt itself, resolve it now so the
  // submission Stripe is holding can proceed inside the
  // acceptance window. No dialog → the appearance budget
  // simply elapses and the driver returns.
  await resolveLinkAuthDialog(page, 6_000);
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
          const confirmation = scope.getByText(/payment successful|thank you|thanks for your payment|payment received/i).first();
          if (await confirmation.isVisible().catch(() => false)) return "confirmation-shown";
        }
        return "still-on-stripe";
      },
      { timeout: 60_000, intervals: [1_000, 2_000, 5_000] },
    )
    .not.toBe("still-on-stripe");
}
