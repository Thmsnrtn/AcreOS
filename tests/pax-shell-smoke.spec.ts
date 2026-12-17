/**
 * Pax Shell Smoke — post-deploy guard for the Pax page SHELL (Suite C-lite).
 *
 * WHY THIS EXISTS — AND WHAT IT DELIBERATELY IS NOT
 * The E2E smoke-expansion Step-0 record (2026-12-01) recommended AGAINST a
 * live-turn Pax browser smoke as a deploy gate, for three reasons this
 * spec is built around:
 *   1. The proof receipt of a Pax turn (the API response's `toolCalls`
 *      array) is not browser-visible. In the browser the only observable
 *      is Pax's prose, which can state a result the tool never returned —
 *      a strictly weaker assertion than the API receipt the fleet
 *      already collects on the exercise cadence.
 *   2. The Free tier allows 5 Pax messages per org per month. A
 *      post-deploy smoke that sends a turn on every deploy exhausts a
 *      Free smoke org within a week and then fails forever.
 *   3. Tool selection is model-chosen and non-deterministic; the Clerk
 *      smoke's retries: 0 discipline cannot be honestly applied to a
 *      model turn.
 * So this spec NEVER types into the composer and NEVER sends a message:
 * zero model turns, zero quota spend, deterministic. What it guards is
 * the gap the unauthenticated production smoke cannot see — that after a
 * deploy, a signed-in user can still OPEN Pax: the lazy chunk loads, the
 * conversation surface and composer mount, the first-run disclosure
 * wiring works, and neither failure landmark (pax-chat-error,
 * pax-ai-unavailable) is showing. A bundle/chunk regression that breaks
 * the Pax page itself is exactly what this catches. Live-turn Pax proof
 * stays on the in-machine API-exercise cadence, where the receipts are.
 *
 * PATTERN: mirrors tests/clerk-signin-smoke.spec.ts one-for-one — real
 * Clerk sign-in (no persona-cookie bypass), the same fail-visibly
 * preflight (a silently-skipped smoke is the blind spot being closed),
 * the same first-run gate discipline (complete the onboarding wizard /
 * Pax disclosure steps the way a first-run user does; never bypass
 * them), serial config, retries: 0.
 *
 * CREDENTIALS (names only — values never live in the repo)
 *   E2E_USER_EMAIL / E2E_USER_PASSWORD — the same dedicated staging
 *   Clerk test account the sign-in smoke uses, supplied as CI secrets
 *   by .github/workflows/pax-shell-smoke.yml. No new secrets.
 *
 * Run (against staging, post-deploy):
 *   PAX_SHELL_SMOKE_URL=https://<staging-app>.fly.dev \
 *   E2E_USER_EMAIL=... E2E_USER_PASSWORD=... \
 *   npx playwright test --config tests/pax-shell-smoke.config.ts
 */

import { test, expect, type Page } from "@playwright/test";
import {
  FACTOR_TWO_STALL_MARKER,
  factorTwoStallMarker,
  withFactorTwoStallRetries,
} from "./helpers/factorTwoStallRetry";

const BASE = process.env.PAX_SHELL_SMOKE_URL || "https://acreos-staging.fly.dev";
const EMAIL = process.env.E2E_USER_EMAIL ?? "";
const PASSWORD = process.env.E2E_USER_PASSWORD ?? "";

// Pax shell landmarks (client/src/pages/pax.tsx). pax-conversation and
// chat-input are the mounted shell; pax-chat-error and pax-ai-unavailable
// are the failure surfaces whose ABSENCE is half the assertion.
const PAX_CONVERSATION = '[data-testid="pax-conversation"]';
const PAX_TITLE = '[data-testid="text-ai-hub-title"]';
const CHAT_INPUT = '[data-testid="input-message"]';
const PAX_CHAT_ERROR = '[data-testid="pax-chat-error"]';
const PAX_AI_UNAVAILABLE = '[data-testid="pax-ai-unavailable"]';

// Clerk development instances accept this fixed verification code for
// test addresses. It is Clerk's documented public test fixture, not a
// credential — see tests/clerk-signin-smoke.spec.ts.
const CLERK_TEST_CODE = "424242";

async function seedCookieConsent(page: Page): Promise<void> {
  // Same pre-seed as the Clerk smoke: the consent dialog must never
  // block the app from receiving clicks.
  await page.context().addInitScript(() => {
    try {
      localStorage.setItem("acreos_cookie_consent", "accepted");
    } catch {
      /* ignore — private-mode storage can throw */
    }
  });
}

