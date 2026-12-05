/**
 * First-run chrome: nothing competes with the onboarding wizard.
 *
 * While the person is on the onboarding surface the shell mounts no Pax rail,
 * team chat, bottom nav (which hosts the quick-add "+"), install prompt or
 * banner stack — decided by ONE function (lib/app-chrome.ts) that App.tsx
 * consults for each of them. The first-load notices are sequenced: the
 * required AI disclosure first, the cookie banner after it.
 *
 * Population law: the list of chrome elements is enumerated here AND checked
 * against every component tag in AppContent's return, so a new floating
 * element mounted without consulting the rule — or without being declared
 * exempt with a reason — fails.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stripComments } from "../helpers/stripComments";
import {
  APP_CHROME_KEYS,
  appChromeVisibility,
  INSTALL_PROMPT_DELAY_MS,
  isOnboardingSurface,
} from "../../client/src/lib/app-chrome";

const read = (rel: string) => stripComments(readFileSync(join(__dirname, "..", "..", rel), "utf8"));
const app = read("client/src/App.tsx");

/** Every persistent/floating/banner element of the shell, and the key that gates it. */
const CHROME_MOUNTS = [
  { key: "banners", tag: "NotificationStack" },
  { key: "bottomNav", tag: "MobileBottomNav" },
  { key: "teamChat", tag: "TeamChatDock" },
  { key: "paxRail", tag: "PaxCopilotRail" },
  { key: "installPrompt", tag: "PWAInstallPrompt" },
] as const;

/** Tags in the shell that are NOT first-run chrome, each with the reason. */
const NOT_CHROME: Record<string, string> = {
  TrialBanner: "child of the gated NotificationStack",
  EarlyAccessBanner: "child of the gated NotificationStack",
  PageWrapper: "page container",
  Router: "the routes themselves",
  Suspense: "wrapper",
  CommandPalette: "keyboard-invoked overlay, renders nothing until opened",
  NewItemMenu: "event-invoked sheet, renders nothing until opened",
  BetaActivationDetector: "headless detector",
  DynamicIsland: "transient status pill driven by in-flight work (e.g. saving), not a standing element",
  NotificationBanner: "transient, event-driven toast-like banner",
  AiDisclosureGate: "the required consent dialog itself; ordering is handled in the cookie banner",
  NpsDialog: "dialog opened by a server trigger, never on first load",
};

function appContentReturn(): string {
  const a = app.indexOf("function AppContent()");
  const b = app.indexOf("function LocationAwareErrorBoundary");
  expect(a).toBeGreaterThan(0);
  expect(b).toBeGreaterThan(a);
  const body = app.slice(a, b);
  const r = body.indexOf("return (");
  expect(r).toBeGreaterThan(0);
  return body.slice(r);
}

describe("the one onboarding-surface rule", () => {
  it("recognises the onboarding surface exactly", () => {
    expect(isOnboardingSurface("/onboarding-v2")).toBe(true);
    expect(isOnboardingSurface("/onboarding-v2/anything")).toBe(true);
    expect(isOnboardingSurface("/onboarding-v2x")).toBe(false);
    expect(isOnboardingSurface("/")).toBe(false);
  });

  it("turns every chrome element off on the onboarding surface", () => {
    expect(APP_CHROME_KEYS.length).toBeGreaterThanOrEqual(5);
    for (const loc of ["/onboarding-v2", "/onboarding-v2/step"]) {
      const v = appChromeVisibility(loc);
      for (const k of APP_CHROME_KEYS) expect(v[k], `${k} at ${loc}`).toBe(false);
    }
  });

  it("does not hide the five doors anywhere else", () => {
    for (const loc of ["/", "/maps", "/deals", "/finance", "/pax", "/settings", "/inbox"]) {
      expect(appChromeVisibility(loc).bottomNav, loc).toBe(true);
    }
  });

  it("keeps the pre-existing route rules", () => {
    expect(appChromeVisibility("/founder").bottomNav).toBe(false);
    expect(appChromeVisibility("/ai").paxRail).toBe(false);
    expect(appChromeVisibility("/inbox").teamChat).toBe(false);
    expect(appChromeVisibility("/maps").paxRail).toBe(true);
    expect(appChromeVisibility("/maps").teamChat).toBe(true);
  });
});

