// @vitest-environment jsdom
/**
 * What a customer sees of the full-Pro trial (founder ruling 16): the banner
 * with the real days left, what happens at the end, keys and messages that
 * outlive the trial, and public copy that is now true. Real components; only
 * the network edge is faked.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { readFileSync } from "node:fs";
import path from "node:path";
import { TrialBanner } from "../../client/src/components/trial-banner";
import { SeatBillingSummary } from "../../client/src/components/billing/seat-billing-summary";
import { Pricing } from "../../client/src/pages/landing/Pricing";
import PricingPage from "../../client/src/pages/pricing";
import ByokSettingsPage from "../../client/src/pages/settings/byok";
import { LANDING_COPY } from "../../client/src/pages/landing/copy";
import PaxPage from "../../client/src/pages/pax";
import { GettingStartedChecklist } from "../../client/src/components/getting-started-checklist";

vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock("@/components/theme-toggle", () => ({ ThemeToggle: () => null }));
vi.mock("@/components/billing/VerticalSelectSection", () => ({ VerticalSelectSection: () => null }));
vi.mock("@/components/settings/mailbox-connect", () => ({ MailboxConnect: () => null }));
// Around the Pax page's usage line, not under test.
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: null }) }));
vi.mock("@/pages/command-center", () => ({ default: () => null }));
vi.mock("@/components/pax/pax-overflow-menu", () => ({ PaxOverflowMenu: () => null }));
vi.mock("@/components/settings/mail-lane-card", () => ({ MailLaneCard: () => null }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (!window.matchMedia) {
  window.matchMedia = (query: string) =>
    ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false }) as unknown as MediaQueryList;
}

let root: Root | null = null;
let box: HTMLDivElement;
let calls: Array<[method: string, url: string]> = [];

async function render(ui: React.ReactElement, replies: Record<string, unknown>) {
  calls = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push([init?.method ?? "GET", url]);
    const key = Object.keys(replies).find((k) => url.endsWith(k));
    return new Response(JSON.stringify(key ? replies[key] : { ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, queryFn: async ({ queryKey }) => (await fetch(String(queryKey[0]))).json() } },
  });
  box = document.createElement("div");
  document.body.appendChild(box);
  root = createRoot(box);
  await act(async () => { root!.render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>); });
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  return box.textContent ?? "";
}

afterEach(async () => {
  await act(async () => { root?.unmount(); });
  root = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("the trial banner", () => {
  const status = (daysRemaining: number, isTrialing = true) => ({ "/api/trial/status": { isTrialing, daysRemaining, trialEndsAt: null, eligible: false } });

  it("shows the days left and keeps the upgrade one click away", async () => {
    const text = await render(<TrialBanner />, status(9));
    expect(text).toContain("9 days left in your free Pro trial");
    expect(text).toContain("Upgrade now");
    expect(text).not.toContain("After that");
  });

  it("in the last days it says what happens next", async () => {
    expect(await render(<TrialBanner />, status(2))).toContain(
      "2 days left in your free Pro trial. After that you're on Free: everything you added stays, and adding more needs a plan.",
    );
  });

  it("is gone once the trial is over", async () => {
    expect(await render(<TrialBanner />, status(0, false))).toBe("");
  });
});

describe("seats and keys around the end of a trial", () => {
  it("the seat summary does not tell a trial org to upgrade before inviting", async () => {
    const base = { tier: null, seatCount: 2, interval: "monthly", baseCents: 0, seatAddonCents: 0, totalCents: 0, canAddMoreSeats: false };
    const during = await render(<SeatBillingSummary />, {
      "/api/team-readiness/billing-summary": { ...base, onTrial: true, description: "Your trial includes 2 seats until it ends. Nothing is billed." },
    });
    expect(during).toContain("Teammates you invite now keep their access after the trial");
    expect(during).not.toContain("upgrade to invite");
  });

  const free = { id: 1, subscriptionTier: "free", effectiveTier: "free" };
  const channels = (status: string) => ({ channels: [{ channel: "twilio", status, fingerprint: "1234", lastUsedAt: null, createdAt: null }], history: [] });

  it("a Free org can see and remove a key it connected on the trial", async () => {
    const text = await render(<ByokSettingsPage />, { "/api/organization": free, "/api/byok": channels("byok") });
    expect(text).toContain("Provider keys are on paid plans");
    expect(text).toContain("Keys you already connected");
    const remove = box.querySelector<HTMLButtonElement>('[aria-label="Remove Twilio key"]')!;
    await act(async () => { remove.click(); await new Promise((r) => setTimeout(r, 20)); });
    expect(calls).toContainEqual(["DELETE", "/api/byok/twilio"]);
  });

  it("a Free org with no keys sees only the plan card; a trial org gets the connect page", async () => {
    expect(await render(<ByokSettingsPage />, { "/api/organization": free, "/api/byok": channels("platform") })).not.toContain("Keys you already connected");
    await act(async () => { root?.unmount(); });
    const trial = await render(<ByokSettingsPage />, { "/api/organization": { ...free, effectiveTier: "pro" }, "/api/byok": channels("platform") });
    expect(trial).not.toContain("Provider keys are on paid plans");
    expect(trial).toContain("Connect");
  });
});

// 2026-12-30 (founder decision): Starter connects its own texting and email. A row it cannot connect says so.
it("a Starter org is offered Connect for texting and email, and the Pro plan for the rest", async () => {
  const kept: Record<string, string> = { lob: "byok" }; // connected on Pro, before moving to Starter
  const rows = ["twilio", "ses", "sendgrid", "openrouter", "lob", "regrid"].map((channel) => ({ channel, status: kept[channel] ?? "platform", fingerprint: "1234", lastUsedAt: null, createdAt: null }));
  await render(<ByokSettingsPage />, { "/api/organization": { id: 1, subscriptionTier: "starter", effectiveTier: "starter" }, "/api/byok": { channels: rows, history: [] } });
  expect([...box.querySelectorAll("button")].filter((b) => b.textContent === "Connect")).toHaveLength(4);
  expect([...box.querySelectorAll('[data-testid^="byok-needs-pro-"]')].map((a) => a.getAttribute("data-testid"))).toEqual(["byok-needs-pro-lob", "byok-needs-pro-regrid"]);
  expect([...box.querySelectorAll("button")].filter((b) => b.textContent === "Replace")).toHaveLength(0);
  expect(box.querySelector('[aria-label="Revoke Lob credential"]'), "a key kept from Pro can still be removed").not.toBeNull();
});

// 2026-12-28: Amazon SES had one box, which could only save half of the key.
describe("connecting Amazon SES", () => {
  const type = async (id: string, value: string) => {
    const input = document.getElementById(id) as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const button = (text: string) => [...document.querySelectorAll("button")].filter((b) => b.textContent === text);

  it("asks for each part, and saves them as the sender reads them", async () => {
    const rows = ["ses", "lob"].map((channel) => ({ channel, status: "platform", fingerprint: null, lastUsedAt: null, createdAt: null }));
    const text = await render(<ByokSettingsPage />, {
      "/api/organization": { id: 1, subscriptionTier: "pro", effectiveTier: "pro" },
      "/api/byok": { channels: rows, history: [] },
    });
    // Email goes out only on the customer's own account; mail has a house lane.
    expect(text.match(/Not connected/g)).toHaveLength(1);
    expect(text.match(/Platform default/g)).toHaveLength(1);

    await act(async () => { button("Connect")[0].click(); });
    expect(document.getElementById("byok-key")).toBeNull();
    expect((document.getElementById("byok-ses-secretAccessKey") as HTMLInputElement).type).toBe("password");
    await type("byok-ses-accessKeyId", " AKIAIOSFODNN7EXAMPLE "); // secret-scan:allow
    expect((button("Save credential")[0] as HTMLButtonElement).disabled).toBe(true);
    await type("byok-ses-secretAccessKey", "secret");
    await type("byok-ses-fromEmail", "me@sender.test");

    const sent: unknown[] = [];
    const reply = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") sent.push(JSON.parse(String(init.body)));
      return reply(input, init);
    });
    await act(async () => { button("Save credential")[0].click(); await new Promise((r) => setTimeout(r, 30)); });
    expect(sent).toHaveLength(1);
    const { channel, plaintext } = sent[0] as { channel: string; plaintext: string };
    const { parseSesVaultCredential } = await import("../../server/services/providers/sesCredential");
    expect([channel, parseSesVaultCredential(plaintext)]).toEqual([
      "ses", { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "secret", fromEmail: "me@sender.test" }, // secret-scan:allow
    ]);
  });
});

// Founder ruling 20 (2026-12-22).
describe("what a trial includes, where the customer reads it", () => {
  const usage = (over: Record<string, unknown>) => ({
    "/api/system/health": { services: [], ai: { available: true } },
    "/api/ai/conversations": [],
    "/api/usage": {
      tier: "pro",
      usage: { ai_requests: { current: 1, limit: 5000, percentage: 0 } },
      aiTurns: { current: 1700, threshold: 2000, percentage: 85, trial: true, warning: true, blocked: false, byokActive: false, byokAvailable: true, byokSettingsUrl: "/settings/byok", ...over },
    },
  });

  it("the Pax page gives a trial its share used: no month, no dollar figure", async () => {
    const text = await render(<PaxPage />, usage({}));
    expect(text).toContain("85% of your trial's included AI used");
    expect(text).not.toMatch(/\$|this month/);
    await act(async () => { root?.unmount(); });
    document.body.innerHTML = "";
    expect(await render(<PaxPage />, usage({ trial: false }))).toContain("$17.00 of $20.00 included AI this month");
  });

  it("the first-letters step names the five-letter limit on Free only", async () => {
    const data = JSON.parse(readFileSync(path.resolve(__dirname, "../../client/public/onboarding-checklist.json"), "utf8"));
    const status = { hasProperty: false, hasLead: false, hasDeal: false, hasNote: false, hasCampaign: false, hasTeam: false, hasByok: false };
    const show = (effectiveTier: string) =>
      render(<GettingStartedChecklist />, {
        "/api/organization": { id: 1, subscriptionTier: "free", effectiveTier, settings: {} },
        "/api/onboarding/checklist-status": status,
        "/onboarding-checklist.json": data,
      });
    const trial = await show("pro");
    expect(trial).toContain("Getting Started");
    expect(trial).not.toContain("The free plan includes 5 letters");
    await act(async () => { root?.unmount(); });
    document.body.innerHTML = "";
    expect(await show("free")).toContain("The free plan includes 5 letters");
  });
});

describe("public copy says what a new account really gets", () => {
  it("the 14 days belong to the new account, on Pro; no page says a paid plan starts free", async () => {
    const landing = await render(<Pricing copy={LANDING_COPY.pricing} />, {});
    expect(landing).toContain("Every new account starts with 14 days of Pro features and limits, free and with no card.");
    expect(landing).not.toMatch(/paid plan[^.]*14 days free/);
    await act(async () => { root?.unmount(); });
    const pricing = (await render(<PricingPage />, {})).replace(/\s+/g, " ");
    expect(pricing).toContain("Every new account starts with 14 days of Pro features and limits, free and with no card.");
    expect(pricing).not.toMatch(/paid plan includes a 14/);
  });

  it("the served landing copy matches the module and does not promise every feature", () => {
    const served = readFileSync(path.resolve(__dirname, "../../client/public/landing-copy.json"), "utf8");
    expect(JSON.parse(served).cta.sub).toBe(LANDING_COPY.cta.sub);
    expect(LANDING_COPY.cta.sub).toContain("Every Pro feature during the trial.");
  });
});