// Two designed retries for the factor-two stall, and only for it:
// when an attempt fails with the page still parked on
// /auth#/factor-two, sign in again from a clean page load (at most
// twice — the stall has drawn two consecutive attempts in one run
// before). Any other failure, and any failure of the final attempt,
// fails the test exactly as before. Each retry waits
// CLERK_FACTOR_TWO_RETRY_BACKOFF_MS first, so it falls outside the
// rate-limit window the stalled attempt hit, and prints a countable
// marker (and a workflow warning in CI) — see
// tests/helpers/factorTwoStallRetry.ts.
async function signInThroughClerk(page: Page): Promise<void> {
  await withFactorTwoStallRetries(() => attemptSignInThroughClerk(page), {
    currentUrl: () => page.url(),
    onRetry: ({ url, retryNumber }) => {
      const line = factorTwoStallMarker("pax-shell-smoke", url, retryNumber);
      console.log(line);
      if (process.env.GITHUB_ACTIONS) {
        console.log(`::warning title=${FACTOR_TWO_STALL_MARKER}::${line}`);
      }
      test.info().annotations.push({ type: FACTOR_TWO_STALL_MARKER, description: line });
    },
    // /auth -> /auth is a hash-only navigation that would leave the
    // stalled widget mounted; leave the page first so the next attempt
    // gets a real load. Cookies are kept, as they would be for a person
    // who simply tries again.
    resetForRetry: async () => {
      await page.goto("about:blank");
    },
  });
}

async function attemptSignInThroughClerk(page: Page): Promise<void> {
  await seedCookieConsent(page);
  await page.goto(`${BASE}/auth`, { waitUntil: "domcontentloaded" });

  // Clerk's <SignIn routing="hash"> widget; selectors mirror
  // tests/clerk-signin-smoke.spec.ts (which mirrors tests/e2e/auth.setup.ts).
  const emailInput = page
    .locator("input[name='identifier'], input[type='email'], input[name='emailAddress']")
    .first();
  await emailInput.waitFor({ state: "visible", timeout: 30_000 });
  await emailInput.fill(EMAIL);

  const continueBtn = page
    .locator("button:has-text('Continue'):visible, button[type='submit']:visible")
    .first();
  await continueBtn.click();

  const passwordInput = page
    .locator("input[type='password'], input[name='password']")
    .first();
  await passwordInput.waitFor({ state: "visible", timeout: 30_000 });
  await passwordInput.fill(PASSWORD);

  const signInBtn = page
    .locator("button:has-text('Continue'):visible, button:has-text('Sign in'):visible, button[type='submit']:visible")
    .first();
  await signInBtn.click();

  // Factor-two (new-device email verification) is part of the real
  // flow; complete it with Clerk's fixed test code when it appears —
  // the step is finished, never skipped or bypassed.
  const codeInput = page
    .getByRole("textbox", { name: /verification code/i })
    .or(page.locator("input[name='code'], input[autocomplete='one-time-code']"))
    .first();
  const factorTwoShown = await codeInput
    .waitFor({ state: "visible", timeout: 10_000 })
    .then(() => true)
    .catch(() => false);
  if (factorTwoShown) {
    await codeInput.pressSequentially(CLERK_TEST_CODE);
    const leftAuth = await page
      .waitForURL((url) => !url.pathname.includes("/auth"), { timeout: 5_000 })
      .then(() => true)
      .catch(() => false);
    if (!leftAuth) {
      const verifyBtn = page
        .locator("button:has-text('Continue'):visible, button[type='submit']:visible")
        .first();
      await verifyBtn.click();
    }
  }

  await expect(page).not.toHaveURL(/\/auth/, { timeout: 30_000 });
  await expect(
    page.locator(".cl-formFieldErrorText, .cl-alertText--error"),
    "Clerk must not show an error after sign-in",
  ).toHaveCount(0);
}

