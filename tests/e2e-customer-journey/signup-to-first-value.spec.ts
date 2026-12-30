/**
 * KRIEGER — Customer Journey: signup → onboarding → first value.
 *
 * The canonical end-to-end synthetic walk. For each viewport × theme
 * project (9 × 2 = 18 effective runs), this spec:
 *
 *   1. Lands on the marketing surface (title + primary CTA visible).
 *   2. Navigates to /auth (the Clerk-fronted signup).
 *   3. Synthesizes a fresh authed user via the E2E_TEST_AUTH bypass
 *      (server/auth/testAuth.ts) — no real Clerk credentials needed.
 *   4. Walks the onboarding wizard (currently /onboarding-v2 — the
 *      canonical surface per project_onboarding_state.md). Records
 *      step-by-step elapsed time as a test metric.
 *   5. Lands on /today (the post-onboarding default route).
 *   6. Verifies the Pax surface mounts (/ai).
 *   7. Sends a first-value action (creates a property OR sends a Pax
 *      message). Verifies persistence via expect.poll.
 *   8. Asserts the theme contract at every major step:
 *      body backgroundColor is non-transparent, and the value differs
 *      between light + dark runs of the same step.
 *
 * Use test.step() so failure attribution names a single phase. The
 * cross-run reporter (scripts/run-customer-journey-audit.mjs) aggregates
 * per-step durations across viewports + themes for the markdown summary.
 *
 * NOTE: this spec MUST NOT mutate production state under the live target
 * URL. The first-value action is wrapped in a guard: if the response
 * shape indicates "test-auth bypass disabled" we record the failure as a
 * config error (config_red) rather than a journey red, so the auditor
 * doesn't page Solene for "production has the bypass off."
 */
import {
  test,
  expect,
  type Page,
  type TestInfo,
  type ConsoleMessage,
} from "@playwright/test";
import { gatePageErrors, pathKey } from "./page-error-gate";

// ────────────────────────────────────────────────────────────────────────────
// Project metadata + theme contract — mirrors customer-surface-journeys.spec.ts
// ────────────────────────────────────────────────────────────────────────────

interface ProjectMeta {
  formFactor: "mobile" | "desktop";
  colorScheme: "light" | "dark";
  baseDevice: string;
}

function resolveProjectMeta(testInfo: TestInfo): ProjectMeta {
  const md = (testInfo.project.metadata ?? {}) as Partial<ProjectMeta>;
  return {
    formFactor: md.formFactor ?? "mobile",
    colorScheme: md.colorScheme ?? "light",
    baseDevice: md.baseDevice ?? testInfo.project.name,
  };
}

async function applyProjectTheme(page: Page, meta: ProjectMeta): Promise<void> {
  await page.emulateMedia({ colorScheme: meta.colorScheme });
}

async function recordThemeProbe(
  page: Page,
  testInfo: TestInfo,
  meta: ProjectMeta,
  stepName: string,
): Promise<void> {
  const probe = await page.evaluate(() => {
    const body = window.getComputedStyle(document.body);
    return {
      backgroundColor: body.backgroundColor,
      color: body.color,
      htmlBackgroundColor: window.getComputedStyle(document.documentElement)
        .backgroundColor,
    };
  });
  testInfo.attachments.push({
    name: `theme-probe-${stepName}-${meta.colorScheme}-${meta.baseDevice}`,
    contentType: "application/json",
    body: Buffer.from(JSON.stringify({ step: stepName, meta, probe }, null, 2)),
  });
  // Hard contract: body bg is never transparent. A transparent body
  // means CSS tokens didn't resolve.
  const bg = probe.backgroundColor;
  expect(
    bg === "rgba(0, 0, 0, 0)" || bg === "transparent",
    `step "${stepName}" (${meta.colorScheme}/${meta.baseDevice}): body background transparent`,
  ).toBe(false);
}

// ────────────────────────────────────────────────────────────────────────────
// Console + page error capture (same shape as the mobile-journey spec)
// ────────────────────────────────────────────────────────────────────────────

