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
 *
 * CJ2-ND3 (2026-12-10) — fixture basis, corrected. The premise above
 * predates P-13: the onboarding capture step (PaxContextStep) was
 * deleted 2026-06-20 and capture now happens only via Settings → Pax
 * Personalization. This spec's shared identity therefore carries its
 * captured context as fixture state on staging: a pax_user_context row
 * (vertical land_investing, experience intermediate, focus
 * "Texas Hill Country") for the E2E user. The fixture org must also be
 * able to FUND a turn (a credit balance — the free plan rides the
 * credits lane in paxTurnFunding) and stays subject to the free tier's
 * 5 ai_requests/month usage cap, which a full 18-project run exceeds
 * on its own. Diagnosis: hidden record diag-cj2-pax-probe-2026-12.md
 * (goal workspace, not in repo).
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

    // Answer the cookie-consent banner before interacting — the same
    // handling CJ1 performs on the landing (signup-to-first-value
    // .spec.ts). The banner is a first-visit surface and stays open over
    // the Pax page on small viewports, where it can cover the composer.
    // (It is no longer answered for the SAMPLER's sake: the sampler below
    // reads only the response bubble, so banner text cannot be sampled —
    // see the sampler note. The 2026-12-05 episode, rerun 47571573623,
    // sampled the banner verbatim as the "Pax response" back when this
    // spec read document.body — issue #1100.) Decline is the
    // no-optional-cookies choice, matching CJ1.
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

    // Submit — the composer's own send button, or Enter if it is absent.
    //
    // CJ2-ND2 (run 48483497332, 2026-12-10): the previous locator
    // ('[data-testid*="send"], button[aria-label*="send" i],
    // [data-testid="button-send-message"]', .first()) resolved to a
    // SUGGESTED-PROMPT button, not the send button. PaxPage's
    // SuggestedPrompts (client/src/pages/pax.tsx) renders above the
    // composer whenever the user has no conversations — always true for
    // this suite's fixture identity — and its buttons carry
    // aria-label="Send to Pax: ...", which matches the aria-label branch
    // and precedes the send button in DOM order. Clicking one rewrites
    // the composer with the suggestion text (its own auto-submit looks
    // for a form submit button the composer does not have), so the probe
    // was overwritten and NOTHING was ever sent: zero requests reached
    // the server (no conversation, no message, no AI call in the staging
    // DB for the run window) and the sampler below polled a response
    // bubble that could never exist. The failure stayed invisible while
    // the pre-hardening sampler measured document.body length, which
    // page chrome alone satisfies. Target the send button by its exact
    // testid — the same cure shape as CJ2-ND1 above.
    const sendBtn = page.locator('[data-testid="button-send-message"]');
    if (await sendBtn.isVisible().catch(() => false)) {
      await sendBtn.click();
    } else {
      await page.keyboard.press("Enter");
    }

    // ── Sampler (hardened — response-scoped, settle-gated) ─────────────
    // The sample is read ONLY from the assistant's response bubble inside
    // [data-testid="pax-conversation"] — never from document.body. Page
    // chrome (nav, trial banner), the cookie-consent banner, suggested
    // prompts, the composer and the disclosure rail all live outside that
    // bubble, so none of their text can become the sample BY CONSTRUCTION
    // — there is no post-hoc filtering to defeat.
    //
    // Two episodes drove this, both with the Pax surface intact on the
    // page while the sampler read the wrong text:
    //   · 2026-12-05 (issue #1100, rerun 47571573623): the sample was the
    //     cookie-consent banner verbatim. Cure #1103 answered the banner
    //     before sampling — a filter layered on a body-wide read.
    //   · Run 47971831531 (hidden record diag-cj-47971831531-2026-12.md):
    //     the sample was page chrome ("Skip to content / Try Starter or
    //     Pro free for 14 days…") and, on retry, the banner again. The
    //     old "Pax replied" poll measured body length past the probe —
    //     chrome alone exceeds 60 chars, so it fired before Pax had
    //     rendered anything and the token check ran against a page whose
    //     response did not exist yet.
    //
    // DOM contract (client/src/pages/command-center.tsx, mounted by
    // client/src/pages/pax.tsx inside [data-testid="pax-conversation"]):
    // every message renders as [data-testid="message-<id>"] in
    // chronological order; the in-flight reply renders separately as
    // [data-testid="message-streaming"] and is only promoted into the
    // message list when the stream completes. The response to our probe
    // is therefore the first message bubble AFTER the bubble carrying
    // the probe text.
    const readPaxResponse = async (): Promise<{
      streaming: boolean;
      text: string;
    }> =>
      page.evaluate((probeText) => {
        const container = document.querySelector(
          '[data-testid="pax-conversation"]',
        );
        if (!container) return { streaming: false, text: "" };
        const streaming =
          container.querySelector('[data-testid="message-streaming"]') !==
          null;
        const bubbles = Array.from(
          container.querySelectorAll('[data-testid^="message-"]'),
        ).filter(
          (el) => el.getAttribute("data-testid") !== "message-streaming",
        );
        // The user's just-sent probe is the LAST bubble containing it —
        // an older identical message in the history must not anchor us.
        let probeIdx = -1;
        bubbles.forEach((el, i) => {
          if ((el.textContent || "").includes(probeText)) probeIdx = i;
        });
        if (probeIdx < 0) return { streaming, text: "" };
        const responseEl = bubbles[probeIdx + 1] as HTMLElement | undefined;
        return {
          streaming,
          text: responseEl
            ? responseEl.innerText || responseEl.textContent || ""
            : "",
        };
      }, probe);

    // Wait for the response to be PRESENT: the bubble after the probe
    // bubble carrying real content. Unlike the old body-length poll,
    // this cannot pass on chrome — it reads only that bubble.
    await expect
      .poll(async () => (await readPaxResponse()).text.trim().length, {
        message:
          "Pax response bubble never populated for the personalization probe in 60s",
        timeout: 60_000,
        intervals: [1000, 2000, 3000],
      })
      .toBeGreaterThan(20);

    // Wait for the response to SETTLE before sampling: the streaming
    // bubble is gone AND the response text is byte-stable across two
    // consecutive reads, so a mid-stream partial answer is never what
    // the token assertion runs against.
    let previousText = "";
    await expect
      .poll(
        async () => {
          const { streaming, text } = await readPaxResponse();
          const settled = !streaming && text.length > 0 && text === previousText;
          previousText = text;
          return settled;
        },
        {
          message:
            "Pax response did not settle (stream finished, text stable) in 60s",
          timeout: 60_000,
          intervals: [1500],
        },
      )
      .toBe(true);

    const { text: responseText } = await readPaxResponse();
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
