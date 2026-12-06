// @vitest-environment jsdom
/**
 * The destructive toast used to render at `top-0` / `sm:top-4`, on top of the
 * page top bar (search, notifications, switchers) at every width. The viewport
 * now anchors BELOW the bar: safe-area inset + the bar's height.
 *
 * What this proves (DOM + source, no layout engine): the rendered viewport
 * carries a top offset built from the safe-area inset AND the bar height
 * variable, the bar's own height reads the same variable, the offline-banner
 * shift is mirrored, and the viewport stays a labelled, keyboard-reachable,
 * announced region.
 * What it does NOT prove: pixel overlap. That was measured separately with
 * Playwright bounding boxes against the real PageTopbar + Toaster (1440 and
 * 390 wide) — see the PR body. jsdom has no layout, so a test here cannot.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import fs from "node:fs";
import path from "node:path";
import { Toast, ToastProvider, ToastTitle, ToastViewport } from "../../client/src/components/ui/toast";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const ROOT = path.resolve(__dirname, "../..");
const src = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function mountToast() {
  act(() => {
    root.render(
      <ToastProvider>
        <Toast variant="destructive" open>
          <ToastTitle>Request failed</ToastTitle>
        </Toast>
        <ToastViewport aria-label="Notifications" />
      </ToastProvider>,
    );
  });
  const viewport = document.querySelector<HTMLElement>("[data-toast-viewport]");
  if (!viewport) throw new Error("toast viewport not rendered");
  return viewport;
}

describe("toast viewport sits below the top bar", () => {
  it("is not pinned to the top edge at any breakpoint", () => {
    const classes = mountToast().className.split(/\s+/);
    // The old placement. Any of these puts the viewport over the bar.
    expect(classes).not.toContain("top-0");
    expect(classes).not.toContain("sm:top-4");
    expect(classes.filter((c) => /^(sm:|md:|lg:)?top-/.test(c) && !c.includes("topbar-h"))).toEqual([]);
  });

  it("offsets by the safe-area inset PLUS the bar height", () => {
    const classes = mountToast().className.split(/\s+/);
    const top = classes.find((c) => c.startsWith("top-[calc("));
    expect(top, "viewport needs a calc() top offset").toBeDefined();
    expect(top).toContain("env(safe-area-inset-top");
    expect(top).toContain("var(--topbar-h");
    // and the box can never outgrow what is left under the bar
    expect(classes.some((c) => c.startsWith("max-h-[calc(100dvh-") && c.includes("--topbar-h"))).toBe(true);
  });

  it("respects the left/right safe-area insets", () => {
    const cls = mountToast().className;
    expect(cls).toContain("env(safe-area-inset-right");
    expect(cls).toContain("env(safe-area-inset-left");
  });

  it("stays a labelled region that is keyboard reachable and announces failures", async () => {
    const viewport = mountToast();
    // Radix mounts the announcement a couple of animation frames later.
    await act(async () => {
      await new Promise((r) => setTimeout(r, 100));
    });
    expect(viewport.getAttribute("aria-label")).toBe("Notifications");
    // Radix wraps the list in a role=region branch (F8 jumps focus to it).
    const region = document.querySelector('[role="region"]');
    expect(region?.getAttribute("aria-label")).toMatch(/^Notifications/);
    // A destructive toast is announced assertively to screen readers.
    const live = document.querySelector('[role="status"][aria-live="assertive"]');
    expect(live?.textContent).toContain("Request failed");
  });
});

describe("one source of truth for the bar height", () => {
  it("the top bar's own height reads --topbar-h, and index.css defines it", () => {
    const bar = stripComments(src("client/src/components/page-topbar.tsx"));
    expect(bar).toMatch(/data-page-topbar[\s\S]{0,1500}h-\[var\(--topbar-h,3\.5rem\)\]/);
    expect(bar).not.toMatch(/\bh-14\b/);
    const css = stripComments(src("client/src/index.css"));
    expect(css).toMatch(/--topbar-h:\s*3\.5rem/);
  });

  it("the offline banner pushes the toast viewport exactly as far as the bar", () => {
    const css = src("client/src/index.css");
    const bar = css.match(/body\[data-offline-banner="true"\]\s*\[data-page-topbar\]\s*\{\s*top:\s*([\d.]+rem)/);
    const toast = css.match(/body\[data-offline-banner="true"\]\s*\[data-toast-viewport\]\s*\{\s*top:[^;]*\+\s*([\d.]+rem)\)/);
    expect(bar?.[1], "topbar offline shift").toBeDefined();
    expect(toast?.[1], "toast offline shift").toBe(bar?.[1]);
  });
});
