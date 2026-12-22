// @vitest-environment jsdom
/**
 * Settings → Billing: every plan button reaches checkout, and a subscriber
 * whose payment failed can act on it.
 *
 * Before 2026-12-21: `TierUpgradePanel` was rendered with no `onSelectTier`, so
 * all of the comparison dialog's buttons were no-ops and the dialog covered
 * #billing on every arrival; a `past_due` subscriber had no Manage / Cancel /
 * Update; and the annual price could not be bought.
 *
 * Renders the REAL Settings page over a faked fetch. Stripe is never reached:
 * prices and URLs are fixtures.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children),
}));
// Account-tab theme pickers need the app's ThemeProvider; nothing here is theirs.
vi.mock("@/components/settings/appearance-panel", () => ({ AppearancePanel: () => null }));
vi.mock("@clerk/react", () => ({
  useUser: () => ({ isLoaded: true, isSignedIn: true, user: null }),
  useClerk: () => ({ signOut: async () => undefined }),
  UserProfile: () => null,
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: { id: "u1", email: "o@x.test" }, isLoading: false, isAuthenticated: true, isFounder: false, logout: async () => undefined }),
}));

import { TIER_PRICES_CENTS } from "@shared/billing/tier-pricing";
import { queryClient } from "@/lib/queryClient";
import Settings from "@/pages/settings";
import { UsageLimitBanner } from "@/components/usage-limit-banner";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DAY = 86_400;
const START = Date.UTC(2026, 10, 15, 12) / 1000;
const END = START + 30 * DAY;

type Tier = "starter" | "pro" | "scale";
const price = (id: string, unit_amount: number, interval: "month" | "year") => ({
  id, unit_amount, currency: "usd", recurring: { interval, interval_count: 1 }, active: true, metadata: {},
});
const product = (tier: Tier, opts: { annual?: boolean; extra?: ReturnType<typeof price>[] } = {}) => ({
  id: `prod_${tier}`,
  name: `Eighty Chains ${tier[0].toUpperCase()}${tier.slice(1)}`,
  description: null,
  active: true,
  metadata: { tier, acreos_product: "true" },
  prices: [
    price(`price_${tier}_month`, TIER_PRICES_CENTS[tier].priceMonthlyCents, "month"),
    ...(opts.extra ?? []),
    ...(opts.annual === false ? [] : [price(`price_${tier}_year`, TIER_PRICES_CENTS[tier].priceYearlyCents, "year")]),
  ],
});

const sub = (over: Record<string, unknown> = {}) => ({
  id: "sub_1", status: "active", period: { start: START, end: END }, cancel_at_period_end: false, ends_at: null,
  items: { data: [{ price: { id: "price_pro_month", product: "prod_pro", unit_amount: 9900, currency: "usd", recurring: { interval: "month" } } }] },
  ...over,
});

const F = {
  tier: "free",
  subscription: null as unknown,
  products: [] as unknown[],
  posts: [] as Array<{ url: string; body: any }>,
};

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  F.tier = "free";
  F.subscription = null;
  F.products = [product("starter"), product("pro"), product("scale")];
  F.posts = [];
  queryClient.clear();
  localStorage.clear();
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("matchMedia", (media: string) => ({ media, matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if ((init?.method ?? "GET") !== "GET") {
      F.posts.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url === "/api/stripe/checkout") return reply(200, { url: `${window.location.origin}/settings#went-to-checkout` });
      if (url === "/api/stripe/portal") return reply(200, { url: `${window.location.origin}/settings#went-to-portal` });
      if (url === "/api/subscription/cancel") {
        F.subscription = sub({ cancel_at_period_end: true, ends_at: END });
        return reply(200, { cancelled: true, endsAt: new Date(END * 1000).toISOString() });
      }
      return reply(404, { error: "NOT_FOUND", message: "not faked", statusCode: 404 });
    }
    if (url === "/api/organization") {
      return reply(200, { id: 7, name: "Mesa Land", subscriptionTier: F.tier, subscriptionStatus: "active", trialUsed: true, isFounder: false, settings: {} });
    }
    if (url === "/api/stripe/products") return reply(200, F.products);
    if (url === "/api/stripe/subscription") return reply(200, { subscription: F.subscription });
    if (url === "/api/usage/status") {
      return reply(200, { tier: F.tier, limits: [{ resource: "leads", current: 50, limit: 50, percentUsed: 100, label: "Leads" }] });
    }
    return reply(404, { error: "NOT_FOUND", message: "not faked", statusCode: 404 });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const settle = async (until: () => unknown, ms = 4000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    if (until()) return;
  }
};
const tid = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const click = async (el: Element | null, what: string) => {
  expect(el, `${what} is not on the page`).not.toBeNull();
  await act(async () => { (el as HTMLElement).click(); });
};
const button = (scope: ParentNode, text: RegExp) =>
  [...scope.querySelectorAll("button")].find((b) => text.test(b.textContent ?? "")) ?? null;
const checkouts = () => F.posts.filter((p) => p.url === "/api/stripe/checkout").map((p) => p.body.priceId);

async function openSettings(at: string, ready = "card-plan-prod_pro", extra?: React.ReactNode) {
  window.history.replaceState(null, "", at);
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client: queryClient }, extra, React.createElement(Settings)));
  });
  await settle(() => tid(ready));
  expect(tid(ready), `${ready} did not render`).not.toBeNull();
}

describe("the comparison dialog (finding 2)", () => {
  it.each([["starter"], ["pro"], ["scale"]] as const)("Upgrade to %s opens checkout on that plan's price", async (tier) => {
    await openSettings("/settings#billing?tier=pro");
    expect(dialog()?.textContent).toContain("Upgrade your plan");
    await click(tid(`button-select-tier-${tier}`), `the ${tier} button`);
    await settle(() => window.location.hash === "#went-to-checkout");
    expect(checkouts()).toEqual([`price_${tier}_month`]);
    expect(window.location.hash).toBe("#went-to-checkout");
  });

  it("has no enabled button without an effect, and does not promise a free trial on one that charges", async () => {
    await openSettings("/settings#billing?tier=pro");
    const enabled = [...dialog()!.querySelectorAll<HTMLButtonElement>('[data-testid^="button-select-tier-"]')].filter((b) => !b.disabled);
    expect(enabled.map((b) => b.textContent)).toEqual(["Upgrade to Starter", "Upgrade to Pro", "Upgrade to Scale"]);
  });

  it("a subscriber's downgrade reaches the same path, and Free opens the cancel flow", async () => {
    F.tier = "pro";
    F.subscription = sub();
    await openSettings("/settings#billing?tier=starter");
    expect(tid("button-select-tier-starter")?.textContent).toBe("Switch to Starter");
    await click(tid("button-select-tier-free"), "the Free button");
    await settle(() => /Cancel your subscription\?/.test(dialog()?.textContent ?? ""));
    expect(dialog()?.textContent).toContain("Cancel your subscription?");
    await click(button(dialog()!, /Downgrade to Starter instead/), "Downgrade instead");
    await settle(() => tid("button-select-tier-starter"));
    await click(tid("button-select-tier-starter"), "the Starter button");
    await settle(() => checkouts().length);
    expect(checkouts()).toEqual(["price_starter_month"]);
  });

  it("a plan with no price to check out with hands back to the page instead of doing nothing", async () => {
    F.products = [product("pro")];
    await openSettings("/settings#billing?tier=scale");
    await click(tid("button-select-tier-scale"), "the Scale button");
    await settle(() => !dialog());
    expect(dialog()).toBeNull();
    expect(checkouts()).toEqual([]);
  });

  it.each(["/settings#billing", "/settings?tab=billing", "/settings#payments"])("%s shows the Billing tab with nothing over it", async (at) => {
    await openSettings(at);
    expect(tid("tab-content-billing")).not.toBeNull();
    expect(dialog()).toBeNull();
  });
});

describe("the usage-limit banner (finding 2)", () => {
  it("takes a customer already on Settings to the upgrade, every time it is pressed", async () => {
    await openSettings("/settings#account", "badge-current-tier", React.createElement(UsageLimitBanner));
    await settle(() => container.querySelector('[role="alert"] a'));
    const link = container.querySelector<HTMLAnchorElement>('[role="alert"] a')!;
    expect(link.getAttribute("href")).toBe("/settings#billing?tier=starter");
    for (let press = 0; press < 2; press++) {
      await click(link, "the banner's Upgrade link");
      await settle(() => dialog());
      expect(dialog()?.textContent, `press ${press + 1}`).toContain("Upgrade your plan");
      await click(dialog()!.querySelector('button[aria-label="Close"]'), "the dialog's close button");
      await settle(() => !dialog());
    }
    await click(link, "the banner's Upgrade link");
    await settle(() => tid("button-select-tier-starter"));
    await click(tid("button-select-tier-starter"), "the Starter button");
    await settle(() => checkouts().length);
    expect(checkouts()).toEqual(["price_starter_month"]);
  });
});

describe("the subscription on the page the payment-failed email links to (finding 3)", () => {
  it.each([["past_due", /last payment failed/], ["unpaid", /last payment failed/], ["incomplete", /first payment hasn't gone through/]])(
    "%s: says so, with Update payment method, Manage and Cancel",
    async (status, words) => {
      F.tier = "pro";
      F.subscription = sub({ status });
      await openSettings("/settings#billing");
      await settle(() => tid("alert-payment-failed"));
      expect(tid("alert-payment-failed")?.textContent).toMatch(words);
      expect(tid("button-manage-subscription")).not.toBeNull();
      expect(tid("button-cancel-subscription")).not.toBeNull();
      await click(tid("button-update-payment-method"), "Update payment method");
      await settle(() => window.location.hash === "#went-to-portal");
      expect(F.posts.map((p) => p.url)).toEqual(["/api/stripe/portal"]);
      expect(window.location.hash).toBe("#went-to-portal");
    },
  );

  it("active: shows the real period, no payment warning; cancelling then shows the end date", async () => {
    F.tier = "pro";
    F.subscription = sub();
    await openSettings("/settings#billing");
    await settle(() => tid("text-subscription-period"));
    expect(tid("text-subscription-period")?.textContent).toBe("Nov 15, 2026 – Dec 15, 2026");
    expect(tid("alert-payment-failed")).toBeNull();
    expect(tid("text-subscription-ends")).toBeNull();
    await click(tid("button-cancel-subscription"), "Cancel");
    await settle(() => dialog());
    await click(button(dialog()!, /Skip and cancel/), "Skip and cancel");
    await click(button(dialog()!, /Confirm cancellation/), "Confirm cancellation");
    await settle(() => tid("text-subscription-ends"));
    expect(tid("text-subscription-ends")?.textContent).toContain("ends on Dec 15, 2026");
    expect(tid("button-cancel-subscription")).toBeNull();
    expect(tid("button-manage-subscription")).not.toBeNull();
  });

  it("a period Stripe did not name is shown as not available, never as a date", async () => {
    F.tier = "pro";
    F.subscription = sub({ period: null });
    await openSettings("/settings#billing");
    await settle(() => tid("text-subscription-period"));
    expect(tid("text-subscription-period")?.textContent).toBe("Not available");
  });
});

describe("buying the annual price (finding 5)", () => {
  const cardPrice = (tier: Tier) => tid(`card-plan-prod_${tier}`)!.textContent;

  it("starts on the monthly price shown today; annual sends the annual price id", async () => {
    await openSettings("/settings#billing");
    expect(cardPrice("starter")).toContain("$49/month");
    expect(document.querySelector('label[for="plans-annual"]')?.textContent).toBe("Bill annually");
    await click(tid("switch-plans-annual"), "the annual switch");
    expect(cardPrice("starter")).toContain("$490/year");
    await click(tid("button-upgrade-prod_starter"), "Upgrade to Starter");
    await settle(() => checkouts().length);
    expect(checkouts()).toEqual(["price_starter_year"]);
  });

  it("the dialog's annual choice sends the annual price id too", async () => {
    await openSettings("/settings#billing?tier=pro");
    await click(dialog()!.querySelector('[role="switch"]'), "the dialog's annual switch");
    await click(tid("button-select-tier-pro"), "the Pro button");
    await settle(() => checkouts().length);
    expect(checkouts()).toEqual(["price_pro_year"]);
  });

  it("no annual price in Stripe: no choice on the page or in the dialog", async () => {
    F.products = [product("starter"), product("pro", { annual: false })];
    await openSettings("/settings#billing?tier=pro");
    expect(tid("switch-plans-annual")).toBeNull();
    expect(dialog()!.querySelector('[role="switch"]')).toBeNull();
    expect(cardPrice("pro")).toContain("$99/month");
  });

  it("a cheaper yearly price on the same product is not sold as the plan", async () => {
    F.products = [product("pro", { extra: [price("price_offer_year", 50_000, "year")] })];
    await openSettings("/settings#billing");
    await click(tid("switch-plans-annual"), "the annual switch");
    await click(tid("button-upgrade-prod_pro"), "Upgrade to Pro");
    await settle(() => checkouts().length);
    expect(checkouts()).toEqual(["price_pro_year"]);
  });
});
