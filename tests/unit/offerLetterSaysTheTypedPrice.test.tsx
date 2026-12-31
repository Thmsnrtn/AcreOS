// @vitest-environment jsdom
/**
 * The offer letter carries the price in the box (2026-12-31).
 *
 * The first suggestion is picked by itself when suggestions arrive, and the
 * letter took its price from there: 12,000 typed, $18,000 offered to the seller.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@/hooks/use-toast", () => ({ toast: vi.fn(), useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/use-provider-status", () => ({ useProviderStatus: () => ({ isAvailable: () => true, known: true, failed: false }) }));
import { AIOfferGenerator } from "../../client/src/components/ai-offer-generator";

const suggestion = (strategyName: string, offerAmount: number) => ({ strategyName, offerAmount, percentOfMarket: 40, reasoning: "r", pros: [], cons: [], estimatedAcceptanceProbability: null, targetReturn: "" });
const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  sent.length = 0;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (init?.body) sent.push({ url, body: JSON.parse(String(init.body)) });
    const body = url.includes("generate-offer")
      ? { success: true, estimatedMarketValue: 45000, suggestions: [suggestion("Low", 18000), suggestion("Fair", 24000)], marketAnalysis: { averagePricePerAcre: 0, medianPricePerAcre: 0, comparablesCount: 0, marketTrend: "" }, propertyScore: { totalScore: 0, grade: "C", factors: [] }, aiReasoning: "" }
      : { success: true, letter: "Dear", subject: "Offer" };
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const property = { id: 7, apn: "1", county: "Travis", state: "TX", sizeAcres: "5", latitude: "30", longitude: "-97" };
  await act(async () => root.render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><AIOfferGenerator property={property as never} /></QueryClientProvider>,
  ));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const by = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const settle = async (until: () => boolean) => {
  const end = Date.now() + 5000;
  while (!until() && Date.now() < end) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
  expect(until(), container.textContent ?? "").toBe(true);
};
const click = (el: Element | null | undefined) => act(async () => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
const openTab = (id: string) => act(async () => { by(id)!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
const type = (el: Element | null, value: string) =>
  act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el!.dispatchEvent(new Event("input", { bubbles: true }));
  });
const letters = () => sent.filter((s) => s.url.includes("generate-letter")).map((s) => s.body.offerAmount);

describe("the price in an AI offer letter", () => {
  it("is what the box says, typed over a suggestion or filled in by one", async () => {
    const analyze = [...container.querySelectorAll("button")].find((b) => /Analyze|Generate/i.test(b.textContent ?? ""));
    await click(analyze);
    await settle(() => !!by("card-offer-suggestion-1"));
    await openTab("tab-letter");
    await type(by("input-offer-amount"), "12000");
    await type(container.querySelector("#buyerName"), "Ada");
    await click(by("button-generate-letter"));
    await settle(() => letters().length === 1);
    await openTab("tab-suggestions");
    await click(by("card-offer-suggestion-1"));
    await openTab("tab-letter");
    await click(by("button-generate-letter"));
    await settle(() => letters().length === 2);
    expect(letters()).toEqual([12000, 24000]);
  });

  it("can't be asked for with no price", async () => {
    await openTab("tab-letter");
    await type(container.querySelector("#buyerName"), "Ada");
    await type(by("input-offer-amount"), "0");
    expect((by("button-generate-letter") as HTMLButtonElement).disabled).toBe(true);
  });
});
