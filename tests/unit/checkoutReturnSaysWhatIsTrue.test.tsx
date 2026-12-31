/**
 * Coming back from a plan checkout: Settings said "Your plan is active" the
 * moment the page opened, before Stripe had told us anything, and never looked
 * again, so the page went on showing the old plan. These tests hold the words
 * to what the account says. A credit pack had the same fault ("Credits added"
 * before anything was), and the history beside it was never read again.
 */
// @vitest-environment jsdom
import React, { act } from "react";
import { readFileSync } from "node:fs";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ toast: vi.fn(), org: { subscriptionTier: "free", subscriptionStatus: "active" } as Record<string, unknown>, orgReads: 0, history: [] as unknown[], historyFails: false, historyReads: 0 }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: h.toast }) }));

import { queryClient as sharedClient } from "@/lib/queryClient";
import { CheckoutReturnHandler } from "../../client/src/components/billing/CheckoutReturnHandler";

const queryClient = sharedClient as QueryClient;
const titles = () => h.toast.mock.calls.map(([t]) => t.title);
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  h.toast.mockClear();
  h.orgReads = 0;
  h.history = [];
  h.historyFails = false;
  h.historyReads = 0;
  h.org = { subscriptionTier: "free", subscriptionStatus: "active", effectiveTier: "pro" };
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (String(url) === "/api/organization") h.orgReads += 1;
    if (String(url).startsWith("/api/credits/transactions")) {
      h.historyReads += 1;
      return new Response(JSON.stringify(h.historyFails ? { message: "no" } : h.history), { status: h.historyFails ? 403 : 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify(h.org), { status: 200, headers: { "content-type": "application/json" } });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  queryClient.clear();
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function pass(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}
async function arrive(query: string) {
  window.history.replaceState(null, "", `/settings${query}`);
  await act(async () => root.render(<QueryClientProvider client={queryClient}><CheckoutReturnHandler /></QueryClientProvider>));
  await pass(50);
}

describe("coming back from a plan checkout", () => {
  it("says the plan is active only once the account carries it", async () => {
    await arrive("?subscription=success&tab=billing");
    expect(titles()).toEqual(["Checkout complete"]);
    expect(window.location.search).toBe("?tab=billing");

    // An open trial lends Pro and a free account is "active": neither is a paid plan.
    await pass(6_000);
    expect(titles()).toEqual(["Checkout complete"]);

    h.org = { subscriptionTier: "starter", subscriptionStatus: "active" };
    await pass(3_100);
    expect(titles()).toEqual(["Checkout complete", "Your plan is active"]);

    const reads = h.orgReads;
    await pass(60_000);
    expect(h.orgReads, "it stops looking once the plan is on").toBe(reads);
    expect(titles()).toHaveLength(2);
  });

  it("says so, and where to write, when the plan does not arrive within a minute", async () => {
    await arrive("?subscription=success");
    await pass(120_000);
    expect(titles()).toEqual(["Checkout complete", "Your plan isn't on yet"]);
    expect(h.toast.mock.calls[1][0].description).toMatch(/write to \S+@\S+/);
  });

  it("a cancelled checkout is told once that nothing was charged, and nothing is polled", async () => {
    await arrive("?subscription=cancelled");
    const reads = h.orgReads;
    await pass(30_000);
    expect(titles()).toEqual(["Checkout cancelled"]);
    expect(h.orgReads).toBe(reads);
  });

  it("Settings adds no second message of its own", () => {
    const settings = readFileSync("client/src/pages/settings.tsx", "utf8");
    expect(settings).toContain("<CheckoutReturnHandler />");
    expect(settings).not.toMatch(/Subscription activated|Checkout cancelled/);
    expect(settings).toContain('trackEvent("stripe_checkout_return"');
  });
});

describe("coming back from buying a credit pack", () => {
  const purchase = (stripeCheckoutSessionId: string) => ({ id: 1, type: "purchase", amountCents: 2000, stripeCheckoutSessionId });

  it("says the credits are added only once THIS purchase is in the history the usage page shows", async () => {
    h.history = [purchase("cs_last_month")];
    await arrive("?credits=success&checkout=cs_now&tab=usage");
    expect(titles()).toEqual(["Checkout complete"]);
    expect(window.location.search).toBe("?tab=usage");
    await pass(6_000);
    expect(titles(), "an older purchase is not this one").toEqual(["Checkout complete"]);

    queryClient.setQueryData(["/api/credits/balance"], { balance: 0 });
    h.history = [purchase("cs_now"), purchase("cs_last_month")];
    await pass(3_100);
    expect(titles()).toEqual(["Checkout complete", "Credits added"]);
    expect(queryClient.getQueryData(["/api/credits/transactions?limit=20"]), "the page's own list is the one refreshed").toEqual(h.history);
    expect(queryClient.getQueryState(["/api/credits/balance"])?.isInvalidated).toBe(true);

    const reads = h.historyReads;
    await pass(60_000);
    expect(h.historyReads).toBe(reads);
    expect(readFileSync("client/src/components/usage-dashboard.tsx", "utf8")).toContain('queryKey: ["/api/credits/transactions?limit=20"]');
  });

  it.each([false, true])("says so, and where to write, when they do not arrive (history unreadable: %s)", async (fails) => {
    h.historyFails = fails;
    await arrive("?credits=success&checkout=cs_now");
    await pass(150_000);
    expect(titles()).toEqual(["Checkout complete", "Your credits aren't here yet"]);
    expect(h.toast.mock.calls[1][0].description).toMatch(/write to \S+@\S+/);
  });

  it("the server asks Stripe to name the purchase in the address it returns to", () => {
    expect(readFileSync("server/routes-billing.ts", "utf8")).toContain("/settings?credits=success&checkout={CHECKOUT_SESSION_ID}`");
  });
});