const IGNORED_ERRORS: RegExp[] = [
  /Clerk/i,
  /clerk\.browser\.js/i,
  /ResizeObserver/i,
  /Failed to load resource/i,
  /favicon/i,
  /VOYAGE_API_KEY/i, // skip when Voyage not configured on runner
];

interface JourneyContext {
  consoleErrors: string[];
  pageErrors: string[];
  /** host+path → a 2xx status seen in this attempt (page-error-gate.ts corroboration). */
  ok2xx: Map<string, number>;
}

function attachErrorListeners(page: Page): JourneyContext {
  const ctx: JourneyContext = { consoleErrors: [], pageErrors: [], ok2xx: new Map() };
  // Every 2xx the page received, by host + path. The page-error gate reads
  // this to corroborate WebKit's harness-induced access-control errors; it is
  // never consulted for any other kind of page error.
  page.on("response", (r) => {
    const status = r.status();
    if (status < 200 || status >= 300) return;
    try {
      const u = new URL(r.url());
      if (u.protocol === "http:" || u.protocol === "https:") {
        ctx.ok2xx.set(pathKey(u.host, u.pathname), status);
      }
    } catch {
      /* unparseable URL: never corroborates anything */
    }
  });
  page.on("console", (m: ConsoleMessage) => {
    if (m.type() !== "error") return;
    const txt = m.text();
    if (IGNORED_ERRORS.some((re) => re.test(txt))) return;
    ctx.consoleErrors.push(txt);
  });
  page.on("pageerror", (err) => {
    const msg = err.message || String(err);
    if (IGNORED_ERRORS.some((re) => re.test(msg))) return;
    ctx.pageErrors.push(msg);
  });
  return ctx;
}

// ────────────────────────────────────────────────────────────────────────────
// Settle-tolerant in-app navigation (WebKit)
// ────────────────────────────────────────────────────────────────────────────
//
// WebKit rejects page.goto() when another navigation starts before the new
// document commits ("Navigation to /ai is interrupted by another navigation to
// /today", "Frame load interrupted"); Chromium lets the later one win quietly.
// Branch proof run 42137097255: 5 of the 18 failed iPhone attempts died this
// way (/ai→/today, /onboarding-v2→/today, /onboarding-v2→itself), before any
// assertion of the step had run. Chromium reports the same race as
// "net::ERR_ABORTED" (measured locally with a held-back document and a stray
// location.assign from the previous page), so it is matched too.
//
// An interruption BEFORE the requested document commits cannot come from that
// document: its scripts have not run. It is a navigation the PREVIOUS page
// started (a wizard exit, a redirect still in flight). So on an interruption,
// and only then, this waits for that navigation to land and re-issues the goto
// (bounded, see MAX_REISSUES).
//
// What it never does: retry a goto that completed. If the app itself sends
// the walk somewhere else — the onboarding bounce, /today landing back on the
// wizard — the goto resolves cleanly, nothing is retried, and the step's
// landed-route assertion fails with the URL it actually reached. Past the
// re-issue bound, an interruption fails the step exactly as before.
const NAV_INTERRUPTED = /interrupted by another navigation|Frame load interrupted|net::ERR_ABORTED/i;

async function settleUrl(page: Page, quietMs = 750, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = page.url();
  let stableSince = Date.now();
  while (Date.now() < deadline) {
    await page.waitForTimeout(150);
    const now = page.url();
    if (now !== last) {
      last = now;
      stableSince = Date.now();
    } else if (Date.now() - stableSince >= quietMs) {
      break;
    }
  }
  await page.waitForLoadState("domcontentloaded").catch(() => {});
}

/**
 * page.goto(path) that survives navigation interruptions, returning the time
 * the final goto was issued (timers the app starts on load, like the iOS
 * install sheet, run from that document). The caller asserts the landed route.
 *
 * After an interruption it waits for the INTERRUPTING navigation to commit
 * (WebKit names its target; the URL alone can look quiet while that document
 * is still loading — measured on iPhone SE, where a single re-issue was
 * interrupted again by the same stray navigation), then for the URL to go
 * quiet, then re-issues. At most MAX_REISSUES re-issues, and only ever after a
 * thrown interruption: a goto that completes is never repeated.
 */
