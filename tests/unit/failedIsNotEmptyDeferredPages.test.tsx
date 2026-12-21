// @vitest-environment jsdom
/**
 * FAILED IS NOT EMPTY, for pages that were deferred from the QueryErrorState
 * pass for the old bundle ceiling and now have their error branch.
 *
 * Each page is pinned BOTH ways, because a fix that only hid the empty state
 * would pass the failing case and break the real one:
 *   - the read FAILS: the empty claim is absent, the error state and its retry
 *     are present, and using the retry recovers the page;
 *   - the read SUCCEEDS with nothing: the empty state still renders, with no error.
 *
 * These pages call fetch directly, so one URL router over a stubbed global
 * fetch serves them; anything not routed answers 500.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  routes: [] as Array<{ test: RegExp; body: unknown }>,
}));

function respond(url: string): Response {
  const hit = h.routes.find((r) => r.test.test(url));
  if (!hit) return new Response(JSON.stringify({ error: "Server error" }), { status: 500, headers: { "Content-Type": "application/json" } });
  return new Response(JSON.stringify(hit.body), { status: 200, headers: { "Content-Type": "application/json" } });
}

vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: vi.fn(), usePageMeta: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

import DoubleClosePage from "../../client/src/pages/double-close";
import SellerIntentPage from "../../client/src/pages/seller-intent";
import WholesalerStateRulesPage from "../../client/src/pages/wholesaler-state-rules";
import FieldNotesArchivePage from "../../client/src/pages/field-notes-archive";

let root: Root;
let container: HTMLDivElement;
let client: QueryClient;

const route = (test: RegExp, body: unknown) => h.routes.push({ test, body });

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (q: string) => ({ matches: false, media: q, onchange: null, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false }),
  });
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  h.routes = [];
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 }, mutations: { retry: false } } });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => respond(String(input)));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 120)); });
async function mount(page: React.ReactElement) {
  await act(async () => root.render(<QueryClientProvider client={client}>{page}</QueryClientProvider>));
  await settle();
}
const text = () => (container.textContent ?? "").replace(/\s+/g, " ");
const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
async function retry() {
  const el = byId("query-error-state-retry-button");
  expect(el, "the retry control must exist").not.toBeNull();
  await act(async () => el!.click());
  await settle();
}

const PAGES: Array<{
  name: string;
  page: () => React.ReactElement;
  url: RegExp;
  empty: unknown;
  emptyText: string;
  failTitle: string;
}> = [
  { name: "Double-close", page: () => <DoubleClosePage />, url: /\/api\/double-close$/, empty: { deals: [] }, emptyText: "No double-close deals", failTitle: "Couldn't load your double-close deals" },
  { name: "Seller intent", page: () => <SellerIntentPage />, url: /\/api\/seller-intent\/hot-leads$/, empty: { minScore: 60, trackedLeads: 0, veryHigh: 0, high: 0, averageScore: null, aboveMinScore: 0, predictions: [] }, emptyText: "No seller intent data yet", failTitle: "Couldn't load seller intent" },
  { name: "Assignment legality", page: () => <WholesalerStateRulesPage />, url: /\/api\/wholesaler-rules$/, empty: { rules: [], reviewedCount: 0, totalStates: 0 }, emptyText: "No rules loaded yet", failTitle: "Couldn't load the state rules" },
  { name: "Field notes", page: () => <FieldNotesArchivePage />, url: /\/api\/field-notes$/, empty: { letters: [] }, emptyText: "No field notes published yet", failTitle: "Couldn't load field notes" },
];

describe.each(PAGES)("$name: a failed read is not an empty one", (p) => {
  it("FAILS: no empty claim, the error state and a retry show, and the retry recovers", async () => {
    await mount(p.page());
    expect(text()).not.toContain(p.emptyText);
    expect(byId("query-error-state"), "error state").not.toBeNull();
    expect(text()).toContain(p.failTitle);
    route(p.url, p.empty);
    await retry();
    expect(byId("query-error-state")).toBeNull();
    expect(text()).toContain(p.emptyText);
  });

  it("EMPTY: a real empty read still shows the empty state, with no error", async () => {
    route(p.url, p.empty);
    await mount(p.page());
    expect(text()).toContain(p.emptyText);
    expect(byId("query-error-state")).toBeNull();
  });
});
