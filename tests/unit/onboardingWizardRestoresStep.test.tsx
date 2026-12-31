// @vitest-environment jsdom
/**
 * The onboarding wizard restores a returning user's step from the server
 * (CJ3 abandonment-resume regression, run 47192221706, 2026-12-03).
 *
 * The server always remembered where the user stopped — POST
 * /api/onboarding/complete-step advances organizations.onboarding_step and
 * GET /api/onboarding/status returns it as currentStep — but the wizard
 * never read it back: its status type didn't even declare currentStep, and
 * stepIndex started at 0 and moved only from user-action handlers. A user
 * who completed the workspace and data steps, closed the tab, and came
 * back landed on step 1 and had to redo both steps.
 *
 * Pinned here, rendered for real (the actual OnboardingV2 page, the app's
 * real QueryClient, wouter's memory location; only `fetch` is stubbed and
 * the status endpoint is deferred, same harness as
 * onboardingWizardReleasesCompletedOrg.test.tsx):
 *   - currentStep: 2 → the wizard mounts on the "ready" step, never
 *     painting step 1 and never navigating away;
 *   - currentStep beyond the wizard (the server's legacy ONBOARDING_STEPS
 *     table has 6 rows) → clamped to the ready step;
 *   - currentStep: 0 or absent → step 1, as before;
 *   - completed: true → still released to /today (the restore never
 *     resurrects a wizard for a finished org).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";

import fs from "node:fs";
import path from "node:path";

import OnboardingV2 from "../../client/src/pages/onboarding-v2";
import { queryClient } from "../../client/src/lib/queryClient";
import { AI_DISCLOSURE_VERSION } from "../../client/src/components/onboarding/AiDisclosureDialog";

// The wizard loads its per-vertical copy from the served asset
// /onboarding-verticals.json; production serves the real asset, so the
// stub serves it too (read from the committed file).
const ONBOARDING_ASSET: unknown = JSON.parse(
  fs.readFileSync(
    path.join(__dirname, "../../client/public/onboarding-verticals.json"),
    "utf8",
  ),
);

type Status = {
  completed: boolean;
  currentStep?: number;
  data?: Record<string, unknown>;
};

let container: HTMLDivElement;
let root: Root;
let statusWaiters: Array<(s: Status) => void>;
let statusFetches: number;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

beforeEach(() => {
  statusWaiters = [];
  statusFetches = 0;
  queryClient.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/api/me/ai-disclosure/status")) {
        return json({ disclosed: true, version: AI_DISCLOSURE_VERSION, at: "2026-11-01T00:00:00Z" });
      }
      if (url.includes("/api/onboarding/status")) {
        statusFetches += 1;
        return new Promise<Response>((resolve) => {
          statusWaiters.push((s) => resolve(json(s)));
        });
      }
      if (url.includes("/api/organization")) return json({ name: "Acme Land" });
      if (url.includes("/onboarding-verticals.json")) return json(ONBOARDING_ASSET);
      return json({});
    }),
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
});

// React Query notifies on a macrotask; fetch resolution + JSON parsing add a
// few more hops. Drain them.
const flush = async () => {
  for (let i = 0; i < 10; i += 1) await new Promise<void>((r) => setTimeout(r, 0));
};

async function settle(ms = 150) {
  await act(async () => {
    await new Promise<void>((r) => setTimeout(r, ms));
    await flush();
  });
}

/** Poll (bounded) until `cond` holds — fails rather than hangs. */
async function until(cond: () => boolean, what: string, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await act(async () => {
      await flush();
    });
  }
}

const disclosureSettled = () =>
  queryClient.getQueryState(["/api/me/ai-disclosure/status"])?.status === "success";

async function mountWizard() {
  const loc = memoryLocation({ path: "/onboarding-v2", record: true });
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <Router hook={loc.hook}>
          <OnboardingV2 />
        </Router>
      </QueryClientProvider>,
    );
    await flush();
  });
  await until(disclosureSettled, "AI-disclosure status to settle");
  // The cache settling is not the page re-rendering: give React real time to
  // commit the post-disclosure render before anything is asserted about it.
  await settle();
  return loc;
}

