// @vitest-environment jsdom
/**
 * What the public pages say beside what the product does:
 *   - a plan offers mail on your own Lob or PostGrid account only where that
 *     plan may connect one;
 *   - the deal calculator's closing costs follow the price, as their hints say,
 *     until the visitor types their own;
 *   - a county address with no real state says there is no guide.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Route, Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { ThemeProvider } from "../../client/src/contexts/theme-context";
import { LandDealCalculator } from "../../client/src/components/tools/LandDealCalculator";
import { PRICING_TIER_COPY } from "../../client/src/lib/pricing-copy";
import PricingPage from "../../client/src/pages/pricing";
import PublicCountyGuidePage from "../../client/src/pages/public-county-guide";
import { byokTierAllows } from "../../shared/billing/byok-tiers";

let container: HTMLDivElement;
let root: Root;
const realFetch = globalThis.fetch;

beforeEach(() => {
  window.matchMedia = ((media: string) => ({
    matches: false, media, onchange: null, addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  window.history.replaceState(null, "", "/");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  globalThis.fetch = realFetch;
});

const mount = (node: React.ReactElement, path = "/") => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { hook } = memoryLocation({ path });
  act(() => root.render(<QueryClientProvider client={client}><ThemeProvider><Router hook={hook}>{node}</Router></ThemeProvider></QueryClientProvider>));
};
const $ = (id: string) => container.querySelector<HTMLInputElement>(`[data-testid="${id}"]`);

describe("mail on your own printer account", () => {
  it("is offered only on the plans that may connect one", () => {
    mount(<PricingPage />);
    const row = [...container.querySelectorAll("tr")].find((r) => /your own Lob or PostGrid/.test(r.textContent ?? ""));
    expect(row, "the comparison row was not found").toBeTruthy();
    const said = [...row!.querySelectorAll("td")].slice(-4).map((c) => /(^|\b)Included/.test(c.textContent ?? "") && !/Not included/.test(c.textContent ?? ""));
    expect(said).toEqual([false, false, true, true]);
    expect(said).toEqual([null, "starter", "pro", "scale"].map((t) => byokTierAllows(t as "pro" | null, "lob") && byokTierAllows(t as "pro" | null, "postgrid")));

    const campaigns = [...container.querySelectorAll("tr")].find((r) => /^Campaigns/.test(r.textContent ?? ""));
    expect(campaigns?.textContent).toContain("Up to 5 letters (purchased credits)");
    for (const t of PRICING_TIER_COPY.filter((x) => x.id === "free" || x.id === "starter")) {
      expect(t.features.join(" | "), t.id).not.toMatch(/Lob|PostGrid/);
    }
    // Shown with yearly prices, where it used to promise a saving nothing measures.
    expect(container.textContent).toMatch(/year/i);
    expect(container.textContent).not.toMatch(/processing fee|\bACH\b/);
  });
});

describe("the deal calculator's closing costs", () => {
  const type = (key: string, value: string) => act(() => {
    const el = $(`calc-input-${key}`)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const settled = () => act(async () => { await new Promise((r) => setTimeout(r, 400)); });

  it("stay at 1% of the purchase and 3% of the sale while the prices change", async () => {
    mount(<LandDealCalculator />);
    type("purchase", "50000");
    type("salePrice", "90000");
    expect([$("calc-input-closingAtBuy")!.value, $("calc-input-closingAtSale")!.value]).toEqual(["500", "2700"]);
    await settled();
    // 90,000 − 2,700 − (50,000 + 500 + 6 × 25 + 200)
    expect($("calc-out-profit")!.textContent).toContain("$36,450");
  });

  it("stay as typed once the visitor gives their own", () => {
    mount(<LandDealCalculator />);
    type("closingAtBuy", "800");
    type("closingAtSale", "1000");
    type("purchase", "50000");
    type("salePrice", "90000");
    expect([$("calc-input-closingAtBuy")!.value, $("calc-input-closingAtSale")!.value]).toEqual(["800", "1000"]);
  });

  // Audit of 4aa0fe090: one key at a time, 10,000 on the way to 100,000 makes
  // $300 exactly 3%, and the visitor's figure was then replaced.
  it.each([
    ["closingAtSale", "300", "salePrice", "100000"],
    ["closingAtSale", "0", "salePrice", "90000"],
    ["closingAtBuy", "500", "purchase", "500000"],
    ["closingAtBuy", "0", "purchase", "50000"],
  ])("%s typed as %s stays while %s is typed one key at a time to %s", (cost, own, price, to) => {
    mount(<LandDealCalculator />);
    type(cost, own);
    type(price, "");
    for (let i = 1; i <= to.length; i++) type(price, to.slice(0, i));
    expect([$(`calc-input-${cost}`)!.value, $(`calc-input-${price}`)!.value]).toEqual([own, to]);
  });

  it("follow the price again after Reset, and a shared link's own figure stays", () => {
    window.history.replaceState(null, "", "/tools/calculator?p=10000&cb=800&sp=20000&cs=600");
    mount(<LandDealCalculator />);
    type("purchase", "50000");
    type("salePrice", "90000");
    expect([$("calc-input-closingAtBuy")!.value, $("calc-input-closingAtSale")!.value]).toEqual(["800", "2700"]);
    act(() => $("calc-reset")!.click());
    type("purchase", "50000");
    expect($("calc-input-closingAtBuy")!.value).toBe("500");
  });

  it("another input never changes them", () => {
    mount(<LandDealCalculator />);
    type("marketing", "900");
    expect([$("calc-input-closingAtBuy")!.value, $("calc-input-closingAtSale")!.value]).toEqual(["45", "450"]);
  });
});

describe("a county address", () => {
  const open = async (path: string) => {
    mount(<Route path="/land/:state/:county" component={PublicCountyGuidePage} />, path);
    for (let i = 0; i < 40 && !$("county-guide-empty"); i++) await act(async () => { await new Promise((r) => setTimeout(r, 25)); });
  };

  it("with no real state says there is no guide, and asks the server nothing", async () => {
    const asked = vi.fn();
    globalThis.fetch = asked as unknown as typeof fetch;
    await open("/land/texas/travis");
    expect($("county-guide-empty")?.textContent).toContain("No guide for this county yet");
    expect(asked.mock.calls.filter(([u]) => String(u).includes("county-guide"))).toEqual([]);
  });

  it("with a real one still asks", async () => {
    const asked = vi.fn(async () => new Response("{}", { status: 404 }));
    globalThis.fetch = asked as unknown as typeof fetch;
    await open("/land/tx/travis");
    expect($("county-guide-empty")).not.toBeNull();
    expect(asked.mock.calls.map((c) => String((c as unknown[])[0]))).toContain("/api/public/land/county-guide/tx/travis");
  });
});