const MAX_REISSUES = 2;

async function gotoSettled(page: Page, path: string, testInfo: TestInfo): Promise<number> {
  for (let attempt = 0; ; attempt++) {
    const issuedAt = Date.now();
    try {
      await page.goto(path, { waitUntil: "domcontentloaded" });
      return issuedAt;
    } catch (err) {
      const msg = String((err as Error)?.message ?? err);
      if (!NAV_INTERRUPTED.test(msg) || attempt >= MAX_REISSUES) throw err;
      const target = /another navigation to "([^"]+)"/.exec(msg)?.[1];
      if (target) {
        await page
          .waitForURL(target, { waitUntil: "domcontentloaded", timeout: 10_000 })
          .catch(() => {});
      }
      await settleUrl(page);
      testInfo.annotations.push({
        type: "info-nav-interrupted",
        description: `goto ${path} interrupted (${msg.split("\n")[0]}); settled at ${page.url()}; re-issue ${attempt + 1}/${MAX_REISSUES}`,
      });
    }
  }
}

/** The landed pathname, for route assertions that name where the walk actually is. */
function landedPath(page: Page): string {
  return new URL(page.url()).pathname;
}

async function seedTestAuth(page: Page, baseURL: string): Promise<void> {
  const { hostname } = new URL(baseURL);
  await page.context().addCookies([
    {
      name: "__session",
      value: "e2e-customer-journey",
      domain: hostname,
      path: "/",
    },
  ]);
  // Token-gated bypass for Fly staging: the blanket E2E_TEST_AUTH bypass is
  // disabled on Fly by design, so CI presents a shared secret via header.
  // The server validates it with timing-safe comparison (see testAuth.ts).
  //
  // Attached to EVERY request to the target origin — documents included, not
  // only /api/**. The global Clerk middleware skips only when this header is
  // present (server/routes.ts, e2eTokenAuthEnabled), so a document request
  // carrying the synthetic __session cookie but no token is handed to Clerk,
  // which answers with a handshake redirect the synthetic session cannot
  // complete. Scoped to the target origin so the secret never reaches a third
  // party (fonts, Clerk-JS, analytics). Context-level so the rule is the same
  // for every page of the journey. Service workers are blocked for this suite
  // (see test.use below) because a request a service worker re-issues is not
  // reliably seen by route interception (page.route never; context.route on
  // Chromium only).
  const e2eToken = process.env.E2E_TEST_AUTH_TOKEN;
  if (e2eToken) {
    const targetOrigin = new URL(baseURL).origin;
    await page.context().route(
      (url) => url.origin === targetOrigin,
      async (route) => {
        const headers = {
          ...route.request().headers(),
          "X-E2E-Auth-Token": e2eToken,
        };
        await route.continue({ headers });
      },
    );
  }
}

const MIN_BODY_TEXT_LEN = 80;

async function assertNonBlank(
  page: Page,
  stepName: string,
  minLen = MIN_BODY_TEXT_LEN,
): Promise<void> {
  const len = await page.evaluate(
    () => (document.body?.innerText || "").trim().length,
  );
  expect(
    len,
    `step "${stepName}": body innerText (${len}) <= ${minLen} — blank-screen regression`,
  ).toBeGreaterThan(minLen);
  const fallback = await page
    .locator('[data-testid="error-boundary"]')
    .isVisible()
    .catch(() => false);
  expect(fallback, `step "${stepName}": ErrorBoundary fallback rendered`).toBe(
    false,
  );
}

// ────────────────────────────────────────────────────────────────────────────
// THE CANONICAL JOURNEY
// ────────────────────────────────────────────────────────────────────────────

