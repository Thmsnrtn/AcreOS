// @vitest-environment jsdom
/**
 * Create Note offers a lot that is already marked sold (2027-01-02).
 *
 * The property is required, and the picker left sold ones out, so a lot sold
 * with owner financing and marked sold first could never get its note. The
 * real Finance page, form, picker and hooks run over a faked network.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ client: null as unknown as QueryClient, notes: [] as unknown[] | null, searches: [] as string[] }));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const PROPERTIES = [
  { id: 31, address: "12 Sold Rd", county: "Costilla", state: "CO", apn: "A-31", sizeAcres: "5", status: "sold" },
  { id: 32, address: "14 Open Rd", county: "Costilla", state: "CO", apn: "A-32", sizeAcres: "5", status: "owned" },
];
const respond = (raw: string) => {
  const url = new URL(raw, "http://x");
  const one = url.pathname.match(/^\/api\/properties\/(\d+)$/);
  if (one) return json(PROPERTIES.find((p) => p.id === Number(one[1])));
  if (url.pathname === "/api/properties") {
    h.searches.push(url.search);
    const left = PROPERTIES.filter((p) => p.status !== url.searchParams.get("excludeStatus"));
    return json({ data: left, total: left.length, page: 1, pageSize: 25 });
  }
  if (url.pathname === "/api/notes" && h.notes) return json(h.notes);
  return json({ error: "x", message: "x" }, 500);
};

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
vi.mock("@/components/record-pickers", () => ({
  LeadCombobox: ({ value, onChange }: { value: number | null; onChange: (id: number) => void }) => <button type="button" data-testid="borrower" onClick={() => onChange(77)}>{String(value)}</button>,
}));

import FinancePage from "../../client/src/pages/finance";

const note = (id: number, propertyId: number, status: string) => ({
  id, organizationId: 5, status, borrowerId: null, propertyId, originalPrincipal: "18000", currentBalance: "18000", interestRate: "9", termMonths: 120,
  monthlyPayment: "228.02", lateFee: "0", gracePeriodDays: null, nextPaymentDate: "2027-01-01T00:00:00.000Z", startDate: "2026-12-01T00:00:00.000Z",
  firstPaymentDate: "2027-01-01T00:00:00.000Z", amortizationSchedule: [],
});
let root: Root;
let container: HTMLDivElement;
const settle = (ms = 150) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const $ = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
const warning = () => $("property-has-note")?.textContent ?? "";

const openPicker = async (notes: unknown[] | null) => {
  h.notes = notes;
  window.history.replaceState(null, "", "/finance?action=new");
  await act(async () => root.render(<QueryClientProvider client={h.client}><FinancePage /></QueryClientProvider>));
  await settle(300);
  await act(async () => $("select-property")!.click());
  await settle(400);
};
const choose = async (label: string) => {
  const option = options().find((o) => o.textContent!.includes(label));
  expect(option, label).toBeDefined();
  await act(async () => option!.click());
  await settle();
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }));
  class Observer { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
  vi.stubGlobal("ResizeObserver", Observer);
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => respond(String(input)));
  Element.prototype.scrollIntoView ??= () => undefined;
  h.client.clear();
  h.searches = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it("lists sold lots beside the rest, marked, and the chosen one stays marked", async () => {
  await openPicker([]);
  expect(h.searches.length).toBeGreaterThan(0);
  expect(options().map((o) => [o.textContent!.includes("12 Sold Rd"), /Sold$/.test(o.textContent!)])).toEqual([[true, true], [false, false]]);
  await choose("12 Sold Rd");
  expect($("select-property")!.textContent).toMatch(/12 Sold Rd.*Sold$/);
  expect(warning()).toBe("");
});

it("warns when the property already has a note, and names it", async () => {
  await openPicker([note(7, 31, "active"), note(8, 32, "paid_off"), note(9, 99, "active")]);
  await choose("12 Sold Rd");
  expect(warning()).toBe("This property already has a note: #7. Create another only if this is a separate loan.");
});

it("names every open one", async () => {
  await openPicker([note(7, 31, "active"), note(8, 31, "pending")]);
  await choose("12 Sold Rd");
  expect(warning()).toBe("This property already has notes: #7, #8. Create another only if this is a separate loan.");
});

it.each(["paid_off", "foreclosed"])("a note that is %s is over, so nothing is said", async (status) => {
  await openPicker([note(8, 32, status)]);
  await choose("14 Open Rd");
  expect(warning()).toBe("");
});

it("says it couldn't check when the notes can't be read", async () => {
  await openPicker(null);
  await choose("14 Open Rd");
  expect(warning()).toBe("We couldn't check whether this property already has a note.");
});
