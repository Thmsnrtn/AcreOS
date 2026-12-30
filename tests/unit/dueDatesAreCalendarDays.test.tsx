// @vitest-environment jsdom
/**
 * Borrower portal hunt 2026-12-21, finding 5, on the lender's side. A due date
 * is a calendar day stored at midnight UTC. The Finance page formatted it in
 * the viewer's zone, a day early anywhere west of UTC, and "past due" was
 * counted from the clock, so a payment due today was late by the evening.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ client: null as unknown as QueryClient, routes: {} as Record<string, unknown>, tz: "America/Chicago" }));

const respond = (url: string) =>
  url in h.routes
    ? new Response(JSON.stringify(h.routes[url]), { status: 200, headers: { "Content-Type": "application/json" } })
    : new Response(JSON.stringify({ error: "x", message: "x" }), { status: 500, headers: { "Content-Type": "application/json" } });

vi.mock("@/lib/queryClient", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { QueryClient } = await import("@tanstack/react-query");
  const read = async (url: string) => {
    const res = respond(url);
    if (!res.ok) throw new Error(`${res.status}: x`);
    return res;
  };
  h.client = new QueryClient({
    defaultOptions: { queries: { retry: false, queryFn: async ({ queryKey }) => (await read(queryKey.filter((k) => typeof k === "string").join(""))).json() } },
  });
  return { ...actual, queryClient: h.client, apiRequest: async (_m: string, u: string) => read(u), fetchJsonArray: async (u: string) => (await read(u)).json() };
});
vi.mock("@clerk/react", () => ({
  useClerk: () => ({ signOut: vi.fn(), session: null, loaded: true }),
  useAuth: () => ({ isLoaded: true, isSignedIn: true, userId: "u1", getToken: async () => null, signOut: vi.fn() }),
  useUser: () => ({ isLoaded: true, isSignedIn: true, user: { id: "u1" } }),
  useSession: () => ({ isLoaded: true, session: null }),
}));
vi.mock("@/contexts/pax-rail-context", () => ({ usePaxRail: () => ({ isOpen: false, open: vi.fn(), close: vi.fn(), toggle: vi.fn() }) }));
vi.mock("@/components/layout-sidebar", () => ({ Sidebar: () => null, useSidebarCollapsed: () => ({ isCollapsed: false }) }));
// 2026-12-28: the lender's day is `orgToday`, which reads the organization's row.
vi.mock("../../server/db", () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ timezone: h.tz }] }) }) }) },
}));

// The page is loaded by a viewer west of UTC. A date formatter is built once,
// when its module loads, so changing the zone inside a test cannot reach one
// that forgot to name UTC.
const originalZone = vi.hoisted(() => {
  const at = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  return at;
});

import FinancePage from "../../client/src/pages/finance";
import { calendarDaysUntil, viewerCalendarDay } from "../../client/src/lib/calendar-date";
import { buildNoteCreatePayload } from "../../client/src/lib/note-create-form";
import { deriveServicedDelinquency } from "../../server/services/notes/servicedDelinquency";
import { lenderCalendarDay } from "../../server/services/notes/lenderCalendarDay";
import { financeBookFigures } from "../../shared/notes/personaFinanceMetrics";
import { installmentsDueCents } from "../../shared/notes/installmentDue";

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
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => respond(String(input)));
  h.client.clear();
  h.routes = {};
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  process.env.TZ = originalZone;
});

const NOTE = {
  id: 7, organizationId: 5, status: "active", borrowerId: null, propertyId: null, originalPrincipal: "10000.00", currentBalance: "9000.00",
  interestRate: "10", termMonths: 24, monthlyPayment: "500.00", nextPaymentDate: "2027-01-01T00:00:00.000Z",
  startDate: "2026-12-01T00:00:00.000Z", firstPaymentDate: "2027-01-01T00:00:00.000Z", amortizationSchedule: [],
};

describe("the lender's Finance page", () => {
  for (const zone of ["America/Los_Angeles", "UTC", "Pacific/Auckland"]) {
    it(`shows the due date that is stored, in ${zone}`, async () => {
      process.env.TZ = zone;
      h.routes = { "/api/notes": [NOTE], "/api/notes/finance-figures": { ...financeBookFigures([NOTE] as never, viewerCalendarDay()), sampleNotesExcluded: 0 } };
      await act(async () => root.render(<QueryClientProvider client={h.client}><FinancePage /></QueryClientProvider>));
      await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
      expect(container.textContent).toContain("Jan 1, 2027");
      expect(container.textContent).not.toContain("Dec 31, 2026");
      expect(container.textContent).not.toContain("Jan 2, 2027");
    });
  }

  it("calls a payment due today 'Due today' all evening, and late the next day", async () => {
    process.env.TZ = "America/Chicago";
    h.routes = { "/api/notes": [NOTE] };
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-02T03:00:00Z") }); // Jan 1, 9pm in Chicago
    await act(async () => root.render(<QueryClientProvider client={h.client}><FinancePage /></QueryClientProvider>));
    await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
    expect(container.textContent).toContain("Due today");
    expect(container.textContent).not.toContain("1 day late");
    vi.setSystemTime(new Date("2027-01-02T07:00:00Z")); // Jan 2, 1am
    expect(calendarDaysUntil(NOTE.nextPaymentDate)).toBe(-1);
  });
});

describe("the server's figures behind it", () => {
  it("measure against the lender's calendar day", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-02T03:00:00Z") });
    h.tz = "America/Chicago";
    expect((await lenderCalendarDay(5)).toISOString()).toBe("2027-01-01T00:00:00.000Z");
    h.tz = "UTC";
    expect((await lenderCalendarDay(5)).toISOString()).toBe("2027-01-02T00:00:00.000Z");
  });

  it("an installment due today is not past due, whatever time of day it was stored with", () => {
    const today = new Date("2027-01-01T00:00:00Z");
    const schedule = [{ dueDate: "2026-12-01T00:00:00Z" }, { dueDate: "2027-01-01T00:00:00Z" }];
    const on = (nextPaymentDate: string, asOf = today) => deriveServicedDelinquency({ status: "active", nextPaymentDate, amortizationSchedule: schedule }, asOf);
    expect(on("2027-01-01T00:00:00Z").daysDelinquent).toBe(0);
    // December is missed; January is due today, so one installment is past due.
    expect(on("2026-12-01T00:00:00Z")).toMatchObject({ daysDelinquent: 31, installmentsPastDue: 1 });
    // Stored at 5pm: the next day is one day late, not none.
    expect(on("2026-12-31T17:00:00Z").daysDelinquent).toBe(1);
  });
});

describe("a new note's first payment is one month after the day picked, in every zone", () => {
  const first = (start: string) =>
    buildNoteCreatePayload({ originalPrincipal: "1000", interestRate: "5", termMonths: 12, startDate: new Date(start), status: "active" } as never).firstPaymentDate;
  for (const zone of ["America/Los_Angeles", "America/Chicago", "UTC", "Pacific/Auckland"]) {
    it(zone, () => {
      process.env.TZ = zone;
      expect(first("2027-03-01").toISOString()).toBe("2027-04-01T00:00:00.000Z");
      expect(first("2027-01-31").toISOString()).toBe("2027-02-28T00:00:00.000Z");
      expect(first("2026-12-15").toISOString()).toBe("2027-01-15T00:00:00.000Z");
    });
  }
});

describe("several installments in a row", () => {
  it("is the installment rule applied that many times, never more than is left", () => {
    const loan = { monthlyPayment: "500.00", currentBalance: "8000.00", interestRate: "12" };
    expect(installmentsDueCents(loan, 0)).toBe(0);
    expect(installmentsDueCents(loan, 3)).toBe(150_000);
    // $700 at 1% a month: 500 (7.00 of it interest), then 207.00 + 2.07.
    expect(installmentsDueCents({ ...loan, currentBalance: "700.00" }, 3)).toBe(70_907);
    expect(installmentsDueCents({ ...loan, currentBalance: "0" }, 3)).toBe(0);
  });
});