// The Clerk spec's settle-then-goto pattern, carried to /pax
// (2026-12-07): signInThroughClerk returns as soon as the URL
// leaves /auth, but the app's own post-sign-in redirect (SignIn's
// fallbackRedirectUrl is /today) can still be in flight at that
// point. A goto issued in that window is aborted by the in-flight
// redirect (net::ERR_ABORTED at the goto, ~7 s after sign-in —
// run 47843183248, whose error-context snapshot shows the browser
// already on the fully rendered authenticated /today, main "Today"
// and all, when the /pax goto aborted; see hidden record
// diag-smokes-558c2434). #1164 gave the Clerk spec this pattern
// for its /today navigations (gotoTodayAfterSignIn); the same
// pattern for the /pax navigation below: first give the in-flight
// redirect a bounded chance to settle on /today, then goto; if
// the goto is still aborted, tolerate that ONLY when the page
// provably landed on the authenticated shell the redirect
// delivers — /today is an authenticated-only route, so holding
// that URL is the proof — and then goto /pax again, now that the
// redirect has committed. Any other abort rethrows and stays
// loud, and the caller's assertions are unchanged. The second
// goto is the one difference from the Clerk helper: there the
// goto target IS the redirect's destination; here it is not, so
// tolerating the abort alone would leave the test on /today.
//
// The 2026-12-11 recurrence (run 48868259478 on fc9d1135; hidden
// record diag-pax-shell-smoke-2026-12-11) showed the race's
// second shape, which the ERR_ABORTED tolerance cannot see: the
// goto was NOT aborted — the /pax document committed (200 in
// 543 ms) — and ~0.5 s later the still-pending redirect fired as
// a client-side navigation and pulled the browser
// /pax → /ai → /today, so the shell never mounted on the page
// the test was watching and the failure surfaced 30 s later
// against the Today page. The helper now also (a) waits for the
// redirect to SETTLE before the goto — /today reached, then the
// URL unchanged and the network quiet across a stability
// sample — and (b) verifies ARRIVAL after the goto: the browser
// must sit on the Pax route and HOLD it across a short window.
// If a late redirect pulls it back to /today inside that window,
// the goto is re-issued exactly once, announced with the
// PAX-NAV-RACE-RETRY marker so the retry stays countable in the
// log instead of disappearing into a green run (the factor-two
// marker discipline above). A second pull-away fails the
// navigation loudly, here — not 30 s later against the wrong
// page. The caller's assertions are unchanged.
const PAX_NAV_RACE_MARKER = "PAX-NAV-RACE-RETRY";

// /pax canonicalises to /ai in the app router; both are the Pax
// route. Anything else (in practice /today, the redirect's
// destination) means the browser is not on Pax.
function isPaxRouteUrl(rawUrl: string): boolean {
  let pathname: string;
  try {
    pathname = new URL(rawUrl).pathname;
  } catch {
    return false;
  }
  return (
    pathname === "/pax" ||
    pathname === "/ai" ||
    pathname.startsWith("/pax/") ||
    pathname.startsWith("/ai/")
  );
}

// True only if the browser stays on the Pax route for the whole
// window. When the late redirect lands at all, the 2026-12-11
// trace puts it ~0.5 s after the /pax document commits, so a 3 s
// hold separates "arrived" from "about to be pulled away".
async function paxRouteHeld(page: Page, windowMs: number): Promise<boolean> {
  const deadline = Date.now() + windowMs;
  for (;;) {
    if (!isPaxRouteUrl(page.url())) {
      return false;
    }
    if (Date.now() >= deadline) {
      return true;
    }
    await page.waitForTimeout(250);
  }
}

async function gotoPaxOnce(page: Page): Promise<void> {
  await page
    .goto(`${BASE}/pax`, { waitUntil: "domcontentloaded" })
    .catch(async (err: unknown) => {
      if (!/net::ERR_ABORTED/.test(String(err))) {
        throw err;
      }
      await expect(page).toHaveURL(/\/today/, { timeout: 30_000 });
      await page.goto(`${BASE}/pax`, { waitUntil: "domcontentloaded" });
    });
}

async function gotoPaxAfterSignIn(page: Page): Promise<void> {
  await page
    .waitForURL(/\/today/, { timeout: 10_000 })
    .then(() => undefined)
    .catch(() => undefined);
  // Settle: reaching /today once is not the redirect having
  // finished — the 2026-12-11 trace reached /today, loaded /pax,
  // and was still pulled back. Require the URL to be unchanged
  // and the network quiet across a sample before the goto.
  // Bounded and tolerated throughout: the arrival verification
  // below is the guard that must hold either way.
  let lastUrl = page.url();
  for (let sample = 0; sample < 3; sample++) {
    await page
      .waitForLoadState("networkidle", { timeout: 1_500 })
      .then(() => undefined)
      .catch(() => undefined);
    const url = page.url();
    if (url === lastUrl && /\/today/.test(url)) {
      break;
    }
    lastUrl = url;
  }
  await gotoPaxOnce(page);
  if (await paxRouteHeld(page, 3_000)) {
    return;
  }
  const line = `[${PAX_NAV_RACE_MARKER}] pax-shell-smoke: browser pulled off the Pax route after the first goto (now at ${page.url()}) — re-issuing goto /pax once; a second pull-away fails the test`;
  console.log(line);
  if (process.env.GITHUB_ACTIONS) {
    console.log(`::warning title=${PAX_NAV_RACE_MARKER}::${line}`);
  }
  test.info().annotations.push({ type: PAX_NAV_RACE_MARKER, description: line });
  await gotoPaxOnce(page);
  if (!(await paxRouteHeld(page, 3_000))) {
    await expect(page).toHaveURL((url) => isPaxRouteUrl(url.toString()), {
      timeout: 30_000,
    });
  }
}

