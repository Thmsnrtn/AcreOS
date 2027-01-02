// @vitest-environment jsdom
/**
 * FAILED IS NOT EMPTY — behaviour, through the real pages (desk item 15).
 *
 * A staging walk with every /api GET forced to 500 found four doors telling a
 * customer their book was empty when the truth was that AcreOS could not read
 * it: Today showed the new-user "find your first deal" card, Deals showed 0 and
 * $0 tiles, Inbox said "All caught up. Nothing waiting.", Finance showed $0.00
 * tiles beside "No notes serviced yet / Create Your First Note".
 *
 * Each door is pinned BOTH ways, because a fix that merely hides the empty
 * state would pass the failing case and break the real one:
 *   - the read FAILS  -> the empty/zero claim is absent and a retry is present;
 *   - the read SUCCEEDS with nothing -> the empty state still renders;
 * and, where a retry exists, using it recovers the page.
 *
 * Requests are served by one URL router over a mocked global fetch (the hooks
 * use fetch directly); anything not routed answers 500.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  routes: [] as Array<{ test: RegExp; body: unknown }>,
  calls: [] as string[],
  /** When set, every read is answered 429 with this Retry-After. */
  limited: null as null | { retryAfter: string; only?: RegExp },
}));

/** A routed JSON response, or a 500 for anything not routed. */
function respond(url: string): Response {
  h.calls.push(url);
  if (h.limited && (!h.limited.only || h.limited.only.test(url))) return new Response(JSON.stringify({ error: "Too many requests" }), { status: 429, headers: { "Content-Type": "application/json", "Retry-After": h.limited.retryAfter } });
  const hit = h.routes.find((r) => r.test.test(url));
  if (!hit) return new Response(JSON.stringify({ error: "Server error" }), { status: 500, headers: { "Content-Type": "application/json" } });
  return new Response(JSON.stringify(hit.body), { status: 200, headers: { "Content-Type": "application/json" } });
}

vi.mock("@/lib/queryClient", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { QueryClient } = await import("@tanstack/react-query");
  const queryFn = async ({ queryKey }: { queryKey: readonly unknown[] }) => {
    const url = queryKey.filter((k) => typeof k === "string").join("");
    const res = respond(url);
    if (!res.ok) {
      const A = actual as unknown as { ApiError: new (s: number, m: string, b: null, ra: number | null) => Error; retryAfterSecondsFrom: (h: Headers) => number | null };
      throw new A.ApiError(res.status, "Server error", null, A.retryAfterSecondsFrom(res.headers));
    }
    return res.json();
  };
  h.client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0, queryFn }, mutations: { retry: false } } });
  const apiRequest = async (_method: string, url: string) => {
    const res = respond(url);
    if (!res.ok) throw new Error(`${res.status}: Server error`);
    return res;
  };
  return { ...actual, queryClient: h.client, apiRequest, fetchJsonArray: async (u: string) => (await apiRequest("GET", u)).json() };
});
vi.mock("@clerk/react", () => ({
  useClerk: () => ({ signOut: vi.fn(), session: null, loaded: true }),
  useAuth: () => ({ isLoaded: true, isSignedIn: true, userId: "u1", getToken: async () => null, signOut: vi.fn() }),
  useUser: () => ({ isLoaded: true, isSignedIn: true, user: { id: "u1", primaryEmailAddress: { emailAddress: "a@example.com" } } }),
  useSession: () => ({ isLoaded: true, session: null }),
  SignedIn: ({ children }: { children: React.ReactNode }) => children,
  SignedOut: () => null,
  ClerkProvider: ({ children }: { children: React.ReactNode }) => children,
}));
vi.mock("@/contexts/pax-rail-context", () => ({ usePaxRail: () => ({ isOpen: false, open: vi.fn(), close: vi.fn(), toggle: vi.fn() }) }));
vi.mock("@/components/layout-sidebar", () => ({ Sidebar: () => null, useSidebarCollapsed: () => ({ isCollapsed: false }) }));
vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: vi.fn(), usePageName: () => "" }));
vi.mock("@/hooks/use-scroll-restoration", () => ({ useScrollRestoration: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/usePaxNeedsYou", () => ({
  usePaxNeedsYou: () => ({ pending: [], isLoading: false, isError: false }),
  usePaxNeedsYouCount: () => ({ count: 0, isLoading: false }),
  usePaxAskActions: () => ({ approve: vi.fn(), reject: vi.fn(), revise: vi.fn(), pending: null }),
}));
vi.mock("@/components/provider-readiness-banner", () => ({ ProviderReadinessBanner: () => null, ProviderStatusIndicator: () => null }));
vi.mock("@/components/team-chat-panel", () => ({ TeamChatPanel: () => null }));
vi.mock("@/components/native-mail-panel", () => ({ NativeMailPanel: () => null }));
vi.mock("@/components/ContentReveal", () => ({ ContentReveal: ({ children }: { children: React.ReactNode }) => <>{children}</> }));

