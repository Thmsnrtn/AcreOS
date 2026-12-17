/**
 * Clerk Sign-In Smoke — A12-15 post-deploy guard (EL-P1 batch 4).
 *
 * WHY THIS EXISTS
 * The existing tests/production-smoke.spec.ts navigates routes against the
 * deployed app UNAUTHENTICATED, so a deploy that breaks sign-in — the exact
 * failure class of the Oct 18 build, where prod sign-in was broken — still
 * passes that spec as REDIRECT/OK. This spec is the missing guard: it signs
 * in through the REAL Clerk UI with a dedicated test account and asserts an
 * authenticated-only landmark is reached, not merely a redirect or a 200.
 *
 * CREDENTIALS (names only — values never live in the repo)
 *   E2E_USER_EMAIL / E2E_USER_PASSWORD — the repo's existing convention
 *   (tests/e2e/auth.setup.ts), supplied to CI as GitHub Actions secrets by
 *   the .github/workflows/clerk-signin-smoke.yml workflow.
 * Until those secrets are provisioned, the preflight test below FAILS
 * VISIBLY and names the missing secrets. That is deliberate: a smoke guard
 * that silently skips is the blind spot this file exists to close.
 *
 * The fleet's persona-cookie bypass (E2E_TEST_AUTH_TOKEN) is NOT used here:
 * bypassing Clerk is precisely what A12-15 says is insufficient.
 *
 * FACTOR-TWO: Clerk's new-device email verification is part of the real
 * flow (a CI runner is always a new device), so after the password the
 * widget may ask for an emailed code. The spec completes that step with
 * Clerk's fixed test code for +clerk_test addresses (CLERK_TEST_CODE
 * below) — it finishes the step, it does not skip or bypass it.
 *
 * PAX DISCLOSURE: a signed-in user who has never acknowledged the
 * first-run "How Pax works" AI-disclosure dialog gets it as a modal
 * over /today, and the Today landmark does not render behind it. The
 * smoke account starts unacknowledged, so the spec acknowledges the
 * disclosure the way a first-run user does — the "Got it" button —
 * when it appears (see acknowledgePaxDisclosureIfShown). Once
 * acknowledged it does not reappear. Completing the step, not
 * bypassing it — same discipline as FACTOR-TWO above.
 *
 * ONBOARDING WIZARD: a workspace that has never completed or skipped
 * its first-run onboarding gets the setup wizard ("Your workspace,
 * your way.", Step 1 of 3) in place of /today — the Today landmark
 * does not render behind it at all. The smoke workspace starts
 * un-onboarded, so the spec takes the wizard's own "Skip for now"
 * exit when it appears (see skipOnboardingWizardIfShown). Once
 * skipped it does not reappear. Completing the step, not bypassing
 * it — same discipline as FACTOR-TWO and PAX DISCLOSURE above.
 *
 * Run (against staging, post-deploy):
 *   CLERK_SMOKE_URL=https://<staging-app>.fly.dev \
 *   E2E_USER_EMAIL=... E2E_USER_PASSWORD=... \
 *   npx playwright test --config tests/clerk-signin-smoke.config.ts
 */

import { test, expect, type Page } from "@playwright/test";
import {
  FACTOR_TWO_STALL_MARKER,
  factorTwoStallMarker,
  withFactorTwoStallRetries,
} from "./helpers/factorTwoStallRetry";

const BASE = process.env.CLERK_SMOKE_URL || "https://acreos-staging.fly.dev";
const EMAIL = process.env.E2E_USER_EMAIL ?? "";
const PASSWORD = process.env.E2E_USER_PASSWORD ?? "";

// Authenticated-only landmark: the /today page heading. /today is a
// protected route — unauthenticated visitors are redirected to /auth and
// never see this element — so its visibility distinguishes "signed in"
// from "redirected", which a bare HTTP 200/302 cannot.
const TODAY_TITLE = '[data-testid="text-today-title"]';

// Clerk development instances accept this fixed verification code for
// test addresses (the smoke account is acreos-e2e-smoke+clerk_test@…).
// It is Clerk's documented public test fixture, not a credential — no
// mailbox is read and no real code is ever sent anywhere useful.
const CLERK_TEST_CODE = "424242";

