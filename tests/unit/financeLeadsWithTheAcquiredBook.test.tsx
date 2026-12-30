// @vitest-environment jsdom
/**
 * A lender whose notes were all bought opens Finance to that book.
 *
 * Found 2026-12-30 by walking the app with five acquired notes: the page led
 * with "$0 outstanding, 0 of 0 performing" and four more zeros, and said "No
 * acquired notes yet" under a small card counting five of them. The two books
 * stay apart (H-DEF-4); what changes is which one speaks when the other is
 * empty. The real page is mounted; only the server's answers are given.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 60_000 });

const h = vi.hoisted(() => ({ client: null as unknown as QueryClient, routes: {} as Record<string, unknown>, persona: "note_investor" as string }));

const respond = async (url: string) => {
  const body = await h.routes[url];
  return new Response(JSON.stringify(body ?? { error: "x", message: "x" }), { status: body === undefined ? 500 : 200, headers: { "Content-Type": "application/json" } });
};
vi.mock("@/lib/queryClient", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { QueryClient } = await import("@tanstack/react-query");
  const read = async (url: string) => {
    const res = await respond(url);
    if (!res.ok) throw new Error(`${res.status}: x`);
    return res.json();
  };
  h.client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, queryFn: ({ queryKey }) => read(queryKey.filter((k) => typeof k === "string").join("")) } } });
  return { ...actual, queryClient: h.client, fetchJsonArray: read };
});
vi.mock("@/hooks/use-persona", async (importOriginal) => {
  const { getTerm } = await import("../../client/src/lib/personaVocabulary-runtime");
  const term = (k: string) => getTerm(k as never, h.persona as never);
  return { ...(await importOriginal<Record<string, unknown>>()), usePersona: () => h.persona, useTerm: term, useVocabulary: () => term };
});
vi.mock("@clerk/react", () => ({
  useClerk: () => ({ signOut: vi.fn(), session: null, loaded: true }),
  useAuth: () => ({ isLoaded: true, isSignedIn: true, userId: "u1", getToken: async () => null, signOut: vi.fn() }),
  useUser: () => ({ isLoaded: true, isSignedIn: true, user: { id: "u1" } }),
  useSession: () => ({ isLoaded: true, session: null }),
}));
vi.mock("@/contexts/pax-rail-context", () => ({ usePaxRail: () => ({ isOpen: false, open: vi.fn(), close: vi.fn(), toggle: vi.fn() }) }));
vi.mock("@/components/layout-sidebar", () => ({ Sidebar: () => null, useSidebarCollapsed: () => ({ isCollapsed: false }) }));

import FinancePage from "../../client/src/pages/finance";
import { financeBookFigures } from "../../shared/notes/personaFinanceMetrics";
import { viewerCalendarDay } from "../../client/src/lib/calendar-date";

const LOAN = {
  id: 7, organizationId: 5, status: "active", borrowerId: null, propertyId: null, originalPrincipal: "10000.00", currentBalance: "9000.00",
  interestRate: "10", termMonths: 24, monthlyPayment: "500.00", nextPaymentDate: "2999-01-01T00:00:00.000Z",
  startDate: "2026-12-01T00:00:00.000Z", firstPaymentDate: "2027-01-01T00:00:00.000Z", amortizationSchedule: [],
};
const summary = (acquired: number) => ({
  totalNotes: 0, activeNotes: 0, totalPortfolioValue: 0, totalMonthlyPayment: 0, monthlyCashFlow: [], monthlyBreakdownByType: [],
  byBook: { acquired: { book: "acquired", totalNotes: acquired, activeNotes: acquired, totalPortfolioValue: 300712.54, totalMonthlyPayment: 3025.37, delinquentCount: 2 } },
});

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (q: string) => ({ matches: false, media: q, onchange: null, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false }),
  });
  class Observer { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
  vi.stubGlobal("ResizeObserver", Observer);
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => respond(String(input)));
  h.client.clear();
  h.persona = "note_investor";
  window.history.replaceState(null, "", "/finance");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const settle = (ms = 20) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function open(loans: unknown[], acquired: number, summaryBody: unknown = summary(acquired)) {
  h.routes = {
    "/api/notes": loans,
    "/api/notes/finance-figures": { ...financeBookFigures(loans as never, viewerCalendarDay()), sampleNotesExcluded: 0 },
    "/api/finance/portfolio-summary": summaryBody,
  };
  await act(async () => root.render(<QueryClientProvider client={h.client}><FinancePage /></QueryClientProvider>));
}
const at = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const before = (a: string, b: string) => Boolean(at(a)!.compareDocumentPosition(at(b)!) & Node.DOCUMENT_POSITION_FOLLOWING);

describe("Finance for a lender who bought every note", () => {
  it("leads with the acquired book, shows no zeros over it, and opens it", async () => {
    await open([], 5);
    await vi.waitFor(async () => { await settle(); expect(at("finance-open-acquired")).not.toBeNull(); }, { timeout: 20_000 });
    expect(at("acquired-book-summary")!.textContent).toContain("5 active of 5 acquired notes · $300,712.54 outstanding");
    expect(container.querySelectorAll('[data-testid="acquired-book-summary"]')).toHaveLength(1);
    expect(at("text-inv-upb")).toBeNull();
    expect(at("text-active-notes")).toBeNull();
    expect(container.textContent).not.toContain("No acquired notes yet");
    expect(container.textContent).toContain("The 5 notes you acquired are on the Acquired notes page.");
    expect(at("link-acquired-book")!.getAttribute("href")).toBe("/notes");
    await act(async () => at("finance-open-acquired")!.click());
    expect(window.location.pathname).toBe("/notes");
  });

  it("another persona keeps its own headline card below that book", async () => {
    h.persona = "note_originator";
    await open([], 1);
    await vi.waitFor(async () => { await settle(); expect(at("text-orig-term")).not.toBeNull(); expect(at("acquired-book-summary")).not.toBeNull(); }, { timeout: 20_000 });
    expect(before("acquired-book-summary", "text-orig-term")).toBe(true);
    expect(container.textContent).toContain("The note you acquired is on the Acquired notes page.");
  });

  it("says nothing is there only once it knows about both books", async () => {
    let answer!: (v: unknown) => void;
    await open([], 0, new Promise((r) => { answer = r; }));
    await settle(200);
    expect(at("finance-create-note")).toBeNull();
    await act(async () => answer(summary(0)));
    await vi.waitFor(async () => { await settle(); expect(at("finance-create-note")).not.toBeNull(); }, { timeout: 20_000 });
    expect(container.textContent).toContain("No acquired notes yet");
    expect(at("text-active-notes")!.textContent).toBe("0");
  });
});

describe("Finance for a lender with loans of their own too", () => {
  it("keeps the figures first and says which notes they count", async () => {
    await open([LOAN], 5);
    await vi.waitFor(async () => { await settle(); expect(at("text-inv-upb")).not.toBeNull(); expect(at("acquired-book-summary")).not.toBeNull(); }, { timeout: 20_000 });
    expect(at("text-inv-upb")!.textContent).toBe("$9,000");
    expect(at("text-active-notes")!.textContent).toBe("1");
    expect(before("text-inv-upb", "acquired-book-summary")).toBe(true);
    expect(container.textContent).toContain("The loans you wrote yourself");
    expect(container.querySelectorAll('[data-testid="acquired-book-summary"]')).toHaveLength(1);
  });
});