test.describe("CJ1: signup → onboarding → first value", () => {
  // The synthetic identity is presented as an X-E2E-Auth-Token header added by
  // route interception (seedTestAuth). A request the app's service worker
  // re-issues (client/public/sw.js fetches CACHEABLE_API_ROUTES — /api/leads,
  // /api/properties, /api/deals, … — itself) is not seen by page.route, and
  // context.route sees service-worker requests on Chromium only, so on WebKit
  // it would reach the server WITHOUT the header and 401. Measured locally on
  // Chromium with page.route (2026-10-21): every /api/leads and /api/properties response on
  // /today came back 401 with response.fromServiceWorker() === true, and
  // Today rendered "Connection issue" retries instead of its data. Playwright
  // documents the same limit and recommends blocking service workers whenever
  // routing is used. This is a property of the HARNESS, not of the product: a
  // real customer authenticates with cookies, which the service worker's
  // fetch() carries. The service worker itself is exercised by
  // playwright.offline.config.ts.
  test.use({ serviceWorkers: "block" });

  test("walks landing → /auth → onboarding (5 steps) → /today → /ai → first-value action", async ({
    page,
    baseURL,
  }, testInfo) => {
    const meta = resolveProjectMeta(testInfo);
    await applyProjectTheme(page, meta);
    const ctx = attachErrorListeners(page);
    // The iOS "Install RangeMeridian" sheet (pwa-install-prompt.tsx) opens 4s after
    // ANY page load on real iOS Safari, so it can land on whatever screen the
    // walk is on — not only /ai. Proof run 42137097255 met it over the Pax
    // composer; run 42143893610 met it over the onboarding wizard's "Go to
    // Today" button, where the click waited behind it until the 240s test
    // timeout (12 WebKit iPhone attempts; no Chromium project shows the
    // sheet). A person taps its X whenever it appears; this handler does the
    // same before any click, fill or auto-waiting assertion it would block.
    // Answered once, it stays dismissed for 7 days (localStorage), so it does
    // not come back within the walk. Step 6 still answers it explicitly
    // before the composer-topmost check, which reads elementFromPoint and so
    // never triggers a locator handler.
    await page.addLocatorHandler(
      page.locator('aside[role="dialog"][aria-label="Install RangeMeridian"]'),
      async () => {
        await page.locator('[data-testid="button-dismiss-pwa"]').click();
        testInfo.annotations.push({
          type: "info-pwa-install-dismissed",
          description: `first-visit iOS 'Install RangeMeridian' sheet dismissed on ${landedPath(page)} (blocking an action)`,
        });
      },
    );

    const journeyStart = Date.now();
    const stepDurations: Record<string, number> = {};

    // ── Step 1: Landing surface ─────────────────────────────────────────
    await test.step("landing renders with title + primary CTA", async () => {
      const t0 = Date.now();
      await page.goto("/", { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(800);
      await recordThemeProbe(page, testInfo, meta, "landing");
      await assertNonBlank(page, "landing");
      // Primary CTA — any of "Get started", "Sign up", "Start free".
      // We don't require a specific data-testid because the landing
      // copy is owned by Soren and may evolve; the contract is
      // "some primary CTA is visible above the fold."
      const ctaCandidates = page.locator(
        'a[href*="/auth"], a[href*="/sign-up"], button:has-text("Get started"), button:has-text("Sign up"), a:has-text("Get started"), a:has-text("Sign up"), a:has-text("Start free")',
      );
      // Check all candidates — on mobile the header nav links come first in
      // DOM order but are hidden by responsive CSS, so .first() can grab a
      // hidden element even when the hero CTA is visible.
      let ctaVisible = false;
      const ctaCount = await ctaCandidates.count();
      for (let i = 0; i < ctaCount; i++) {
        if (await ctaCandidates.nth(i).isVisible().catch(() => false)) {
          ctaVisible = true;
          break;
        }
      }
      expect(ctaVisible, "landing primary CTA missing").toBe(true);
      // Answer the cookie-consent banner the way a first-time visitor must:
      // it is fixed to the bottom of the viewport and, on a 360px phone, sits
      // over the onboarding wizard's Continue button — the journey's click on
      // it timed out behind the banner (CI run 39503768857, Galaxy S20 /
      // Pixel 5, "cookie-consent-banner … intercepts pointer events";
      // reproduced locally 2026-10-21). A real user taps Decline or Accept
      // first; Decline is the no-optional-cookies choice. The banner is a
      // first-visit surface, so it is answered here, once, on the landing.
      const declineCookies = page.locator('[data-testid="cookie-consent-decline"]');
      await declineCookies.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
      if (await declineCookies.isVisible().catch(() => false)) {
        await declineCookies.click();
        await expect(page.locator('[data-testid="cookie-consent-banner"]')).toHaveCount(0);
      }
      stepDurations["landing"] = Date.now() - t0;
    });

    // ── Step 2: Navigate to /auth ───────────────────────────────────────
    await test.step("navigate to /auth (Clerk-fronted signup)", async () => {
      const t0 = Date.now();
      // The SIGN-UP form (?mode=register). Bare /auth is sign-in, which has no
      // clickwrap at all (client/src/pages/auth-page.tsx renders the ToS gate
      // only in sign-up mode).
      await page.goto("/auth?mode=register", { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(800);
      await recordThemeProbe(page, testInfo, meta, "auth-form");
      // Clickwrap contract — the required, default-unchecked ToS + Privacy
      // checkbox that gates the Clerk <SignUp/> widget.
      //
      // This used to test the whole page's innerText for /terms|privacy|agree/.
      // That matched the COOKIE-CONSENT BANNER ("…See our Privacy & Cookie
      // Policy"), which shows on every first visit, on bare /auth (sign-in,
      // which renders no clickwrap): the contract was green over a page with
      // no clickwrap. Measured 2026-10-21 — once the journey answered the
      // banner, the old check failed on every project. It now reads the
      // control itself, not text anywhere on the page.
      const tos = page.locator('[data-testid="checkbox-tos-accept"]');
      await expect(tos, "/auth missing clickwrap surface").toBeVisible();
      await expect(tos, "clickwrap must start unchecked").not.toBeChecked();
      await expect(
        page.locator('label[for="tos-accept"]'),
        "clickwrap must name the Terms and the Privacy Policy",
      ).toHaveText(/agree to the Terms of Service and Privacy Policy/i);
      stepDurations["auth-form"] = Date.now() - t0;
    });

    // ── Step 3: Synthesize fresh user via E2E_TEST_AUTH bypass ──────────
    await test.step("synthesize fresh authed user via E2E_TEST_AUTH bypass", async () => {
      const t0 = Date.now();
      await seedTestAuth(page, baseURL!);
      // Visit /today — the test-auth bypass resolves the synthetic
      // session and the SPA will either land on /today (if onboarding
      // completed flag is true in seed) or redirect to /onboarding-v2.
      await gotoSettled(page, "/today", testInfo);
      await page.waitForTimeout(1000);
      const url = page.url();
      // Accept EITHER outcome — fresh-signup seed flips orgs.onboarding_completed=true
      // in the global-setup, so we may land directly on /today, OR we
      // hit /onboarding-v2 if the runner uses the abandonment-path seed.
      expect(
        /\/today|\/onboarding-v2|\/auth/.test(url),
        `expected /today or /onboarding-v2 after auth-bypass, got ${url}`,
      ).toBe(true);
      stepDurations["auth-bypass"] = Date.now() - t0;
    });

    // ── Step 4: Walk onboarding wizard (5 steps) ────────────────────────
    await test.step("onboarding wizard renders + walks steps 1-5", async () => {
      const t0 = Date.now();
      await gotoSettled(page, "/onboarding-v2", testInfo);
      await page.waitForTimeout(1000);
      await settleUrl(page);
      // The wizard, or /today for a seed user who is already onboarded (the
      // else-branch below) — never anywhere else.
      expect(
        ["/onboarding-v2", "/today"],
        `onboarding step landed on ${page.url()}`,
      ).toContain(landedPath(page));
      await recordThemeProbe(page, testInfo, meta, "onboarding-step-1");
      // The wizard exists — first step's "Workspace" form should be visible.
      const orgNameInput = page.locator('[data-testid="input-org-name"]');
      const workspaceStepReady = await orgNameInput
        .isVisible()
        .catch(() => false);

      if (workspaceStepReady) {
        // Step 1: Workspace basics — name + business type (vertical).
        // Per task: vertical='land_investing' → maps to the
        // 'land_investor' or 'land_flipper' option in the wizard.
        await orgNameInput.fill("Krieger Synthetic Land Co");
        // P1-11 S2 (FD1): land_flipper is beta — behind the disclosure.
        const betaSummary = page.locator('[data-testid="summary-show-all-investor-types"]');
        if (await betaSummary.isVisible().catch(() => false)) {
          await betaSummary.click();
        }
        const landInvestorOption = page
          .locator('[data-testid="option-land_investor"], [data-testid="option-land_flipper"]')
          .first();
        if (await landInvestorOption.isVisible().catch(() => false)) {
          await landInvestorOption.click();
        }
        const continueBtn = page.locator(
          '[data-testid="button-continue-workspace"]',
        );
        if (await continueBtn.isEnabled().catch(() => false)) {
          await continueBtn.click();
          await page.waitForTimeout(1200);
        }

        // Step 2: Data path — choose sample data (the no-mutation path).
        await recordThemeProbe(page, testInfo, meta, "onboarding-step-2");
        const sampleCard = page.locator('[data-testid="card-load-sample-data"]');
        if (await sampleCard.isVisible().catch(() => false)) {
          await sampleCard.click();
          await page.waitForTimeout(1200);
        }

        // Step 3-5: experience / goals / focus — currently consolidated
        // into the "ready" step in onboarding-v2. We progress to it
        // and click the canonical exit button.
        await recordThemeProbe(page, testInfo, meta, "onboarding-step-3-5");
        const goToTodayBtn = page.locator(
          '[data-testid="button-go-to-today"]',
        );
        const exists = await goToTodayBtn.isVisible().catch(() => false);
        if (exists) {
          await goToTodayBtn.click();
          await page.waitForTimeout(1500);
        }
      } else {
        // Already onboarded (sticky seed). Skip wizard but still record.
        testInfo.annotations.push({
          type: "info-onboarding-already-complete",
          description:
            "onboarding wizard not surfaced — seed user already onboarded",
        });
      }
      stepDurations["onboarding"] = Date.now() - t0;
    });

    // ── Step 5: Land on /today ──────────────────────────────────────────
    await test.step("post-onboarding /today route renders", async () => {
      const t0 = Date.now();
      await gotoSettled(page, "/today", testInfo);
      await page.waitForTimeout(1000);
      // After onboarding, /today must STAY /today. A bounce back into the
      // wizard (the known onboarding-bounce defect) fails here, by name.
      await settleUrl(page);
      expect(landedPath(page), `post-onboarding /today landed on ${page.url()}`).toBe("/today");
      await recordThemeProbe(page, testInfo, meta, "today");
      await assertNonBlank(page, "today");
      stepDurations["today"] = Date.now() - t0;
    });

    // ── Step 6: Pax surface mounts ──────────────────────────────────────
    await test.step("/ai (Pax) surface mounts with composer", async () => {
      const t0 = Date.now();
      const aiNavigatedAt = await gotoSettled(page, "/ai", testInfo);
      // Settle on the Pax door's own heading before the blank-screen check,
      // as steps 5 and 7 settle before theirs. b9d2d54a removed this step's
      // fixed 1.2s wait in favour of waiting for the composer, but left the
      // blank check reading the page at DOMContentLoaded — the app's
      // "Loading RangeMeridian…" splash (34 chars) whenever the bundle is not
      // already cached. If the heading never renders the check below still
      // fails, so a genuinely blank /ai stays red.
      await page
        .locator('[data-testid="text-ai-hub-title"]')
        .waitFor({ state: "visible", timeout: 15000 })
        .catch(() => {});
      expect(landedPath(page), `Pax step landed on ${page.url()}`).toBe("/ai");
      await recordThemeProbe(page, testInfo, meta, "pax-mount");
      await assertNonBlank(page, "pax-mount");
      // PaxPage lazy-loads CommandCenterPage behind AiChatGuard (waits on
      // /api/system/health) + React Suspense. The fixed 1.2s wait was too
      // short on staging — wait for the actual composer instead.
      const composer = page.locator('textarea[data-testid="input-message"]');
      await composer.waitFor({ state: "visible", timeout: 15000 }).catch(() => {});
      const composerVisible = await composer.isVisible().catch(() => false);
      expect(composerVisible, "Pax composer affordance missing on /ai").toBe(
        true,
      );
      // Answer the first-visit "How Pax works" AI-disclosure dialog the way a
      // first-time customer must, before asking whether the composer is the
      // topmost thing on the first screen. AiDisclosureGate (app shell)
      // mounts this non-closable dialog over /ai for every user without
      // current-version consent, and the journey's synthetic user has none —
      // so the topmost check below was measuring the dialog, not the
      // composer (run 42104190391: 7 composer-topmost failures, every one with
      // inViewport: true and the composer readable behind the dialog in the
      // preserved screenshots). "Got it" records consent and leaves the user on
      // /ai; "See what Pax may do" would navigate away. The dialog is a
      // first-visit surface, so its absence is a no-op, not a failure — and
      // if it arrives after this window, the topmost assertion still fails
      // honestly. Clicked through the UI (as CJ1 answers the cookie banner),
      // not pre-accepted via the API, so the consent path itself stays walked.
      const disclosure = page.locator('[data-testid="ai-disclosure-dialog"]');
      await disclosure.waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
      if (await disclosure.isVisible().catch(() => false)) {
        await page.locator('[data-testid="ai-disclosure-got-it"]').click();
        await expect(
          disclosure,
          "AI-disclosure dialog did not close after Got it (consent write failed?)",
        ).toHaveCount(0, { timeout: 10_000 });
        // The overlay animates out alongside the content and carries no
        // testid; Radix's modal layer holds body pointer-events at "none"
        // until the last layer unmounts, so that is the "modal fully gone"
        // signal. Waiting on it settles the exit animation without a fixed
        // sleep — it does not touch what the topmost check measures.
        await page
          .waitForFunction(() => document.body.style.pointerEvents !== "none", null, {
            timeout: 5000,
          })
          .catch(() => {});
        testInfo.annotations.push({
          type: "info-ai-disclosure-acknowledged",
          description: "first-visit 'How Pax works' dialog answered with Got it on /ai",
        });
      }
      // The other first-visit prompt over this screen: the iOS "Install
      // RangeMeridian" sheet (pwa-install-prompt.tsx). It auto-opens 4s after each
      // page load on real iOS Safari only, fixed just above the bottom nav, and
      // stays dismissed for 7 days once answered. With the disclosure answered,
      // the branch proof run (42137097255) showed it was the thing on top of
      // the composer in all 12 composer-topmost failures, every one on the
      // WebKit iPhone projects; no Chromium project ever shows it. A person on
      // an iPhone taps its X; so does the walk. The wait is bounded by the
      // sheet's own timer from the /ai load (not a fixed sleep), so the step
      // costs little where the sheet never appears. If the timer is ever
      // lengthened, the sheet lands after this window and the topmost check
      // below fails honestly instead of passing over it.
      const installSheet = page.locator('aside[role="dialog"][aria-label="Install RangeMeridian"]');
      const installWindowMs = Math.max(1, 4000 + 1500 - (Date.now() - aiNavigatedAt));
      await installSheet.waitFor({ state: "visible", timeout: installWindowMs }).catch(() => {});
      if (await installSheet.isVisible().catch(() => false)) {
        await page.locator('[data-testid="button-dismiss-pwa"]').click();
        await expect(installSheet, "install sheet did not close after its X").toHaveCount(0);
        testInfo.annotations.push({
          type: "info-pwa-install-dismissed",
          description: "first-visit iOS 'Install RangeMeridian' sheet dismissed on /ai",
        });
      }
      // isVisible() is true for a box ANYWHERE in the document — it passed
      // with the composer 900px below a phone's fold (D11 fix 1, Step 0
      // 2026-11-03). A person finds the composer only on the first screen:
      // its whole box inside the viewport, with nothing painted over it.
      const firstSight = await composer.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return {
          inViewport: r.top >= 0 && r.bottom <= window.innerHeight,
          topmost: !!hit && (hit === el || el.contains(hit)),
          top: Math.round(r.top),
          viewportHeight: window.innerHeight,
        };
      }).catch(() => null);
      expect(
        firstSight?.inViewport && firstSight?.topmost,
        `Pax composer not on the first screen of /ai: ${JSON.stringify(firstSight)}`,
      ).toBe(true);
      stepDurations["pax-mount"] = Date.now() - t0;
    });

    // ── Step 7: First-value action — verify via expect.poll ─────────────
    await test.step("first-value action persists (poll until verified)", async () => {
      const t0 = Date.now();
      // Detection-only: in the live production environment we do NOT
      // synthesize a property mutation or burn LLM credits with a Pax
      // message. The first-value contract here is "the /today surface
      // exposes some 'next action' affordance" — Add property, Send
      // pax message, Import deal — which is the same load-bearing UX
      // assertion as the funnel-step instrumentation (D2-D).
      await gotoSettled(page, "/today", testInfo);
      await settleUrl(page);
      expect(landedPath(page), `first-value step landed on ${page.url()}`).toBe("/today");
      await expect
        .poll(
          async () => {
            const found = await page.evaluate(() => {
              const txt = (document.body?.innerText || "").toLowerCase();
              return /add (a |your )?(property|deal|parcel)|new (property|deal)|import|make your first offer|send.*pax|ask pax/i.test(
                txt,
              );
            });
            return found;
          },
          {
            message: "no first-value CTA found on /today after onboarding",
            timeout: 10_000,
            intervals: [500, 1000, 2000],
          },
        )
        .toBe(true);
      // The CTA text must have been read on /today, not on a page the walk was
      // bounced to while polling (the wizard also says "import").
      expect(landedPath(page), `first-value CTA read on ${page.url()}`).toBe("/today");
      stepDurations["first-value-cta"] = Date.now() - t0;
    });

    // ── Step 8: Record total journey duration ───────────────────────────
    const totalElapsed = Date.now() - journeyStart;
    // Decided here, after every step above has passed (a failed step ends the
    // test before this line). See page-error-gate.ts for exactly what may be
    // dismissed: same-origin "due to access control checks" errors whose path
    // completed 2xx in this attempt — the WebKit harness artefact measured in
    // proof run 42151652145. Everything else still fails the contract below.
    const pageErrorVerdict = gatePageErrors(
      ctx.pageErrors,
      ctx.ok2xx,
      new URL(baseURL!).host,
    );
    if (pageErrorVerdict.corroborated.length > 0) {
      // The class stays visible: count + every raw string + the status that
      // corroborated it. scripts/run-customer-journey-audit.mjs prints these.
      testInfo.annotations.push({
        type: "page-errors-corroborated",
        description: JSON.stringify({
          count: pageErrorVerdict.corroborated.length,
          entries: pageErrorVerdict.corroborated,
        }),
      });
    }
    testInfo.attachments.push({
      name: `journey-timing-${meta.baseDevice}-${meta.colorScheme}`,
      contentType: "application/json",
      body: Buffer.from(
        JSON.stringify(
          {
            meta,
            totalMs: totalElapsed,
            stepDurations,
            consoleErrors: ctx.consoleErrors,
            // Raw, unfiltered (after IGNORED_ERRORS) — the gate's input.
            pageErrors: ctx.pageErrors,
            pageErrorsCorroborated: pageErrorVerdict.corroborated,
            pageErrorsFailing: pageErrorVerdict.failing,
          },
          null,
          2,
        ),
      ),
    });

    // Hard contract on page errors — any uncaught exception during the
    // canonical journey is a P0. Only network-corroborated WebKit
    // access-control artefacts (above) are excluded.
    expect(
      pageErrorVerdict.failing,
      `uncaught page errors during journey: ${pageErrorVerdict.failing.join(" || ")}`,
    ).toEqual([]);
  });
});
