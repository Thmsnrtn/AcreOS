// @vitest-environment jsdom
/**
 * The phone's leads list has a way to the full page.
 *
 * Export, bulk changes and the stage and person filters are only on the full
 * page, and the phone list never said it exists. A single lead and a single
 * property have had the same way out all along.
 *
 * In the whole app: the page reads ?desktop=1 as it draws, and it is the app
 * around it that draws it again when only the query changes.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { navigate } from "wouter/use-browser-location";

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1", email: "" }, isLoading: false, isAuthenticated: true, isFounder: false, authFailCount: 0, logout: async () => {} }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock("maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url", () => ({ default: "" }));
vi.mock("@/lib/map-engine", () => ({}));
vi.mock("@/components/leads/LeadQualityDistribution", () => ({ LeadQualityDistribution: () => null }));
vi.mock("@clerk/react", () => ({
  useClerk: () => ({ isLoaded: true, isSignedIn: true }),
  useUser: () => ({ isLoaded: true, isSignedIn: true }),
  ClerkProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SignUp: () => null,
  SignIn: () => null,
}));

import App from "@/App";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const lead = { id: 1, firstName: "Ana", lastName: "Ruiz", status: "new", type: "seller" };
const ANSWERS: Record<string, unknown> = {
  "/api/me/permissions": { role: "owner", permissions: {} },
  "/api/leads/paginated": { data: [lead], total: 1, page: 1, totalPages: 1, hasMore: false, nextCursor: null },
};
const tid = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 50)); });
const width = window.innerWidth;
const setWidth = (value: number) => Object.defineProperty(window, "innerWidth", { value, configurable: true, writable: true });
let root: Root;

beforeEach(() => {
  setWidth(390);
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia;
  Element.prototype.scrollIntoView ??= () => {};
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input instanceof Request ? input.url : input).replace(/^https?:\/\/[^/]+/, "");
    const key = Object.keys(ANSWERS).find((k) => url.startsWith(k));
    return new Response(JSON.stringify(key ? ANSWERS[key] : []), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  navigate("/leads");
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  setWidth(width);
});

it("the phone list opens the full page, where export, filters and bulk changes are", async () => {
  await act(async () => root.render(<QueryClientProvider client={new QueryClient()}><App /></QueryClientProvider>));
  await vi.waitFor(async () => { await settle(); expect(tid("mobile-lead-full-view"), document.body.textContent!.slice(0, 300)).not.toBeNull(); }, { timeout: 40_000 });
  expect(tid("button-more-actions-mobile")).toBeNull();
  expect(tid("mobile-lead-full-view")!.textContent).toBe("Full view");
  await act(async () => tid("mobile-lead-full-view")!.click());
  await vi.waitFor(async () => { await settle(); expect(tid("button-more-actions-mobile"), document.body.textContent!.slice(0, 300)).not.toBeNull(); }, { timeout: 40_000 });
  expect(window.location.pathname + window.location.search).toBe("/leads?desktop=1");
  expect(tid("mobile-lead-list")).toBeNull();
  // A page loaded behind this one after the file closes fails the run (linksOpenTheRecord.test.tsx).
  await act(async () => { await vi.dynamicImportSettled(); });
}, 120_000);