import InboxPage from "../../client/src/pages/inbox";
import DealsPage from "../../client/src/pages/deals";
import FinancePage from "../../client/src/pages/finance";
import TodayPage from "../../client/src/pages/today";
import { financeBookFigures } from "../../shared/notes/personaFinanceMetrics";

let root: Root;
let container: HTMLDivElement;

const route = (test: RegExp, body: unknown) => h.routes.push({ test, body });
/** Replace a route's answer (used to model "the retry succeeds"). */
const reroute = (test: RegExp, body: unknown) => {
  h.routes = h.routes.filter((r) => r.test.source !== test.source);
  route(test, body);
};

beforeEach(() => {
  h.limited = null;
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (q: string) => ({ matches: false, media: q, onchange: null, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, dispatchEvent: () => false }),
  });
  (globalThis as any).ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  (globalThis as any).IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };
  Element.prototype.scrollIntoView = () => {};
  h.routes = [];
  h.calls = [];
  h.client.clear();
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
  await act(async () => root.render(<QueryClientProvider client={h.client}>{page}</QueryClientProvider>));
  await settle();
}
const text = () => (container.textContent ?? "").replace(/\s+/g, " ");
const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
async function click(el: Element | null) {
  expect(el, "the retry control must exist").not.toBeNull();
  await act(async () => (el as HTMLElement).click());
  await settle();
}

// ── Inbox ───────────────────────────────────────────────────────────────────
describe("Inbox: a failed unread count is not 'All caught up'", () => {
  const emptyList = { emails: [], smsConversations: [] };

  it("FAILS: says it could not check, offers a retry, and never says caught up; the retry recovers", async () => {
    route(/\/api\/inbox\/unified/, emptyList);
    await mount(<InboxPage />);
    expect(text()).toContain("Couldn't check");
    expect(text()).not.toContain("All caught up");
    expect(text()).not.toContain("Nothing waiting");
    reroute(/\/api\/inbox\/unread-count/, { count: 3 });
    await click(byId("inbox-unread-retry-button"));
    expect(text()).toContain("3");
    expect(text()).toContain("unread messages");
    expect(byId("inbox-unread-retry-button")).toBeNull();
  });

  it("EMPTY: a real zero count still reads 'All caught up'", async () => {
    route(/\/api\/inbox\/unified/, emptyList);
    route(/\/api\/inbox\/unread-count/, { count: 0 });
    await mount(<InboxPage />);
    expect(text()).toContain("All caught up.");
    expect(text()).not.toContain("Couldn't check");
    expect(byId("inbox-unread-retry-button")).toBeNull();
  });
});

