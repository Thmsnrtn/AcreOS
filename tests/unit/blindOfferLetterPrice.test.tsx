// @vitest-environment jsdom
/**
 * The blind-offer letter prints the exact price, once in words and once in
 * figures, and they agree.
 *
 * The real wizard, walked step by step, over a report from the REAL calculator
 * (only the USDA read is scripted). Until 2026-12-21 the letter used the screen's
 * compact formatter: a $12,480 offer read "12 THOUSAND 480 DOLLARS ($12.5K)" and
 * a $1,250,000 one read "1.3 MILLION DOLLARS ($1.25M)".
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/lib/queryClient", async (original) => ({ ...await original<object>(), apiRequest: h.api }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: React.PropsWithChildren) => <div>{children}</div> }));
vi.mock("../../server/services/usdaNassService", () => ({ getCachedCountySnapshot: async () => null, getCachedLandTrend: async () => null }));
vi.mock("../../server/utils/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import BlindOfferWizardPage from "../../client/src/pages/blind-offer-wizard";
import { calculateBlindOffer } from "../../server/services/blindOfferCalculator";

let root: Root;
let container: HTMLDivElement;
let comps: Array<Record<string, unknown>> = [];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ comps, source: "attom" }))));
  h.api.mockImplementation(async (_m: string, url: string, body: Parameters<typeof calculateBlindOffer>[0]) => {
    if (url !== "/api/data-intel/blind-offer") throw new Error(`unexpected ${url}`);
    return new Response(JSON.stringify(await calculateBlindOffer(body)));
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  window.history.pushState({}, "", "/");
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
async function press(label: RegExp) {
  const button = [...container.querySelectorAll("button")].find((b) => label.test(b.textContent ?? ""));
  if (!button) throw new Error(`no button ${label}; page says: ${container.textContent?.slice(0, 400)}`);
  await act(async () => button.click());
  await settle();
}

/** The letter for a parcel whose lowest sale is `total` dollars for 10 acres. */
async function letterFor(total: number): Promise<string> {
  const saleDate = new Date().toISOString().slice(0, 10);
  comps = [0, 1, 2, 3, 4].map((i) => ({ pricePerAcre: total / 10 + i, acres: 10, totalPrice: total + i * 10, source: "county_records", saleDate }));
  window.history.pushState({}, "", "/blind-offer-wizard?state=AZ&county=Mohave&acres=10");
  await act(async () => root.render(
    <QueryClientProvider client={new QueryClient()}><BlindOfferWizardPage /></QueryClientProvider>,
  ));
  await press(/Continue to comp research/);
  await press(/Calculate offer/);
  await press(/View exit strategies/);
  await press(/Generate offer letter/);
  return container.querySelector('pre[aria-label="Offer letter draft"]')!.textContent!;
}

describe("the blind-offer letter's price", () => {
  it.each([
    [12_500, "THREE THOUSAND ONE HUNDRED TWENTY-FIVE DOLLARS ($3,125)"],
    [49_920, "TWELVE THOUSAND FOUR HUNDRED EIGHTY DOLLARS ($12,480)"],
    [5_000_000, "ONE MILLION TWO HUNDRED FIFTY THOUSAND DOLLARS ($1,250,000)"],
  ])("a lowest sale of $%d", async (lowestSale, price) => {
    const letter = await letterFor(lowestSale);
    expect(letter).toContain(`I am prepared to offer you ${price} for your property.`);
  });
});