async function seedCookieConsent(page: Page): Promise<void> {
  // Same pre-seed as tests/e2e/auth-clerk-ticket.setup.ts: the consent
  // dialog must never block Clerk's frontend from receiving clicks.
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
      const line = factorTwoStallMarker("clerk-signin-smoke", url, retryNumber);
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

  // Clerk's <SignIn routing="hash"> widget (client/src/pages/auth-page.tsx).
  // Selectors mirror the legacy UI flow in tests/e2e/auth.setup.ts.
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

  // Factor-two: Clerk's new-device email verification. A CI runner is
  // always a "new device", so once the password is accepted the widget
  // may advance to #/factor-two ("Check your email" / "Enter
  // verification code" / "You're signing in from a new device") instead
  // of completing the sign-in. That step is legitimate Clerk behavior —
  // the guard's job is to complete the real flow, not to bypass it — so
  // enter the fixed test code (see CLERK_TEST_CODE) when the step
  // appears. When it doesn't appear (a device Clerk already trusts),
  // fall through to the assertions below.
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
    // A complete code auto-submits in Clerk's widget; if the step is
    // still showing after a beat, submit it explicitly.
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

  // SignIn's fallbackRedirectUrl is /today: a completed sign-in leaves
  // /auth. Staying on /auth (or landing back on it) is a broken sign-in.
  await expect(page).not.toHaveURL(/\/auth/, { timeout: 30_000 });
  await expect(
    page.locator(".cl-formFieldErrorText, .cl-alertText--error"),
    "Clerk must not show an error after sign-in",
  ).toHaveCount(0);
}

// Cure-5, generalized (2026-12-06): signInThroughClerk returns as
// soon as the URL leaves /auth, but the app's own post-sign-in
// redirect to /today can still be in flight at that point. A goto
// issued in that window is aborted by the in-flight redirect
// (net::ERR_ABORTED at the goto, ~6 s after sign-in) even though
// sign-in succeeded — the failure is the test's navigation racing
// the app's redirect, not an app defect. Cure-5 first hardened the
// sign-out test only (aborts in runs 46325702694 / 46326305313);
// the same race then aborted the landmark test (run 47677290379)
// and the reload test (runs 47679017544 / 47692250499 — the last on
// fully settled staging, with the error-context snapshot showing
// the browser already on the rendered authenticated /today when
// the goto aborted; see hidden record diag-clerk-infra-cd32b23d).
// So the pattern now lives in this one helper, used by every
// post-sign-in navigation to /today below: first give the
// in-flight redirect a bounded chance to settle on /today, then
// goto; if the goto is still aborted, tolerate that ONLY when the
// page actually lands on /today — any other abort rethrows and
// stays loud, and the callers' assertions are unchanged.
async function gotoTodayAfterSignIn(page: Page): Promise<void> {
  await page
    .waitForURL(/\/today/, { timeout: 10_000 })
    .then(() => undefined)
    .catch(() => undefined);
  await page
    .goto(`${BASE}/today`, { waitUntil: "domcontentloaded" })
    .catch(async (err: unknown) => {
      if (!/net::ERR_ABORTED/.test(String(err))) {
        throw err;
      }
      await expect(page).toHaveURL(/\/today/, { timeout: 30_000 });
    });
}

async function acknowledgePaxDisclosureIfShown(page: Page): Promise<void> {
  // Probe for the first-run Pax disclosure dialog ("How Pax works",
  // per the failing runs' error-context snapshots). Its primary
  // button's accessible name is "Acknowledge the Pax disclosure and
  // continue" (visible text "Got it"); the text locator is the
  // fallback, mirroring the factor-two block's .or() pattern, and the
  // click is scoped to the dialog. A 10 s probe bounds the cost when
  // the disclosure is not shown (the already-acknowledged case):
  // fall through to the caller's assertions unchanged.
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
  // Probe for the first-run onboarding wizard ("Your workspace, your
  // way.", "Step 1 of 3" — per the failing run's error-context
  // snapshot on main 0403fd8b). Until the workspace's onboarding is
  // completed or skipped, the wizard replaces the /today content
  // entirely, so the Today landmark never renders behind it. Its
  // "Skip for now" button is the first-run user's own exit — the
  // smoke takes it when the wizard appears, the same
  // complete-the-step discipline as the Pax disclosure above. The
  // wizard is a 3-step flow: one click dismisses it today, but loop
  // (bounded) so a build that makes Skip advance step-by-step is
  // still stepped through. When the wizard is not shown (already
  // skipped/completed), the bounded probe falls through to the
  // caller's assertions unchanged. Runs BEFORE the Pax disclosure
  // probe at the call sites: the wizard gates the page the
  // disclosure dialog renders over.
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
    // Let the wizard unmount (or advance to its next step) before
    // re-probing for another "Skip for now".
    await skipBtn
      .waitFor({ state: "hidden", timeout: 2_000 })
      .then(() => undefined)
      .catch(() => undefined);
  }
}