// ── Deals ───────────────────────────────────────────────────────────────────
describe("Deals: failed totals are not 0 / $0", () => {
  const dealsPage = { data: [], total: 0, page: 1, pageSize: 25, totalPages: 0 };
  const zeros = { totals: { totalDeals: 0, acquisitions: 0, dispositions: 0, totalPipelineValue: 0, closedValue: 0, stalledCount: 0, warningCount: 0 }, stages: [] };

  it("FAILS (list loads, totals do not): tiles show an em dash, a totals error with retry shows, and the retry recovers", async () => {
    route(/\/api\/deals\?/, dealsPage);
    await mount(<DealsPage />);
    for (const id of ["text-acquisitions", "text-dispositions", "text-pipeline-value", "text-closed-value"]) {
      expect(byId(id)?.textContent, id).toBe("—");
    }
    expect(byId("error-state-deals-totals")).not.toBeNull();
    reroute(/\/api\/deals\/aggregates/, { ...zeros, totals: { ...zeros.totals, acquisitions: 4 } });
    await click(byId("error-state-deals-totals-retry-button"));
    expect(byId("text-acquisitions")?.textContent).toBe("4");
    expect(byId("error-state-deals-totals")).toBeNull();
  });

  it("FAILS (everything): the list's own error with retry shows, and no tile claims a zero", async () => {
    await mount(<DealsPage />);
    expect(byId("error-state-deals")).not.toBeNull();
    expect(byId("error-state-deals-retry-button")).not.toBeNull();
    expect(byId("text-acquisitions")).toBeNull();
  });

  it("EMPTY: real zero totals still read 0 and $0, with no error", async () => {
    route(/\/api\/deals\?/, dealsPage);
    route(/\/api\/deals\/aggregates/, zeros);
    await mount(<DealsPage />);
    expect(byId("text-acquisitions")?.textContent).toBe("0");
    expect(byId("text-pipeline-value")?.textContent).toContain("$0");
    expect(byId("error-state-deals-totals")).toBeNull();
  });

  // 2026-12-21: /deals?type= filtered the 25 rows on screen, so a page without
  // that type read as "no deals yet" under totals that counted some.
  describe("?type= scopes the whole book, not the page on screen", () => {
    afterEach(() => window.history.replaceState({}, "", "/"));

    it("asks the server for the type, and an empty answer is an empty view, not a new account", async () => {
      window.history.replaceState({}, "", "/deals?type=disposition");
      route(/\/api\/deals\?(?!.*type=)/, { ...dealsPage, data: [{ id: 1, type: "acquisition", status: "negotiating" }], total: 60 });
      route(/\/api\/deals\?.*type=disposition/, dealsPage);
      route(/\/api\/deals\/aggregates/, zeros);
      await mount(<DealsPage />);
      expect(h.calls.some((u) => /\/api\/deals\?.*type=disposition/.test(u))).toBe(true);
      expect(byId("empty-state-deals-filtered")?.textContent).toContain("No disposition");
      expect(text()).not.toContain("working show up here");
      await click(byId("button-show-all-deals"));
      expect(byId("empty-state-deals-filtered")).toBeNull();
      expect(h.calls.some((u) => /\/api\/deals\?(?!.*type=)/.test(u))).toBe(true);
    });

    it("a type the server does not know reads as every deal, and a book with none is still the first-run state", async () => {
      window.history.replaceState({}, "", "/deals?type=nonsense");
      route(/\/api\/deals\?/, dealsPage);
      route(/\/api\/deals\/aggregates/, zeros);
      await mount(<DealsPage />);
      expect(h.calls.some((u) => u.includes("nonsense"))).toBe(false);
      expect(text()).toContain("working show up here");
    });
  });
});

