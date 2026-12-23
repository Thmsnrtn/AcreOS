// @vitest-environment jsdom
/**
 * The Seller intent page prints the server's book and the predictor's own
 * vocabulary.
 *
 * Until 2026-12-21 the tiles counted `intentLevel === "hot"` and `"warm"` over
 * the list. The predictor writes very_high / high / moderate / low / very_low,
 * so both tiles always read 0. "Total tracked" was the list's length, and
 * every card fell back to "Cool". The card read `urgencyScore`, `offerRange`
 * and boolean `has…` signals, none of which the predictor stores.
 *
 * Here the real page renders against a scripted server whose figures no list
 * could produce: 3,187 analysed, 412 very high.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ body: undefined as unknown, urls: [] as string[] }));

vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: vi.fn(), usePageMeta: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import SellerIntentPage from "../../client/src/pages/seller-intent";

const VERY_HIGH = {
  id: 9001,
  leadId: 77,
  intentScore: 92,
  intentLevel: "very_high",
  signals: {
    urgency: { score: 88, indicators: ["Found 3 urgency keywords in messages"] },
    financial: { score: 70, indicators: ["Property is tax delinquent"] },
    emotional: { score: 10, indicators: [] },
  },
  recommendedApproach: "aggressive",
  // Saved before 2026-12-23: priced on the seller's score, so it isn't shown.
  suggestedOfferRange: { min: 41000, optimal: 45000, max: 52000 },
  createdAt: "2026-12-20T12:00:00.000Z",
};
const HIGH = {
  ...VERY_HIGH, id: 9002, leadId: 78, intentScore: 64, intentLevel: "high", signals: null,
  recommendedApproach: "patient",
  suggestedOfferRange: { min: 32500, optimal: 32500, max: 32500, basis: "land", howItWasWorkedOut: "The land is worth about $50,000." },
};
const BOOK = { minScore: 60, trackedLeads: 3187, veryHigh: 412, high: 905, averageScore: 57, aboveMinScore: 1317, predictions: [VERY_HIGH, HIGH] };

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (q: string) => ({ matches: false, media: q, onchange: null, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false }),
  });
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  h.urls = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    h.urls.push(url);
    if (/\/api\/seller-intent\/hot-leads$/.test(url)) {
      return new Response(JSON.stringify(h.body), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ data: [], total: 0, page: 1, pageSize: 25, totalPages: 1 }), { status: 200, headers: { "Content-Type": "application/json" } });
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
  await act(async () => root.render(<QueryClientProvider client={client}><SellerIntentPage /></QueryClientProvider>));
  await act(async () => { await new Promise((r) => setTimeout(r, 120)); });
}
const text = () => (container.textContent ?? "").replace(/\s+/g, " ");
const tile = (id: string) => container.querySelector(`[data-testid="${id}"]`)?.textContent?.trim();

describe("the Seller intent page reads the book", () => {
  it("prints the server's tiles, not a tally of the cards", async () => {
    h.body = BOOK;
    await mount();
    expect(tile("seller-intent-very-high")).toBe("412");
    expect(tile("seller-intent-high")).toBe("905");
    expect(tile("seller-intent-tracked")).toBe("3187");
    expect(tile("seller-intent-average")).toBe("57");
    expect(tile("seller-intent-list-scope")).toBe("The 2 highest of 1317 leads scoring 60 or more.");
  });

  it("labels each card with the predictor's level and shows the fields it stores", async () => {
    h.body = BOOK;
    await mount();
    // Read the cards themselves: the tiles above also say "Very high".
    const cards = [...container.querySelectorAll('[aria-label="High-intent seller leads"] > li')].map((li) => (li.textContent ?? "").replace(/\s+/g, " "));
    expect(cards).toHaveLength(2);
    expect(cards[0]).toMatch(/Lead #77Very high/);
    expect(cards[1]).toMatch(/Lead #78High/);
    expect(cards.join(" ")).not.toMatch(/\bCool\b|very_high/);
    const t = text();
    expect(t).toContain("Urgency score88/100");
    expect(t).toContain("Found 3 urgency keywords in messages");
    expect(t).toContain("Property is tax delinquent");
    // 2026-12-23 (founder decision): an offer is shown only when it came from the
    // land. The first card's saved range was lowered for the seller's distress.
    expect(t).not.toContain("$41,000");
    expect(t).not.toContain("$52,000");
    expect(t).not.toMatch(/aggressive/i);
    expect(cards[1]).toContain("$32,500");
    expect(cards[1]).toContain("The land is worth about $50,000.");
  });

  it("says when analysed leads exist but none reach the threshold", async () => {
    h.body = { ...BOOK, veryHigh: 0, high: 0, aboveMinScore: 0, predictions: [] };
    await mount();
    expect(container.querySelector('[data-testid="seller-intent-none-above"]')).not.toBeNull();
    expect(text()).not.toContain("No seller intent data yet");
    expect(tile("seller-intent-tracked")).toBe("3187");
  });

  it("an empty book is the empty state", async () => {
    h.body = { ...BOOK, trackedLeads: 0, veryHigh: 0, high: 0, averageScore: null, aboveMinScore: 0, predictions: [] };
    await mount();
    expect(text()).toContain("No seller intent data yet");
    expect(tile("seller-intent-average")).toBe("—");
  });
});