async function acknowledgePaxDisclosureIfShown(page: Page): Promise<void> {
  // The first-run "How Pax works" disclosure is a modal over the app;
  // on /pax it is the page's own first-run gate. Acknowledge it the way
  // a first-run user does — the "Got it" button — when it appears.
  const dialog = page.getByRole("dialog", { name: /how pax works/i });
  const disclosureShown = await dialog
    .waitFor({ state: "visible", timeout: 10_000 })
    .then(() => true)
    .catch(() => false);
  if (disclosureShown) {
    const gotItBtn = dialog
      .getByRole("button", { name: /acknowledge the pax disclosure and continue/i })
      .or(dialog.locator("button:has-text('Got it'):visible"))
      .first();
    await gotItBtn.click();
  }
}

async function skipOnboardingWizardIfShown(page: Page): Promise<void> {
  // Same bounded "Skip for now" stepping as the Clerk smoke: a
  // workspace that has never completed onboarding gets the wizard in
  // place of app content until it is skipped or completed.
  const skipBtn = page
    .getByRole("button", { name: /skip for now/i })
    .first();
  for (let step = 0; step < 4; step++) {
    const wizardShown = await skipBtn
      .waitFor({ state: "visible", timeout: step === 0 ? 10_000 : 3_000 })
      .then(() => true)
      .catch(() => false);
    if (!wizardShown) {
      return;
    }
    await skipBtn.click();
    await skipBtn
      .waitFor({ state: "hidden", timeout: 2_000 })
      .then(() => undefined)
      .catch(() => undefined);
  }
}

test.describe("Pax shell smoke (post-deploy, real Clerk, no model turn)", () => {
  test("preflight: smoke credentials are configured", () => {
    expect(
      EMAIL,
      "E2E_USER_EMAIL secret is not set — provision the staging Clerk test-account secrets (names: E2E_USER_EMAIL, E2E_USER_PASSWORD) before this guard can run green",
    ).not.toBe("");
    expect(
      PASSWORD,
      "E2E_USER_PASSWORD secret is not set — provision the staging Clerk test-account secrets (names: E2E_USER_EMAIL, E2E_USER_PASSWORD) before this guard can run green",
    ).not.toBe("");
  });

  test("unauthenticated /pax lands on sign-in and renders no Pax shell", async ({ page }) => {
    await seedCookieConsent(page);
    await page.goto(`${BASE}/pax`, { waitUntil: "domcontentloaded" });
    await expect(page).toHaveURL(/\/auth/, { timeout: 30_000 });
    await expect(page.locator(PAX_CONVERSATION)).toHaveCount(0);
  });

  test("signed-in Pax shell mounts with no error landmarks — and no message is sent", async ({ page }) => {
    await signInThroughClerk(page);
    await gotoPaxAfterSignIn(page);
    await expect(page).not.toHaveURL(/\/auth/);
    await skipOnboardingWizardIfShown(page);
    await acknowledgePaxDisclosureIfShown(page);

    // The conversation surface is a lazy-loaded chunk behind a
    // "Waking Pax…" fallback — a bundle/chunk regression shows up here
    // as a timeout, which is the failure this guard exists to catch.
    await expect(page.locator(PAX_CONVERSATION)).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(PAX_TITLE)).toBeVisible({ timeout: 30_000 });
    await expect(page.locator(CHAT_INPUT)).toBeVisible({ timeout: 30_000 });

    // The failure surfaces must be absent — not hidden behind the
    // shell, absent.
    await expect(page.locator(PAX_CHAT_ERROR)).toHaveCount(0);
    await expect(page.locator(PAX_AI_UNAVAILABLE)).toHaveCount(0);

    // The C-lite discipline, asserted: the composer was never typed
    // into, so no model turn was started and no quota was spent by
    // this run.
    await expect(page.locator(CHAT_INPUT)).toHaveValue("");
  });
});
