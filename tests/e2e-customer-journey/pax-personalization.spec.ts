/**
 * KRIEGER — Customer Journey: Pax personalization contract.
 *
 * After the standard signup walk (signup-to-first-value.spec.ts) seeds a
 * user with vertical='land_investing', experience='intermediate',
 * focus='Texas Hill Country', this spec verifies Pax's response actually
 * surfaces that captured context.
 *
 * The contract:
 *   Send "Tell me what you know about my situation."
 *   The response substring must contain at least one of:
 *     - "land"           (vertical match)
 *     - "Texas"          (geographic match)
 *     - "intermediate"   (experience match)
 *   Case-insensitive. ANY single hit satisfies — the bar is "Pax has
 *   *some* memory of who you are," not exhaustive recall.
 *
 * Skip gracefully when VOYAGE_API_KEY is unset on the runner. The
 * embedding-driven memory layer requires Voyage; without it, the
 * synthetic walk would generate false reds for an env-config issue.
 */
import {
  test,
  expect,
  type Page,
  type TestInfo,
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

async function seedTestAuth(page: Page, baseURL: string): Promise<void> {
  const { hostname } = new URL(baseURL);
  await page.context().addCookies([
    {
      name: "__session",
      value: "e2e-customer-journey-pax",
      domain: hostname,
      path: "/",
    },
  ]);
  // Token-gated bypass for Fly staging — IDENTICAL to CJ1's seedTestAuth
  // (signup-to-first-value.spec.ts). The blanket E2E_TEST_AUTH bypass is
  // disabled on Fly by design, so the synthetic __session cookie alone is
  // handed to Clerk, which answers with the sign-in page: CJ2's first-ever
  // execution (run 47127603337, 2026-12-03) failed 18/18 at the composer
  // assertion on exactly that page. The X-E2E-Auth-Token header is what the
  // server actually gates on (server/auth/testAuth.ts e2eTokenAuthEnabled;
  // global Clerk middleware skip, server/routes.ts). Scoped to the target
  // origin so the secret never reaches a third party.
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

const PERSONALIZATION_TOKENS = [
  /\bland\b/i,
  /\btexas\b/i,
  /\bintermediate\b/i,
  /\bhill country\b/i,
  /\binvest(or|ing|ment)\b/i,
];

test.describe("CJ2: Pax personalization contract", () => {
  // Same harness property as CJ1: a service-worker-reissued request is not
  // reliably seen by context.route, so it would reach staging without the
  // E2E token header and 401. Block service workers for this suite.
  test.use({ serviceWorkers: "block" });

  test("Pax response references captured vertical + experience + focus", async ({
    page,
    baseURL,
  }, testInfo) => {
    // Skip gracefully when Voyage isn't available on the runner.
    test.skip(
      !process.env.VOYAGE_API_KEY,
      "VOYAGE_API_KEY unset — embedding-driven memory unavailable; skipping personalization contract",
    );

    const meta = resolveProjectMeta(testInfo);
    await page.emulateMedia({ colorScheme: meta.colorScheme });
    await seedTestAuth(page, baseURL!);

    await page.goto("/ai", { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1500);

    // Answer the cookie-consent banner before interacting or sampling —
    // the same handling CJ1 performs on the landing (signup-to-first-value
    // .spec.ts). The banner is a first-visit surface and stays open over
    // the Pax page on small viewports; this spec samples the whole body's
    // innerText, so an unanswered banner is what gets sampled as the "Pax
    // response" (CJ audit rerun 47571573623, mobile-iphone-se-dark: the
    // sampled text was verbatim the cookie banner while the Pax surface
    // itself was intact — issue #1100). Decline is the no-optional-cookies
    // choice, matching CJ1.
    const declineCookies = page.locator(
      '[data-testid="cookie-consent-decline"]',
    );
    await declineCookies
      .waitFor({ state: "visible", timeout: 5000 })
      .catch(() => {});
    if (await declineCookies.isVisible().catch(() => false)) {
      await declineCookies.click();
      await expect(
        page.locator('[data-testid="cookie-consent-banner"]'),
      ).toHaveCount(0);
    }

    // CJ2-ND1 (run 47149884146): the previous generic locator
    // ('textarea, [contenteditable="true"], [data-testid*="composer"], …')
    // resolved .first() to the composer DOCK — <div
    // data-testid="pax-composer-dock"> (client/src/components/pax/
    // pax-composer-dock.tsx), a sticky container, not an editable
    // element — so fill() failed with "Element is not an <input>,
    // <textarea>, <select> or [contenteditable]" on every project. The
    // actual editable inside the dock is the <Textarea
    // data-testid="input-message"> in client/src/pages/command-center.tsx
    // — the exact locator CJ1 (signup-to-first-value.spec.ts step 6) and
    // CJ4 (front-door-evidence.spec.ts COMPOSER) already use. Wait for it
    // the way CJ1 does: PaxPage lazy-loads behind AiChatGuard + Suspense,
    // so the fixed 1.5s settle above is not always enough on staging.
    const composer = page.locator('textarea[data-testid="input-message"]');
    await composer
      .waitFor({ state: "visible", timeout: 15000 })
      .catch(() => {});
    const composerVisible = await composer.isVisible().catch(() => false);
    expect(
      composerVisible,
      "Pax composer affordance missing — cannot test personalization",
    ).toBe(true);

    const probe = "Tell me what you know about my situation.";
    await composer.click();
    await composer.fill(probe);

    // Submit — Enter key OR a send button if available.
    const sendBtn = page
      .locator(
        '[data-testid*="send"], button[aria-label*="send" i], [data-testid="button-send-message"]',
      )
      .first();
    if (await sendBtn.isVisible().catch(() => false)) {
      await sendBtn.click();
    } else {
      await page.keyboard.press("Enter");
    }

    // Wait for a response message to appear. Pax responses generally
    // surface as a new message element with role="assistant" or as a
    // [data-testid*="message"] / [data-role*="assistant"] node.
    // We poll for the body to contain text we did NOT type.
    await expect
      .poll(
        async () => {
          const body = await page.evaluate(
            () => document.body?.innerText || "",
          );
          // Look for content past our probe message — strip the probe,
          // see what remains. Any 60+ chars of additional content
          // counts as "Pax replied."
          const stripped = body.replace(new RegExp(probe, "i"), "").trim();
          return stripped.length;
        },
        {
          message: "Pax did not respond to personalization probe in 30s",
          timeout: 30_000,
          intervals: [1000, 2000, 3000],
        },
      )
      .toBeGreaterThan(60);

    const responseText = await page.evaluate(
      () => document.body?.innerText || "",
    );
    const responseLower = responseText.toLowerCase();
    const hits = PERSONALIZATION_TOKENS.filter((re) =>
      re.test(responseLower),
    );

    testInfo.attachments.push({
      name: `pax-personalization-${meta.baseDevice}-${meta.colorScheme}`,
      contentType: "application/json",
      body: Buffer.from(
        JSON.stringify(
          {
            meta,
            probe,
            hitsCount: hits.length,
            hitsPatterns: hits.map((re) => re.source),
            responseSample: responseText.slice(0, 600),
          },
          null,
          2,
        ),
      ),
    });

    expect(
      hits.length,
      `Pax response surfaced ZERO personalization tokens (expected ≥1 of: land/texas/intermediate/hill country/invest*) — response sample: "${responseText.slice(0, 240)}"`,
    ).toBeGreaterThan(0);
  });
});
