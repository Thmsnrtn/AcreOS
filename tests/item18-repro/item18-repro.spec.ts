/**
 * Item-18 reproduction instrument — flake-items-18-19-diagnosis-2026-12.md §4.5.
 *
 * NOT a product test. A diagnostic that runs the J1 door segment
 * (today → maps → deals, the incident's exact transition) under the
 * diagnosis's deterministic conditions, instrumented to NAME which of
 * the three self-reload paths in client/src/main.tsx fires:
 *   path 1 — chunk-failure self-heal (client/src/lib/chunkReload.ts;
 *            sets sessionStorage "acreos:chunk-reloaded-at")
 *   path 2 — service-worker controllerchange reload (first-install
 *            guarded only)
 *   path 3 — version-check reload (no navigation awareness)
 *
 * Modes (REPRO_MODE env):
 *   baseline          — /deals document held ~3s; nothing else touched.
 *                       (§4.5 step 4: "unmodified under the
 *                       delayed-document condition".)
 *   forced            — baseline + the /maps page's lazy chunk held,
 *                       then ABORTED 0.5s into the pending /deals goto,
 *                       so a dynamic import rejects on the still-current
 *                       /maps document while the goto is pre-commit.
 *   killswitch-sw     — forced + /sw.js aborted (no SW registration,
 *                       so no controllerchange can fire).
 *   killswitch-version— forced + /api/version stubbed to the app's own
 *                       live response (guaranteed SHA match, so the
 *                       version-check can never see a mismatch).
 *
 * Verdict rule (§4.5): the repro is deterministic if the interruption
 * reproduces in ≥50% of TRIGGERED forced runs and drops to 0 under the
 * identified path's kill-switch variant.
 *
 * Per-iteration accounting is honest: an iteration whose lazy chunk
 * never presented itself to hold is "untriggered" and is reported
 * separately — it is evidence about the instrument, not about the app.
 */

import { test, expect, devices, type BrowserContext, type Page, type Route } from "@playwright/test";
import fs from "node:fs";

const BASE = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:5000";
const MODE = process.env.REPRO_MODE ?? "baseline";
const N = Number(process.env.REPRO_N ?? "20");
const OUT = process.env.REPRO_OUT ?? "";
const SETTLE_MS = 800; // POST_NAV_SETTLE_MS in the J1 spec
const DOC_HOLD_MS = 3_000;
const CHUNK_ABORT_AFTER_GOTO_MS = 500;

interface IterationResult {
  i: number;
  mode: string;
  triggered: boolean;
  interrupted: boolean;
  gotoError: string | null;
  finalUrl: string;
  chunkKeyAt: string | null;
  reloadCalls: Array<{ t: number; stack: string }>;
  reloadWrapError: string | null;
  frameNavs: string[];
  pageErrors: string[];
  swController: boolean | null;
}

async function seedSession(context: BrowserContext): Promise<void> {
  const { hostname } = new URL(BASE);
  await context.addCookies([
    { name: "__session", value: "e2e-customer-surface-journey", domain: hostname, path: "/" },
  ]);
}

async function instrument(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __repro: {
        chunkKeyAt: string | null;
        reloadCalls: Array<{ t: number; stack: string }>;
        reloadWrapError: string | null;
      };
    };
    w.__repro = { chunkKeyAt: null, reloadCalls: [], reloadWrapError: null };
    try {
      localStorage.setItem("acreos_cookie_consent", "declined");
    } catch {
      /* banner may show; the segment does not click */
    }
    // Best-effort reload wrapper: record caller stacks. Some engines
    // refuse to patch Location.prototype — that refusal is recorded,
    // and the sessionStorage chunk-key + framenavigated stamps still
    // name path 1 on their own.
    try {
      const proto = Object.getPrototypeOf(window.location) as Location;
      const orig = proto.reload;
      proto.reload = function (this: Location) {
        w.__repro.reloadCalls.push({
          t: performance.now(),
          stack: String(new Error().stack ?? ""),
        });
        return orig.call(this);
      };
    } catch (err) {
      w.__repro.reloadWrapError = String(err);
    }
    const timer = setInterval(() => {
      try {
        const v = sessionStorage.getItem("acreos:chunk-reloaded-at");
        if (v && !w.__repro.chunkKeyAt) {
          w.__repro.chunkKeyAt = v;
        }
      } catch {
        /* storage unavailable */
      }
    }, 200);
    window.addEventListener("pagehide", () => clearInterval(timer));
  });
}