// ── Finance ─────────────────────────────────────────────────────────────────
describe("Finance: failed notes are not 'No notes serviced yet' or $0.00", () => {
  it("FAILS: tiles show an em dash, the empty state and its create CTA are absent, a retry shows and recovers", async () => {
    await mount(<FinancePage />);
    for (const id of ["text-active-notes", "text-portfolio-value", "text-monthly-income", "text-total-principal"]) {
      expect(byId(id)?.textContent, id).toBe("—");
    }
    expect(text()).not.toContain("No notes serviced yet");
    expect(byId("finance-create-note")).toBeNull();
    expect(byId("text-notes-unavailable")).not.toBeNull();
    route(/\/api\/notes(\?|$)/, []);
    // Finance carries several alerts that share a default test id; the notes
    // retry is the one inside the "Failed to load notes" alert.
    const notesAlert = [...container.querySelectorAll<HTMLElement>('[role="alert"]')].find((a) => a.textContent?.includes("Failed to load notes"));
    expect(notesAlert, "the notes error alert").toBeDefined();
    await click(notesAlert!.querySelector('[data-testid$="-retry-button"]'));
    expect(byId("text-notes-unavailable")).toBeNull();
    expect(text()).toContain("No notes serviced yet");
  });

  it("EMPTY: a real empty book still shows 0, $0.00 and the empty state with its create CTA", async () => {
    route(/\/api\/notes(\?|$)/, []);
    // The tiles read the server's whole-book figures (DEFECT-0171); an empty
    // book is the same arithmetic over no notes.
    route(/\/api\/notes\/finance-figures/, financeBookFigures([], new Date()));
    await mount(<FinancePage />);
    expect(byId("text-active-notes")?.textContent).toBe("0");
    expect(byId("text-portfolio-value")?.textContent).toContain("$0");
    expect(text()).toContain("No notes serviced yet");
    expect(byId("finance-create-note")).not.toBeNull();
    expect(byId("text-notes-unavailable")).toBeNull();
  });

  // DEFECT-0171: the tiles are the server's whole-book figures. The list is
  // capped at 5,000 newest notes; a sum over it dropped the oldest.
  const WHOLE_BOOK = (() => {
    const old = Array.from({ length: 3 }, () => ({ status: "active", nextPaymentDate: "2000-01-01", currentBalance: "50000", monthlyPayment: "500", originalPrincipal: "60000" }));
    const recent = Array.from({ length: 5000 }, () => ({ status: "active", nextPaymentDate: "2999-01-01", currentBalance: "1000", monthlyPayment: "10", originalPrincipal: "2000" }));
    return { ...financeBookFigures([...old, ...recent], new Date()), sampleNotesExcluded: 0 };
  })();

  it("WHOLE BOOK: every tile is the server's whole-book figure, not a sum over the loaded list", async () => {
    route(/\/api\/notes(\?|$)/, []);
    route(/\/api\/notes\/finance-figures/, WHOLE_BOOK);
    await mount(<FinancePage />);
    expect(h.calls).toContain("/api/notes/finance-figures");
    expect(byId("text-active-notes")?.textContent).toBe("5003");
    expect(byId("text-portfolio-value")?.textContent).toBe("$5,150,000.00");
    expect(byId("text-portfolio-value-scope")?.textContent).toContain("$150,000.00 of it late");
    // Performing only: the three late oldest notes are left out.
    expect(byId("text-monthly-income")?.textContent).toBe("$50,000.00");
    expect(byId("text-monthly-income-scope")?.textContent).toContain("3 late not counted");
    expect(byId("text-total-principal")?.textContent).toBe("$10,180,000.00");
    // No sample notes were left out, so the tiles say nothing about samples.
    expect(byId("text-finance-tiles-sample-excluded")).toBeNull();
  });

  // Founder ruling 2026-12-20, item 6: the tiles are the REAL book only, and
  // say how many "Try with sample data" notes they leave out.
  it("SAMPLES: the tiles say how many sample notes the server left out of them", async () => {
    route(/\/api\/notes(\?|$)/, []);
    route(/\/api\/notes\/finance-figures/, { ...WHOLE_BOOK, sampleNotesExcluded: 3 });
    await mount(<FinancePage />);
    expect(byId("text-active-notes")?.textContent).toBe("5003");
    expect(byId("text-finance-tiles-sample-excluded")?.textContent).toContain("3 sample notes left out of these figures");
  });

  // Founder ruling 2026-12-20, item 6: sample notes stay in the LIST, labelled
  // — the server marks each row `isSample` (GET /api/notes) and the row says so.
  it("SAMPLE ROWS: a sample note stays in the list with a Sample badge; a real note carries none", async () => {
    const row = (id: number, isSample: boolean) => ({
      id, organizationId: 1, propertyId: 100 + id, borrowerId: null, status: "active",
      originalPrincipal: "1000", currentBalance: "900", interestRate: "8", termMonths: 60, monthlyPayment: "20",
      startDate: "2026-01-01T00:00:00.000Z", firstPaymentDate: "2026-02-01T00:00:00.000Z", nextPaymentDate: "2999-01-01T00:00:00.000Z",
      originatingDealId: null, isSample,
    });
    route(/\/api\/notes(\?|$)/, [row(1, true), row(2, false)]);
    route(/\/api\/notes\/finance-figures/, WHOLE_BOOK);
    await mount(<FinancePage />);
    // Both rows are listed (samples are not dropped from the list) ...
    expect(byId("row-note-1")).not.toBeNull();
    expect(byId("row-note-2")).not.toBeNull();
    expect(byId("card-note-1")).not.toBeNull();
    // ... and only the sample carries the label, on the table row and the phone card.
    const badges = [...container.querySelectorAll('[data-testid="badge-note-sample-1"]')];
    expect(badges).toHaveLength(2);
    expect(badges.every((b) => b.textContent === "Sample")).toBe(true);
    expect(byId("row-note-1")!.querySelector('[data-testid="badge-note-sample-1"]')).not.toBeNull();
    expect(byId("card-note-1")!.querySelector('[data-testid="badge-note-sample-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="badge-note-sample-2"]')).toBeNull();
  });

  it("FIGURES FAIL: the list reads but the totals do not: tiles show an em dash and a retry, never $0; the retry recovers", async () => {
    route(/\/api\/notes(\?|$)/, []);
    await mount(<FinancePage />);
    for (const id of ["text-active-notes", "text-portfolio-value", "text-monthly-income", "text-total-principal"]) {
      expect(byId(id)?.textContent, id).toBe("—");
    }
    expect(byId("finance-figures-tiles-error")).not.toBeNull();
    route(/\/api\/notes\/finance-figures/, WHOLE_BOOK);
    await click(byId("finance-figures-tiles-error")!.querySelector('[data-testid$="-retry-button"]'));
    expect(byId("finance-figures-tiles-error")).toBeNull();
    expect(byId("text-active-notes")?.textContent).toBe("5003");
  });
});

