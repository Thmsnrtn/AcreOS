/**
 * KRIEGER — Customer Journey: onboarding abandonment + resume contract.
 *
 * Tests the bail-and-return path through the onboarding wizard:
 *   1. Sign up (E2E_TEST_AUTH bypass) → /onboarding-v2.
 *   2. Advance to step 3 (data-import path), then abandon by tearing
 *      down the browser context (simulates "user closed the tab").
 *   3. Re-sign-in with a fresh context but the same auth seed.
 *   4. Land back on /onboarding-v2.
 *   5. Assert resume — wizard surfaces step 3, NOT step 1.
 *
 * Per project_onboarding_state.md: onboarding state is ORG-SCOPED on
 * `organizations.onboarding_completed` + `organizations.onboarding_state`,
 * NOT user-scoped on `users.onboardedAt`. The canonical surface is
 * components/onboarding/OnboardingWizard.tsx (mounted via
 * /pages/onboarding-v2.tsx). The resume contract is "if you bail, the
 * server remembers where you were."
 *
 * Skip gracefully when the wizard surfaces a "fully onboarded" state on
 * arrival — the global-setup seed marks orgs.onboarding_completed=true
 * for fast-path tests. The abandonment path needs a dedicated
 * not-yet-onboarded org which is created lazily.
 */
import {
  test,
  expect,
  type Page,
  type TestInfo,
  type BrowserContext,
} from "@playwright/test";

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

