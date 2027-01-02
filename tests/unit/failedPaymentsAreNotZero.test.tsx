// @vitest-environment jsdom
/**
 * Payments that didn't load are not payments of $0.
 *
 * Until 2026-12-31 a failed read left the loan drawer saying "Total paid:
 * $0.00" over a blank list, and the bought-note page saying "No payments
 * recorded yet. Use Record payment above to log the first one", which invites
 * a lender to enter money that is already on the books. The real pages are
 * mounted here; only the server's answers are given.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Answer = { status: number; body: unknown };
const h = vi.hoisted(() => ({ client: null as unknown as QueryClient, routes: {} as Record<string, Answer | "wait"> }));

const answer = (url: string): Response | Promise<Response> => {
  const a = h.routes[url] ?? { status: 500, body: { error: "x", message: "x" } };
  if (a === "wait") return new Promise(() => {});
  return new Response(JSON.stringify(a.body), { status: a.status, headers: { "Content-Type": "application/json" } });
};

vi.mock("@/lib/queryClient", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { QueryClient } = await import("@tanstack/react-query");
  const read = async (url: string) => {
    const res = await answer(url);
    if (!res.ok) throw new Error(`${res.status}: x`);
    return res.json();
  };
  h.client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, queryFn: ({ queryKey }) => read(queryKey.filter((k) => typeof k === "string").join("")) } },
  });
  return { ...actual, queryClient: h.client, fetchJsonArray: read };
});
const P = vi.hoisted(() => ({ persona: "land_investor" }));
vi.mock("@/hooks/use-persona", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-persona")>()),
  usePersona: () => P.persona,
}));
vi.mock("@clerk/react", () => ({
  useClerk: () => ({ signOut: vi.fn(), session: null, loaded: true }),
  useAuth: () => ({ isLoaded: true, isSignedIn: true, userId: "u1", getToken: async () => null, signOut: vi.fn() }),
  useUser: () => ({ isLoaded: true, isSignedIn: true, user: { id: "u1" } }),
  useSession: () => ({ isLoaded: true, session: null }),
}));
vi.mock("@/contexts/pax-rail-context", () => ({ usePaxRail: () => ({ isOpen: false, open: vi.fn(), close: vi.fn(), toggle: vi.fn() }) }));
vi.mock("@/components/layout-sidebar", () => ({ Sidebar: () => null, useSidebarCollapsed: () => ({ isCollapsed: false }) }));

import FinancePage from "../../client/src/pages/finance";
import NoteDetailPage from "../../client/src/pages/note-detail";
import { financeBookFigures } from "../../shared/notes/personaFinanceMetrics";
import { viewerCalendarDay } from "../../client/src/lib/calendar-date";

const ok = (body: unknown): Answer => ({ status: 200, body });
const BROKEN: Answer = { status: 500, body: { error: "X", message: "Something broke", statusCode: 500 } };
const ERROR = "error-state-note-payments";

const LOAN = {
  id: 7, organizationId: 5, status: "active", borrowerId: null, propertyId: null, originalPrincipal: "10000.00", currentBalance: "9000.00",
  interestRate: "10", termMonths: 24, monthlyPayment: "500.00", nextPaymentDate: "2027-01-01T00:00:00.000Z",
  startDate: "2026-12-01T00:00:00.000Z", firstPaymentDate: "2027-01-01T00:00:00.000Z", amortizationSchedule: [],
};
const LOAN_PAYMENT = {
  id: 31, organizationId: 5, noteId: 7, paymentDate: "2026-12-05T12:00:00.000Z", dueDate: "2026-12-05T12:00:00.000Z", amount: "500.00",
  principalAmount: "420.00", interestAmount: "80.00", feeAmount: "0", lateFeeAmount: "0", status: "completed", paymentMethod: "check",
};
const BOUGHT_ID = "7af34fd6-7397-479e-9718-49aea0529c19";
const BOUGHT = {
  id: BOUGHT_ID, organizationId: 5, noteNumber: "N-12", status: "performing", payerName: "Ada Payer", payerAddress: null, payerTinType: null,
  originalBalanceCents: 1000000, currentBalanceCents: 900000, purchasePriceCents: 800000, interestRatePercent: "10", termMonths: 24,
  monthlyPaymentCents: 50000, originationDate: "2026-01-01", maturityDate: "2028-01-01", acquisitionDate: "2026-06-01", paidThroughDate: "2026-12-01",
  nextPaymentDate: "2027-01-01", nextPaymentDateReason: null, daysDelinquent: 0, delinquencyStatus: "current", agingReason: null, gracePeriodDays: 10,
  unappliedBalanceCents: 0, lateFeeAdvisory: null, firstPaymentDate: "2026-02-01", ending: null, originalLender: null, assignmentDocS3Key: null,
  insuranceStatus: "verified", insuranceCarrier: null, insurancePolicyNumber: null, insuranceExpiresAt: null, insuranceAnnualPremiumCents: null,
  taxEscrowEnabled: false, taxEscrowBalanceCents: 0, taxDisbursementDueDate: null, taxDisbursementAmountCents: null, taxAuthorityName: null,
  notes: null, servicingArrangement: "self", isConsumerPurpose: false, collateralIsDwelling: false,
  createdAt: "2026-06-01T00:00:00.000Z", updatedAt: "2026-06-01T00:00:00.000Z",
};
const BOUGHT_PAYMENT = {
  id: "p1", noteId: BOUGHT_ID, paymentDate: "2026-12-05", principalCents: 42000, interestCents: 8000, escrowCents: 0, lateFeeCents: 0,
  unappliedCents: 0, paymentType: "regular", originalPaymentId: null, paymentMethod: "check", referenceNumber: "1099", notes: null, createdAt: "2026-12-05T12:00:00.000Z",
};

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
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => answer(String(input)));
  h.client.clear();
  h.routes = {
    "/api/notes": ok([LOAN]),
    "/api/notes/finance-figures": ok({ ...financeBookFigures([LOAN] as never, viewerCalendarDay()), sampleNotesExcluded: 0 }),
    "/api/notes/7/borrower-messages": ok([]),
    "/api/notes/7/borrower-messages/unread-count": ok({ count: 0 }),
    [`/api/notes/${BOUGHT_ID}`]: ok({ note: BOUGHT }),
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const settle = (ms = 80) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const at = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const text = () => document.body.textContent ?? "";
async function open(url: string, page: React.ReactElement, there: () => void) {
  window.history.replaceState(null, "", url);
  await act(async () => root.render(<QueryClientProvider client={h.client}>{page}</QueryClientProvider>));
  await vi.waitFor(async () => { await settle(20); there(); }, { timeout: 20_000 });
}
async function retry() {
  await act(async () => at(ERROR)!.querySelector<HTMLButtonElement>('[data-testid$="-retry-button"]')!.click());
  await settle();
}

describe("a loan's drawer on Finance", () => {
  const URL = "/api/payments?noteId=7";
  const total = () => at("text-total-paid")?.textContent;
  const openLoan = () => open("/finance?note=7", <FinancePage />, () => expect(at("text-total-paid")).not.toBeNull());

  it("says the payments didn't load, gives no total, and a retry shows them", async () => {
    h.routes[URL] = BROKEN;
    await openLoan();
    await settle();
    expect(at(ERROR)).not.toBeNull();
    expect(total()).toBe("Total paid: —");
    expect(at("list-payments-mobile")).toBeNull();

    h.routes[URL] = ok([LOAN_PAYMENT]);
    await retry();
    expect(at(ERROR)).toBeNull();
    expect(total()).toBe("Total paid: $500.00");
    expect(at("row-payment-31")).not.toBeNull();
  });

  it("while they load there is no total either", async () => {
    h.routes[URL] = "wait";
    await openLoan();
    expect(total()).toBe("Total paid: —");
    expect(at(ERROR)).toBeNull();
  });

  it("a loan with no payments says so and totals $0.00", async () => {
    h.routes[URL] = ok([]);
    await openLoan();
    await settle();
    expect(total()).toBe("Total paid: $0.00");
    expect(text()).toContain("No payments recorded yet.");
    expect(at(ERROR)).toBeNull();
  });
});

describe("Finance's four note totals", () => {
  afterEach(() => {
    P.persona = "land_investor";
  });
  const openFinance = (notes: unknown[]) => {
    h.routes["/api/notes"] = ok(notes);
    return open("/finance", <FinancePage />, () => expect(h.client.isFetching({ queryKey: ["/api/notes"] })).toBe(0));
  };

  it("show to a landlord only once they carry a note", async () => {
    P.persona = "landlord";
    await openFinance([]);
    await settle();
    expect(at("text-active-notes")).toBeNull();
    await act(async () => root.unmount());
    root = createRoot(container);
    h.client.clear();
    await openFinance([LOAN]);
    await vi.waitFor(async () => { await settle(20); expect(at("text-active-notes")).not.toBeNull(); }, { timeout: 20_000 });
  });

  it("always show to someone who carries notes for a living", async () => {
    await openFinance([]);
    await vi.waitFor(async () => { await settle(20); expect(at("text-active-notes")).not.toBeNull(); }, { timeout: 20_000 });
  });
});

describe("a bought note's own page", () => {
  const URL = `/api/notes/${BOUGHT_ID}/payments`;
  const openNote = () => open(`/notes/${BOUGHT_ID}`, <NoteDetailPage />, () => expect(text()).toContain("Ada Payer"));

  it("never asks for the first payment when the list didn't load, and a retry shows it", async () => {
    h.routes[URL] = BROKEN;
    await openNote();
    await settle();
    expect(at(ERROR)).not.toBeNull();
    expect(text()).not.toContain("No payments recorded yet");

    h.routes[URL] = ok({ payments: [BOUGHT_PAYMENT] });
    await retry();
    expect(at(ERROR)).toBeNull();
    expect(text()).toContain("Totals · 1 payment");
  });

  it("nor while the list is still loading", async () => {
    h.routes[URL] = "wait";
    await openNote();
    expect(text()).not.toContain("No payments recorded yet");
    expect(at(ERROR)).toBeNull();
  });

  it("a note with no payments still says so", async () => {
    h.routes[URL] = ok({ payments: [] });
    await openNote();
    await settle();
    expect(text()).toContain("No payments recorded yet");
    expect(at(ERROR)).toBeNull();
  });
});