async function runIteration(
  context: BrowserContext,
  i: number,
  versionStubBody: string | null,
): Promise<IterationResult> {
  const page = await context.newPage();
  await instrument(page);

  const frameNavs: string[] = [];
  const pageErrors: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) frameNavs.push(frame.url());
  });
  page.on("pageerror", (err) => pageErrors.push(err.message || String(err)));

  let mapsLoadedAt = 0;
  let chunkRoute: Route | null = null;
  // No-op initializer, NOT null: a null-initialized let whose only
  // real assignment happens inside a route-handler closure narrows
  // to `never` at the call site under tsc control-flow analysis
  // (TS2349 — the exact diagnostic this file's first CI typecheck
  // produced, reproduced locally before this fix). A function
  // initializer keeps the call site callable; before the handler
  // arms it, calling it is a correct no-op.
  let releaseChunk: (action: "abort" | "continue") => void = () => undefined;
  let triggered = false;

  // Kill-switch (path 2): no service worker ever registers.
  if (MODE === "killswitch-sw") {
    await context.route("**/sw.js", (route) => route.abort("failed"));
  }
  // Kill-switch (path 3): /api/version always answers with the app's
  // own live response — a mismatch is impossible.
  if (MODE === "killswitch-version" && versionStubBody) {
    await context.route("**/api/version", (route) =>
      route.fulfill({ status: 200, contentType: "application/json", body: versionStubBody }),
    );
  }
  // Hold the /deals DOCUMENT so the goto is provably pending while the
  // /maps document is still current (§4.5 step 1).
  await context.route("**/deals", async (route) => {
    const req = route.request();
    if (req.resourceType() === "document" && new URL(req.url()).pathname === "/deals") {
      await new Promise((r) => setTimeout(r, DOC_HOLD_MS));
    }
    await route.continue();
  });
  // Hold the /maps page's lazy chunk (§4.5 step 2): the first script
  // request that starts >300ms after the /maps document response — the
  // dynamic-import window. The spec body decides its fate.
  if (MODE !== "baseline") {
    await context.route("**/assets/**", async (route) => {
      const req = route.request();
      if (
        !chunkRoute &&
        mapsLoadedAt > 0 &&
        Date.now() - mapsLoadedAt > 300 &&
        req.resourceType() === "script"
      ) {
        chunkRoute = route;
        triggered = true;
        const action = await new Promise<"abort" | "continue">((resolve) => {
          releaseChunk = resolve;
        });
        if (action === "abort") {
          await route.abort("failed").catch(() => undefined);
        } else {
          await route.continue().catch(() => undefined);
        }
        return;
      }
      await route.continue();
    });
  }

  const result: IterationResult = {
    i,
    mode: MODE,
    triggered: false,
    interrupted: false,
    gotoError: null,
    finalUrl: "",
    chunkKeyAt: null,
    reloadCalls: [],
    reloadWrapError: null,
    frameNavs,
    pageErrors,
    swController: null,
  };

  try {
    await page.goto(`${BASE}/today`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForTimeout(SETTLE_MS);

    const mapsResponse = page
      .waitForResponse((r) => new URL(r.url()).pathname === "/maps", { timeout: 60_000 })
      .then(() => {
        mapsLoadedAt = Date.now();
      })
      .catch(() => undefined);
    await page.goto(`${BASE}/maps`, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await mapsResponse;
    if (mapsLoadedAt === 0) mapsLoadedAt = Date.now();
    await page.waitForTimeout(SETTLE_MS);

    result.swController = await page
      .evaluate(() => Boolean(navigator.serviceWorker?.controller))
      .catch(() => null);

    // Issue the /deals goto WITHOUT awaiting it — it stays pending
    // under the document hold. Then decide the held chunk's fate.
    const gotoPromise = page.goto(`${BASE}/deals`, {
      waitUntil: "domcontentloaded",
      timeout: 60_000,
    });
    const gotoOutcome = gotoPromise.then(
      () => ({ error: null as string | null }),
      (err: unknown) => ({ error: String(err) }),
    );
    await page.waitForTimeout(CHUNK_ABORT_AFTER_GOTO_MS);
    releaseChunk("abort");
    const outcome = await gotoOutcome;
    result.gotoError = outcome.error;
    result.interrupted = Boolean(
      outcome.error && /interrupted by another navigation/.test(outcome.error),
    );
    await page.waitForTimeout(1_000);
    result.finalUrl = page.url();
  } catch (err) {
    result.gotoError = `iteration failure: ${String(err)}`;
  } finally {
    result.triggered = triggered;
    const repro = await page
      .evaluate(() => {
        const w = window as unknown as {
          __repro?: {
            chunkKeyAt: string | null;
            reloadCalls: Array<{ t: number; stack: string }>;
            reloadWrapError: string | null;
          };
        };
        return w.__repro ?? null;
      })
      .catch(() => null);
    if (repro) {
      result.chunkKeyAt = repro.chunkKeyAt;
      result.reloadCalls = repro.reloadCalls;
      result.reloadWrapError = repro.reloadWrapError;
    }
    await page.close().catch(() => undefined);
  }
  return result;
}

test(`Item-18 repro — mode=${MODE} N=${N}`, async ({ browser }) => {
  test.setTimeout(0);
  // For the version kill-switch, capture the app's own /api/version
  // body first so the stub is a guaranteed match.
  let versionStubBody: string | null = null;
  if (MODE === "killswitch-version") {
    const res = await fetch(`${BASE}/api/version`);
    versionStubBody = await res.text();
  }

  const results: IterationResult[] = [];
  for (let i = 1; i <= N; i++) {
    // browser.newContext() does NOT inherit the project's device
    // descriptor — pass the iPhone 14 (WebKit) descriptor explicitly,
    // or the instrument would silently run on desktop Chromium and
    // measure nothing.
    const context = await browser.newContext({ ...devices["iPhone 14"], baseURL: BASE });
    await seedSession(context);
    const r = await runIteration(context, i, versionStubBody);
    results.push(r);
    console.log(
      `REPRO[${MODE}] ${i}/${N}: triggered=${r.triggered} interrupted=${r.interrupted} ` +
        `chunkKey=${r.chunkKeyAt ? "SET" : "-"} reloads=${r.reloadCalls.length} final=${r.finalUrl}`,
    );
    await context.close().catch(() => undefined);
  }

  const triggeredRuns = results.filter((r) => r.triggered);
  const interruptedRuns = results.filter((r) => r.interrupted);
  const summary = {
    mode: MODE,
    n: results.length,
    triggered: MODE === "baseline" ? results.length : triggeredRuns.length,
    interrupted: interruptedRuns.length,
    interruptedAmongTriggered:
      MODE === "baseline" ? interruptedRuns.length : interruptedRuns.filter((r) => r.triggered).length,
    chunkKeySetCount: results.filter((r) => r.chunkKeyAt).length,
    reloadCallCount: results.reduce((acc, r) => acc + r.reloadCalls.length, 0),
  };
  console.log(`REPRO_SUMMARY ${JSON.stringify(summary)}`);
  if (OUT) {
    fs.writeFileSync(OUT, JSON.stringify({ summary, results }, null, 2));
  }
  // The instrument reports; it does not gate. The verdict is drawn from
  // REPRO_SUMMARY under the §4.5 rule by the seat's record.
  expect(results.length).toBe(N);
});