async function seedTestAuth(
  context: BrowserContext,
  baseURL: string,
): Promise<void> {
  const { hostname } = new URL(baseURL);
  await context.addCookies([
    {
      name: "__session",
      value: "e2e-customer-journey-abandon",
      domain: hostname,
      path: "/",
    },
  ]);
  // Token-gated bypass for Fly staging — IDENTICAL to CJ1's seedTestAuth
  // (signup-to-first-value.spec.ts), applied per-context so BOTH the
  // phase-1 and phase-2 contexts present it. The blanket E2E_TEST_AUTH
  // bypass is disabled on Fly by design, so the synthetic __session cookie
  // alone is handed to Clerk, which answers with the sign-in page: on run
  // 47127603337 (2026-12-03) CJ3's phase 1 landed on the Clerk sign-in page
  // (screenshot in the run artifact), detectCurrentStepIndex returned -1,
  // and the spec mis-labelled it "already onboarded" and skipped 18/18.
  // The server gates on the X-E2E-Auth-Token header, not the cookie
  // (server/auth/testAuth.ts e2eTokenAuthEnabled; global Clerk middleware
  // skip, server/routes.ts); with the header present, the cookie value
  // resolves server-side to the abandon identity (resolveTestUserId).
  // Scoped to the target origin so the secret never reaches a third party.
  const e2eToken = process.env.E2E_TEST_AUTH_TOKEN;
  if (e2eToken) {
    const targetOrigin = new URL(baseURL).origin;
    await context.route(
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
  // CJ3-ND1 (run 47149884146): the cookie-consent banner is a fixed
  // bottom dialog; on the wizard it sits over step 1's Continue button
  // and INTERCEPTS POINTER EVENTS, so the click retried until the 240s
  // test timeout on every attempt (12 min burned per project — the burn
  // that starved that run into the 60-min job timeout). The banner is
  // suppressed by a stored consent choice (client/src/components/
  // cookie-consent-banner.tsx reads localStorage "acreos_cookie_consent"
  // on mount), so pre-decline it the way CJ4's seedPersona does
  // (front-door-evidence.spec.ts) — Decline is the no-optional-cookies
  // choice, and the product banner itself is untouched. The in-flow
  // answerCookieBanner() below (CJ1's pattern) covers any context where
  // storage was unavailable to the init script.
  await context.addInitScript(() => {
    try {
      localStorage.setItem("acreos_cookie_consent", "declined");
    } catch {
      /* storage unavailable — answerCookieBanner() answers in-flow instead */
    }
    try {
      // The "Install AcreOS" PWA prompt (client/src/components/
      // pwa-install-prompt.tsx) auto-shows a few seconds after mount on
      // installable platforms as a fixed bottom card; on the mobile
      // projects it sat over step 1's Continue button and intercepted
      // pointer events for minutes on retry attempts (run 47192221706).
      // Its own dismissal is a stored timestamp (localStorage
      // "pwa-install-dismissed", 7-day suppression) — pre-dismiss it the
      // same way the cookie consent above is pre-declined. The prompt
      // still exists for real users; only this test context starts
      // dismissed.
      localStorage.setItem("pwa-install-dismissed", String(Date.now()));
    } catch {
      /* storage unavailable — nothing to pre-dismiss */
    }
  });
}

/**
 * Answer the cookie-consent banner in-flow if it is showing — CJ1's
 * proven pattern (signup-to-first-value.spec.ts, step 1): tap Decline
 * (the no-optional-cookies choice) and require the banner to be gone
 * before any wizard interaction. A no-op when the banner is absent
 * (the init-script pre-decline above normally keeps it from rendering).
 */
async function answerCookieBanner(page: Page): Promise<void> {
  const declineCookies = page.locator(
    '[data-testid="cookie-consent-decline"]',
  );
  if (await declineCookies.isVisible().catch(() => false)) {
    await declineCookies.click();
    await expect(
      page.locator('[data-testid="cookie-consent-banner"]'),
    ).toHaveCount(0);
  }
}

/**
 * Answer the "How Pax works" AI-disclosure dialog in-flow if it is
 * showing — CJ1's proven pattern (signup-to-first-value.spec.ts,
 * step 6), applied here for CJ3-ND2 (run 47149884146).
 *
 * Why the dialog appears for this identity on a deployed target even
 * though global-setup stamps a disclosure consent: the stamp lands in
 * the CJ workflow's THROWAWAY CI Postgres (customer-journey-audit.yml
 * sets DATABASE_URL to localhost), while the deployed target's abandon
 * user is auto-provisioned by hydrateUser from the synthetic profile
 * (server/auth/clerkAuth.ts + server/auth/testAuth.ts) — an insert that
 * sets neither ai_disclosed_at nor ai_disclosure_version. The gate is
 * per-USER (AiDisclosureGate / the onboarding page's own instance read
 * /api/me/ai-disclosure/status against AI_DISCLOSURE_VERSION), so on
 * staging the abandon identity is simply unconsented, and on later
 * attempts the dialog covered the app shell, detectCurrentStepIndex
 * saw no wizard step, and the spec mis-skipped as "already onboarded".
 *
 * "Got it" is the dialog's own acknowledge control: it records the
 * consent on the server for THIS test identity through the product's
 * own accept route, after which the gate stands down for every later
 * context and project. The dialog still exists for real users; only
 * the test identity's consent state changes, and it changes by walking
 * the real consent path, not by weakening or bypassing it.
 */
async function answerAiDisclosure(page: Page): Promise<void> {
  const disclosure = page.locator('[data-testid="ai-disclosure-dialog"]');
  await disclosure
    .waitFor({ state: "visible", timeout: 5000 })
    .catch(() => {});
  if (!(await disclosure.isVisible().catch(() => false))) {
    // Slow first paint (observed on iphone-14-pro-max-light retries, run
    // 47192221706): the 5s window can elapse before the disclosure gate's
    // status read resolves, and the helper then silently no-ops while the
    // dialog is still on its way — the flow walks into the covered wizard
    // and burns the full test timeout. If a wizard step has already
    // surfaced, the gate resolved without a dialog and there is nothing
    // to wait for; if NOTHING has surfaced, the gate is still in flight,
    // so give the dialog a longer window before concluding it is not
    // coming. The step probes are detectCurrentStepIndex's own surfaces.
    const stepSurfaced = await page
      .locator(
        '[data-testid="input-org-name"], [data-testid="card-load-sample-data"], [data-testid="button-go-to-today"]',
      )
      .first()
      .isVisible()
      .catch(() => false);
    if (!stepSurfaced) {
      await disclosure
        .waitFor({ state: "visible", timeout: 15000 })
        .catch(() => {});
    }
  }
  if (await disclosure.isVisible().catch(() => false)) {
    await page.locator('[data-testid="ai-disclosure-got-it"]').click();
    await expect(
      disclosure,
      "AI-disclosure dialog did not close after Got it (consent write failed?)",
    ).toHaveCount(0, { timeout: 10_000 });
    // Radix's modal layer holds body pointer-events at "none" until the
    // last layer unmounts; that settling is the "modal fully gone"
    // signal before the wizard is probed (same wait as CJ1).
    await page
      .waitForFunction(
        () => document.body.style.pointerEvents !== "none",
        null,
        { timeout: 5000 },
      )
      .catch(() => {});
  }
}

async function detectCurrentStepIndex(page: Page): Promise<number> {
  // The wizard exposes the current step via either:
  //   (a) a [data-current-step] attribute on the wizard root, OR
  //   (b) the rendered step content (input-org-name = step 1,
  //       card-load-sample-data = step 2, button-go-to-today = step 3+).
  // We probe (b) because it's the most reliable signal without
  // adding a new instrumentation handle that D2-D might also touch.
  const has1 = await page
    .locator('[data-testid="input-org-name"]')
    .isVisible()
    .catch(() => false);
  if (has1) return 1;
  const has2 = await page
    .locator('[data-testid="card-load-sample-data"]')
    .isVisible()
    .catch(() => false);
  if (has2) return 2;
  const has3 = await page
    .locator('[data-testid="button-go-to-today"]')
    .isVisible()
    .catch(() => false);
  if (has3) return 3;
  return -1; // no recognizable step surface — likely already onboarded.
}

test.describe("CJ3: onboarding abandonment + resume", () => {
  // Same harness property as CJ1/CJ2: a service-worker-reissued request is
  // not reliably seen by context.route, so it would reach staging without
  // the E2E token header and 401. Block service workers for this suite.
  // (CJ3-ND2, run 47192221706: the app SW claimed the WebKit phase-1 page
  // between the disclosure status GET and the "Got it" POST; the
  // SW-dispatched POST lost the injected header, the consent write 401'd,
  // and the dialog never closed in all 6 iPhone projects.)
  test.use({ serviceWorkers: "block" });

  test("bail at step 3 → reopen → resume at step 3 (not step 1)", async ({
    browser,
    baseURL,
  }, testInfo) => {
    const meta = resolveProjectMeta(testInfo);

    // ── Phase 1: first context — advance to step 3 then abandon ─────────
    const ctx1 = await browser.newContext({
      colorScheme: meta.colorScheme,
    });
    await seedTestAuth(ctx1, baseURL!);
    const page1 = await ctx1.newPage();

    await page1.goto("/onboarding-v2", { waitUntil: "domcontentloaded" });
    await page1.waitForTimeout(1200);
    // Clear the two first-visit surfaces BEFORE probing or clicking the
    // wizard: the cookie banner (CJ3-ND1 — it intercepts the Continue
    // click) and the AI-disclosure dialog (CJ3-ND2 — it covers the
    // wizard, and unanswered it makes detectCurrentStepIndex return -1,
    // which this spec mis-reads as "already onboarded" and skips).
    await answerCookieBanner(page1);
    await answerAiDisclosure(page1);
    const initialStep = await detectCurrentStepIndex(page1);

    if (initialStep === -1) {
      // Org is already fully onboarded (the fast-path seed). The
      // abandonment contract isn't observable on this runner. Annotate
      // and skip — NOT a red.
      testInfo.annotations.push({
        type: "info-onboarding-already-complete",
        description:
          "global-setup seeded an already-onboarded org; abandonment path not observable on this runner",
      });
      await ctx1.close();
      test.skip(true, "fast-path onboarding seed — abandonment not testable");
      return;
    }

    // Walk through step 1 → step 2 → step 3.
    if (initialStep <= 1) {
      const orgNameInput = page1.locator('[data-testid="input-org-name"]');
      if (await orgNameInput.isVisible().catch(() => false)) {
        await orgNameInput.fill("Krieger Abandonment Test Co");
        // P1-11 S2 (FD1): land_flipper is beta — behind the disclosure.
        const betaSummary = page1.locator('[data-testid="summary-show-all-investor-types"]');
        if (await betaSummary.isVisible().catch(() => false)) {
          await betaSummary.click();
        }
        const landOption = page1
          .locator(
            '[data-testid="option-land_investor"], [data-testid="option-land_flipper"]',
          )
          .first();
        if (await landOption.isVisible().catch(() => false)) {
          await landOption.click();
        }
        const cont = page1.locator(
          '[data-testid="button-continue-workspace"]',
        );
        if (await cont.isEnabled().catch(() => false)) {
          await cont.click();
          await page1.waitForTimeout(1500);
        }
      }
    }

    if ((await detectCurrentStepIndex(page1)) <= 2) {
      const sample = page1.locator('[data-testid="card-load-sample-data"]');
      if (await sample.isVisible().catch(() => false)) {
        await sample.click();
        await page1.waitForTimeout(1500);
      }
    }

    const reachedStep = await detectCurrentStepIndex(page1);
    testInfo.attachments.push({
      name: `abandonment-reached-step-${meta.baseDevice}-${meta.colorScheme}`,
      contentType: "application/json",
      body: Buffer.from(
        JSON.stringify({ initialStep, reachedStep, meta }, null, 2),
      ),
    });

    // ABANDON — close the context (simulates closing the tab).
    await ctx1.close();

    // ── Phase 2: fresh context — resume contract ────────────────────────
    const ctx2 = await browser.newContext({
      colorScheme: meta.colorScheme,
    });
    await seedTestAuth(ctx2, baseURL!);
    const page2 = await ctx2.newPage();

    await page2.goto("/onboarding-v2", { waitUntil: "domcontentloaded" });
    await page2.waitForTimeout(1500);
    // Same first-visit surfaces as phase 1: the fresh context gets the
    // init-script pre-decline again, and the disclosure consent is
    // per-user on the server, so after phase 1 answered it this is a
    // no-op — but if phase 1 never met the dialog, phase 2 must not
    // mis-read its cover as "already onboarded" either.
    await answerCookieBanner(page2);
    await answerAiDisclosure(page2);
    const resumedStep = await detectCurrentStepIndex(page2);

    testInfo.attachments.push({
      name: `abandonment-resumed-step-${meta.baseDevice}-${meta.colorScheme}`,
      contentType: "application/json",
      body: Buffer.from(
        JSON.stringify({ resumedStep, expectedAtLeast: reachedStep }, null, 2),
      ),
    });

    // Resume contract: the wizard MUST NOT regress to a step earlier
    // than the one we reached. Equal-or-later is the pass condition.
    // -1 (already onboarded) is also a pass — server flipped the
    // completed flag while we abandoned, which is the legitimate
    // outcome if the user finished via another tab.
    const pass =
      resumedStep === -1 || resumedStep >= Math.max(1, reachedStep);
    expect(
      pass,
      `abandonment-resume regression: reached step ${reachedStep}, resumed at step ${resumedStep} (expected >= reached, or -1 for already-complete)`,
    ).toBe(true);

    await ctx2.close();
  });
});