describe("App.tsx consults the rule for every chrome element", () => {
  const ret = appContentReturn();

  it.each(CHROME_MOUNTS)("$tag is mounted behind chrome.$key", ({ key, tag }) => {
    expect(APP_CHROME_KEYS).toContain(key);
    const re = new RegExp(`chrome\\.${key}\\s*&&\\s*\\(?\\s*(?:<Suspense[^>]*>\\s*)?<${tag}\\b`, "g");
    expect(ret.match(re)?.length ?? 0, `${tag} must sit behind chrome.${key}`).toBe(1);
  });

  it("every gate key has a mount in the list (no orphan keys)", () => {
    expect(CHROME_MOUNTS.map((m) => m.key).sort()).toEqual([...APP_CHROME_KEYS].sort());
  });

  it("every component tag in the shell is either gated chrome or declared exempt", () => {
    const tags = new Set([...ret.matchAll(/<([A-Z][A-Za-z0-9.]*)\b/g)].map((m) => m[1]));
    expect(tags.size).toBeGreaterThan(10); // vacuity: the parse found the shell
    const known = new Set([...CHROME_MOUNTS.map((m) => m.tag), ...Object.keys(NOT_CHROME)]);
    const unknown = [...tags].filter((t) => !known.has(t));
    expect(unknown, `Unlisted shell element(s): ${unknown.join(", ")} — gate with lib/app-chrome.ts or list in NOT_CHROME with a reason`).toEqual([]);
    // and the lists name only things that exist (a stale entry is a lie)
    for (const k of known) expect(tags.has(k), `${k} no longer mounted`).toBe(true);
  });

  it("no per-component path check decides the chrome any more", () => {
    expect(ret).not.toMatch(/location\.startsWith\(["']\/(founder|inbox|team-inbox|ai|onboarding)/);
  });
});

describe("first-load notices are sequenced, and the install prompt waits", () => {
  it("the cookie banner stands down while the AI disclosure is unresolved", () => {
    const src = read("client/src/components/cookie-consent-banner.tsx");
    expect(src).toContain("useAiDisclosurePending()");
    expect(src).toMatch(/if \(status !== null \|\| disclosurePending\) return null/);
    // consent semantics untouched: both choices still write the same key
    expect(src).toContain('localStorage.setItem(STORAGE_KEY, "accepted")');
    expect(src).toContain('localStorage.setItem(STORAGE_KEY, "declined")');
  });

  it("the disclosure hook reads the shared status and is true while loading or required", () => {
    const src = read("client/src/components/onboarding/AiDisclosureDialog.tsx");
    expect(src).toMatch(/return isLoading \|\| isAiDisclosureRequired\(data\)/);
    expect(src).toContain("AI_DISCLOSURE_STATUS_KEY");
  });

  it("the install prompt auto-opens only after the real-screen delay", () => {
    const src = read("client/src/components/pwa-install-prompt.tsx");
    expect(src).toContain("setTimeout(() => setShowPrompt(true), INSTALL_PROMPT_DELAY_MS)");
    expect(INSTALL_PROMPT_DELAY_MS).toBeGreaterThanOrEqual(15_000);
  });
});

describe("wizard copy", () => {
  const src = read("client/src/pages/onboarding-v2.tsx");

  it("has no Skip on the final step", () => {
    expect(src).toMatch(/currentStep !== "ready" && \(\s*<button[^>]*className="ob2-link"/);
  });

  it("the type footnote only calls Note Investor the lead type when it is selected", () => {
    expect(src).toContain('businessType === "note_investor" ? "Note Investor is the lead type. " : ""');
    expect(src).not.toMatch(/>\s*Note Investor is the lead type\./);
  });

  it("does not render an empty beta disclosure", () => {
    expect(src).toMatch(/BETA_CHOICES\.length > 0 && \(\s*<details/);
  });
});
