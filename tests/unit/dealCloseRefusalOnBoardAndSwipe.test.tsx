// @vitest-environment jsdom
/**
 * A close refused because closing items are open, seen from the two places that
 * used to walk past the check: the pipeline board and the phone swipe. The real
 * Deals page, the real mutation hooks and the real error parsing run; only the
 * network is faked. The refusal must be read in the server's own words, and the
 * card must be back in the column it came from.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const REFUSAL = "Deal #41 can't be closed yet. Still to do: Confirm the wire by phone. Finish it on the Tasks tab, or open the deal to close with it open.";

const h = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  toast: vi.fn(),
  mobile: false,
  writes: [] as string[],
  /** Holds the refusal back so the optimistic state can be seen first. */
  release: null as null | (() => void),
}));

const deal = { id: 41, organizationId: 1, type: "disposition", status: "in_escrow", propertyId: null, offerAmount: "5000", acceptedAmount: "5000", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
async function answer(url: string, method: string): Promise<Response> {
  if (method !== "GET") {
    h.writes.push(`${method} ${url}`);
    await new Promise<void>((r) => (h.release = r));
    return json({ error: "BAD_REQUEST", message: REFUSAL, statusCode: 400 }, 400);
  }
  if (/\/api\/deals\/aggregates/.test(url)) return json({ totals: { totalDeals: 1, acquisitions: 0, dispositions: 1, totalPipelineValue: 0, closedValue: 0, stalledCount: 0, warningCount: 0 }, stages: [] });
  // The re-read after a refusal would also put the card right. It is held back,
  // so what the test sees is the page undoing its own move.
  if (h.writes.length > 0 && /\/api\/deals(\?|$)/.test(url)) return new Promise<Response>(() => {});
  if (/\/api\/deals(\?|$)/.test(url)) return json(url.includes("?") ? { data: [deal], total: 1, page: 1, pageSize: 25, totalPages: 1 } : [deal]);
  // Everything else on the page is off the subject: each panel shows its own failure.
  return json({ error: "Server error" }, 500);
}

vi.mock("@/lib/queryClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../client/src/lib/queryClient")>();
  const { QueryClient } = await import("@tanstack/react-query");
  const apiRequest = async (method: string, url: string) => {
    const res = await answer(url, method);
    await actual.throwIfResNotOk(res);
    return res;
  };
  const queryFn = async ({ queryKey }: { queryKey: readonly unknown[] }) => (await apiRequest("GET", queryKey.filter((k) => typeof k === "string").join("/"))).json();
  h.client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, queryFn }, mutations: { retry: false } } });
  return { ...actual, queryClient: h.client, apiRequest, fetchJsonArray: async (u: string) => (await apiRequest("GET", u)).json() };
});
vi.mock("@clerk/react", () => ({
  useClerk: () => ({ signOut: vi.fn(), session: null, loaded: true }),
  useAuth: () => ({ isLoaded: true, isSignedIn: true, userId: "u1", getToken: async () => null, signOut: vi.fn() }),
  useUser: () => ({ isLoaded: true, isSignedIn: true, user: { id: "u1", primaryEmailAddress: { emailAddress: "a@example.com" } } }),
  useSession: () => ({ isLoaded: true, session: null }),
}));
vi.mock("@/contexts/pax-rail-context", () => ({ usePaxRail: () => ({ isOpen: false, open: vi.fn(), close: vi.fn(), toggle: vi.fn() }) }));
vi.mock("@/components/layout-sidebar", () => ({ Sidebar: () => null, useSidebarCollapsed: () => ({ isCollapsed: false }) }));
vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: vi.fn(), usePageName: () => "" }));
vi.mock("@/hooks/use-scroll-restoration", () => ({ useScrollRestoration: vi.fn() }));
vi.mock("@/components/theme-settings", () => ({ ThemeSettings: () => null }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => ({ isMobile: h.mobile, isTablet: false }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: h.toast }), toast: h.toast }));
vi.mock("@/components/ContentReveal", () => ({ ContentReveal: ({ children }: { children: React.ReactNode }) => <>{children}</> }));
// The drag physics are the swipe component's own tests; here the commit is a click.
vi.mock("@/components/mobile/SwipeableCard", () => ({
  SwipeableCard: ({ leftAction, children }: { leftAction: { onAction: () => void }; children: React.ReactNode }) => (
    <div><button data-testid="swipe-advance" onClick={leftAction.onAction}>swipe</button>{children}</div>
  ),
}));

import { TooltipProvider } from "../../client/src/components/ui/tooltip";
import DealsPage from "../../client/src/pages/deals";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
const settle = (ms = 80) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const columnOfCard = () => byId("card-deal-41")?.closest("[data-drop-stage]")?.getAttribute("data-drop-stage");

beforeEach(() => {
  h.toast.mockReset(); h.writes = []; h.release = null; h.client.clear();
  Object.defineProperty(window, "matchMedia", { writable: true, value: (q: string) => ({ matches: false, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }) });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } });
  Element.prototype.scrollIntoView = () => {};
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => answer(String(input), init?.method ?? "GET"));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });
const mount = async () => { await act(async () => root.render(<QueryClientProvider client={h.client}><TooltipProvider><DealsPage /></TooltipProvider></QueryClientProvider>)); await settle(150); };

/** A close asks for the agreed price first; go on with what the dialog holds. */
const confirmPrice = async () => {
  expect(h.writes, "the price is asked for before anything is sent").toEqual([]);
  await act(async () => document.querySelector<HTMLElement>('[data-testid="button-confirm-stage-details"]')!.click());
  await settle();
};

it("board: the card goes back to its column and the toast says what is missing", async () => {
  h.mobile = false;
  await mount();
  expect(columnOfCard()).toBe("in_escrow");
  const press = async (key: string) => {
    await act(async () => { byId("drag-handle-deal-41")!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
  };
  await press(" "); await press("ArrowRight"); await press("Enter");
  await settle();
  await confirmPrice();
  expect(h.writes).toEqual(["PUT /api/deals/41"]);
  expect(columnOfCard(), "the move is shown while the server decides").toBe("closed");
  await act(async () => h.release!());
  await settle(150);
  expect(columnOfCard()).toBe("in_escrow");
  // One toast is on screen at a time, so the last one is what is read.
  expect(h.toast.mock.lastCall![0]).toMatchObject({ description: REFUSAL, variant: "destructive" });
});

it("swipe: nothing moves and the toast says what is missing", async () => {
  h.mobile = true;
  await mount();
  await act(async () => byId("button-view-list")!.click());
  await settle();
  expect(document.getElementById("mobile-list-stage-in_escrow")).not.toBeNull();
  await act(async () => byId("swipe-advance")!.click());
  await settle();
  await confirmPrice();
  expect(h.writes).toEqual(["PUT /api/deals/41"]);
  await act(async () => h.release!());
  await settle(150);
  expect(h.toast.mock.lastCall![0]).toMatchObject({ description: REFUSAL, variant: "destructive" });
  expect(byId("card-deal-41")?.closest("section")?.getAttribute("aria-labelledby")).toBe("mobile-list-stage-in_escrow");
});