test.describe("Clerk sign-in smoke (post-deploy, real Clerk)", () => {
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

  test("unauthenticated protected route lands on sign-in", async ({ page }) => {
    await seedCookieConsent(page);
    await page.goto(`${BASE}/today`, { waitUntil: "domcontentloaded" });
    // Baseline that shows the old spec's blind spot: without a session the
    // protected route must redirect to /auth and must NOT render the
    // authenticated-only landmark.
    await expect(page).toHaveURL(/\/auth/, { timeout: 30_000 });
    await expect(page.locator(TODAY_TITLE)).toHaveCount(0);
  });

  test("real Clerk sign-in reaches an authenticated-only landmark", async ({ page }) => {
    await signInThroughClerk(page);
    await gotoTodayAfterSignIn(page);
    await expect(page).not.toHaveURL(/\/auth/);
    await skipOnboardingWizardIfShown(page);
    await acknowledgePaxDisclosureIfShown(page);
    await expect(page.locator(TODAY_TITLE)).toBeVisible({ timeout: 30_000 });
  });

  test("session persists across a reload", async ({ page }) => {
    await signInThroughClerk(page);
    await gotoTodayAfterSignIn(page);
    await skipOnboardingWizardIfShown(page);
    await acknowledgePaxDisclosureIfShown(page);
    await expect(page.locator(TODAY_TITLE)).toBeVisible({ timeout: 30_000 });
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page).not.toHaveURL(/\/auth/);
    await skipOnboardingWizardIfShown(page);
    await acknowledgePaxDisclosureIfShown(page);
    await expect(page.locator(TODAY_TITLE)).toBeVisible({ timeout: 30_000 });
  });

  test("sign-out returns to public state", async ({ page }) => {
    await signInThroughClerk(page);
    // Cure-5 originated in this test; the settle-then-goto pattern
    // now lives in gotoTodayAfterSignIn (above), shared with the
    // landmark and reload tests.
    await gotoTodayAfterSignIn(page);
    await skipOnboardingWizardIfShown(page);
    await acknowledgePaxDisclosureIfShown(page);
    await expect(page.locator(TODAY_TITLE)).toBeVisible({ timeout: 30_000 });

    // The app renders no Clerk UserButton; terminate the session through
    // ClerkJS itself (window.Clerk is published by @clerk/react), which is
    // the same sign-out the app's own use-auth hook invokes.
    await page.evaluate(async () => {
      const w = window as unknown as {
        Clerk?: { signOut: () => Promise<unknown> };
      };
      if (!w.Clerk) {
        throw new Error("ClerkJS global (window.Clerk) not present — cannot sign out");
      }
      await w.Clerk.signOut();
    });

    // Cure-6 (test 5 only): the cure-5 race, second instance. Once
    // signOut resolves, the app's auth guard starts its own navigation
    // to /auth; a goto issued in that window is aborted by the guard's
    // redirect (net::ERR_ABORTED at this goto in runs 46526902854 /
    // 46526229180, both on the cure-5 tree) even though sign-out
    // succeeded — again this test's navigation racing the app's
    // redirect, not an app defect. So first give the guard's redirect
    // a bounded chance to settle on /auth, then goto; if the goto is
    // still aborted, tolerate that ONLY when the page actually lands
    // on /auth — any other abort rethrows and stays loud, and the
    // assertions below are unchanged.
    await page
      .waitForURL(/\/auth/, { timeout: 10_000 })
      .then(() => undefined)
      .catch(() => undefined);
    await page
      .goto(`${BASE}/today`, { waitUntil: "domcontentloaded" })
      .catch(async (err: unknown) => {
        if (!/net::ERR_ABORTED/.test(String(err))) {
          throw err;
        }
        await expect(page).toHaveURL(/\/auth/, { timeout: 30_000 });
      });
    await expect(page).toHaveURL(/\/auth/, { timeout: 30_000 });
    await expect(page.locator(TODAY_TITLE)).toHaveCount(0);
  });
});