// ── Today ───────────────────────────────────────────────────────────────────
describe("Today: a failed read is not the first-run card", () => {
  const stats = (n: number) => ({ totalLeads: n, activeLeads: n, activeDeals: 0, activeProperties: n, activeNotes: 0, monthlyRevenue: 0, recentActivity: [] });
  const today = (hasAnyData: boolean) => ({
    queue: [], brief: null, cash: { cashOnHand: 0, openDealsValue: 0, openDealsCount: 0, pendingPayments30: 0, lateCount: 0 }, activity: [],
    meta: { pendingDecisionCount: 0, hasAnyData, generatedAt: new Date().toISOString() },
  });

  it("FAILS: shows one 'couldn't load' state with a retry, never the first-run card; the retry recovers", async () => {
    await mount(<TodayPage />);
    expect(text()).not.toContain("Ready to find your first deal?");
    expect(text()).not.toContain("Add your first parcel");
    expect(byId("today-query-error")).not.toBeNull();
    expect(byId("today-query-error-retry-button")).not.toBeNull();
    route(/\/api\/dashboard\/stats/, stats(5));
    route(/\/api\/leads/, []);
    route(/\/api\/properties/, []);
    route(/\/api\/today/, today(true));
    await click(byId("today-query-error-retry-button"));
    expect(byId("today-query-error")).toBeNull();
    expect(text()).not.toContain("Ready to find your first deal?");
  });

  it("429: says it has not loaded, with the server's wait, not 'can't reach our servers'", async () => {
    h.limited = { retryAfter: "17" };
    await mount(<TodayPage />);
    const banner = byId("today-query-error");
    expect(banner).not.toBeNull();
    // 2026-12-21: the wording scolded a person for opening pages ("Slow down", "Too many refreshes").
    expect(byId("today-query-error-description")?.textContent).toContain("This hasn't loaded yet. Try again in 17 seconds");
    expect(text()).not.toContain("can't reach");
    expect(text()).not.toContain("Ready to find your first deal?");
    expect(byId("today-query-error-retry-button")).not.toBeNull();
  });

  it("429 on a read OTHER than /api/today still names the rate limit (the banner explains the read that failed)", async () => {
    route(/\/api\/leads/, []);
    route(/\/api\/properties/, []);
    route(/\/api\/today/, today(false));
    h.limited = { retryAfter: "8", only: /\/api\/dashboard\/stats/ };
    await mount(<TodayPage />);
    expect(byId("today-query-error-description")?.textContent).toContain("Try again in 8 seconds");
    expect(text()).not.toContain("Ready to find your first deal?");
  });

  it("EMPTY: a genuinely new account (every read succeeds with nothing) still gets the first-run card", async () => {
    route(/\/api\/dashboard\/stats/, stats(0));
    route(/\/api\/leads/, []);
    route(/\/api\/properties/, []);
    route(/\/api\/today/, today(false));
    await mount(<TodayPage />);
    expect(text()).toContain("Ready to find your first deal?");
    expect(byId("today-query-error")).toBeNull();
  });

  // DEFECT-0276 (8): when the server cannot tell the real book from the
  // sample one it withholds the money (cash: null). The strip must say so,
  // and draw no figure at all — not "—", not "0 active".
  const withCash = (cash: unknown) => ({ ...today(true), cash, cashUnavailable: cash === null });
  const mountWith = async (cash: unknown) => {
    route(/\/api\/dashboard\/stats/, stats(5));
    route(/\/api\/leads/, []);
    route(/\/api\/properties/, []);
    route(/\/api\/today/, withCash(cash));
    await mount(<TodayPage />);
  };

  it("WITHHELD: money the server could not separate from the sample book reads 'unavailable', with no figure drawn", async () => {
    await mountWith(null);
    const strip = byId("section-cash-strip");
    expect(strip, "the cash strip still renders its section").not.toBeNull();
    expect(byId("cash-strip-unavailable")?.textContent).toContain("Money figures are unavailable right now");
    const stripText = (strip?.textContent ?? "").replace(/\s+/g, " ");
    expect(stripText).not.toMatch(/\$|—|\bactive\b|Open deals|Pending payments|Note payments due|Cash position/);
    expect(byId("today-query-error")).toBeNull();
    expect(text()).not.toContain("Ready to find your first deal?");
    // The persona lede is built on the same figures: it is not drawn, so it
    // cannot say "No deals in flight yet" about a book nobody measured.
    expect(container.querySelector('[data-testid^="today-lede-"]')).toBeNull();
    expect(text()).not.toContain("No deals in flight yet");
  });

  it("control: real figures draw the metrics and no 'unavailable' line", async () => {
    await mountWith({ cashOnHand: 1200, openDealsValue: 50000, openDealsCount: 2, pendingPayments30: 800, lateCount: 0 });
    expect(byId("cash-strip-unavailable")).toBeNull();
    const stripText = (byId("section-cash-strip")?.textContent ?? "").replace(/\s+/g, " ");
    expect(stripText).toContain("Open deals");
    expect(stripText).toContain("2 active");
    expect(stripText).toMatch(/\$1,200/);
    expect(byId("today-lede-land_investor")?.textContent).toContain("2 deals in flight");
  });
});