async function answerStatus(s: Status) {
  const w = statusWaiters.shift();
  if (!w) throw new Error("no /api/onboarding/status read in flight");
  await act(async () => {
    w(s);
    await flush();
  });
  await settle();
}

const step1 = () => container.querySelector('[data-testid="input-org-name"]') !== null;
const dataStep = () => container.querySelector('[data-testid="card-load-sample-data"]') !== null;
const readyStep = () => container.querySelector('[data-testid="button-finish-onboarding"]') !== null;
const wentToToday = (loc: { history?: string[] }) => (loc.history ?? []).includes("/today");

describe("onboarding-v2 — a returning user resumes at the server's step (CJ3)", () => {
  it("currentStep: 2 → mounts on the ready step; step 1 never paints, no navigation", async () => {
    const loc = await mountWizard();
    expect(statusFetches).toBe(1);
    // While the read is pending the wizard holds — no step surface at all.
    expect(step1()).toBe(false);
    expect(readyStep()).toBe(false);

    await answerStatus({ completed: false, currentStep: 2, data: {} });

    expect(readyStep()).toBe(true);
    expect(step1()).toBe(false);
    expect(dataStep()).toBe(false);
    expect(wentToToday(loc)).toBe(false);
    expect(loc.history).toEqual(["/onboarding-v2"]);
  });

  it("currentStep beyond the wizard (legacy 6-row step table) → clamped to the ready step", async () => {
    const loc = await mountWizard();
    await answerStatus({ completed: false, currentStep: 5, data: {} });

    expect(readyStep()).toBe(true);
    expect(step1()).toBe(false);
    expect(wentToToday(loc)).toBe(false);
  });

  it("currentStep: 1 → mounts on the data step", async () => {
    const loc = await mountWizard();
    await answerStatus({ completed: false, currentStep: 1, data: {} });

    expect(dataStep()).toBe(true);
    expect(step1()).toBe(false);
    expect(readyStep()).toBe(false);
    expect(wentToToday(loc)).toBe(false);
  });

  // 2026-12-31: emptying the box put the old name straight back, so it could only be typed over.
  it("the workspace name is filled in once, and can then be cleared and replaced", async () => {
    await mountWizard();
    await answerStatus({ completed: false, currentStep: 0, data: {} });
    const box = () => container.querySelector<HTMLInputElement>('[data-testid="input-org-name"]')!;
    const type = async (value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box(), value);
        box().dispatchEvent(new Event("input", { bubbles: true }));
        await flush();
      });
    };
    expect(box().value).toBe("Acme Land");
    await type("");
    expect(box().value).toBe("");
    // The company is read again in the background while the box is empty.
    await act(async () => {
      queryClient.setQueryData(["/api/organization"], { name: "Acme Land", readAgain: true });
      await flush();
    });
    expect(box().value).toBe("");
    await type("Longview");
    expect(box().value).toBe("Longview");
  });

  it("currentStep: 0 → step 1, as before (fresh signup and Settings re-run alike)", async () => {
    const loc = await mountWizard();
    await answerStatus({ completed: false, currentStep: 0, data: {} });

    expect(step1()).toBe(true);
    expect(readyStep()).toBe(false);
    expect(wentToToday(loc)).toBe(false);
  });

  it("currentStep absent → step 1, as before", async () => {
    const loc = await mountWizard();
    await answerStatus({ completed: false, data: {} });

    expect(step1()).toBe(true);
    expect(readyStep()).toBe(false);
    expect(wentToToday(loc)).toBe(false);
  });

  it("completed: true with currentStep: 2 → released to /today; the restore never resurrects the wizard", async () => {
    const loc = await mountWizard();
    await answerStatus({ completed: true, currentStep: 2, data: {} });

    expect(wentToToday(loc)).toBe(true);
    expect(step1()).toBe(false);
    expect(readyStep()).toBe(false);
  });
});
