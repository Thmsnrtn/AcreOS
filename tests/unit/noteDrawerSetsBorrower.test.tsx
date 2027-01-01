// @vitest-environment jsdom
/**
 * Setting who owes a note, and its late-fee terms, from the Finance note
 * drawer. `PUT /api/notes/:id` accepted all three and no screen called it, so a
 * note carried from a sale could never be given a borrower. The real Finance
 * page, drawer, control and hook run over a faked network; only the lead
 * picker is replaced.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  client: null as unknown as QueryClient,
  routes: {} as Record<string, unknown>,
  puts: [] as Array<[string, unknown]>,
  answer: null as { status: number; body: unknown } | null,
  deletes: [] as string[],
  toasts: [] as Array<{ title?: string; description?: string }>,
}));
vi.mock("@/hooks/use-toast", () => {
  const toast = (t: { title?: string; description?: string }) => h.toasts.push(t);
  return { toast, useToast: () => ({ toast, toasts: [], dismiss: () => undefined }) };
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const respond = (url: string) => (url in h.routes ? json(h.routes[url]) : json({ error: "x", message: "x" }, 500));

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

const NOTE = {
  id: 7, organizationId: 5, status: "pending", borrowerId: null as number | null, propertyId: null, originalPrincipal: "18000", currentBalance: "18000",
  interestRate: "9", termMonths: 120, monthlyPayment: "228.02", lateFee: "0", gracePeriodDays: null as number | null, nextPaymentDate: "2027-01-01T00:00:00.000Z",
  startDate: "2026-12-01T00:00:00.000Z", firstPaymentDate: "2027-01-01T00:00:00.000Z", amortizationSchedule: [],
};
let root: Root;
let container: HTMLDivElement;
const settle = (ms = 150) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const click = async (id: string) => { await act(async () => $(id)!.click()); await settle(50); };
const type = (id: string, value: string) =>
  act(async () => {
    const input = $<HTMLInputElement>(id)!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });

const open = async (note: typeof NOTE, canEditNotes = true) => {
  h.routes = { "/api/notes": [note], "/api/me/permissions": { role: canEditNotes ? "member" : "viewer", permissions: { canEditNotes } } };
  window.history.replaceState(null, "", "/finance?note=7");
  await act(async () => root.render(<QueryClientProvider client={h.client}><FinancePage /></QueryClientProvider>));
  await settle(300);
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: false, media: q, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }));
  class Observer { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } }
  vi.stubGlobal("ResizeObserver", Observer);
  vi.stubGlobal("IntersectionObserver", Observer);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "DELETE") {
      h.deletes.push(String(input));
      return h.answer ? json(h.answer.body, h.answer.status) : new Response(null, { status: 204 });
    }
    if (init?.method !== "PUT") return respond(String(input));
    h.puts.push([String(input), JSON.parse(String(init.body))]);
    return h.answer ? json(h.answer.body, h.answer.status) : json({});
  });
  h.client.clear();
  h.puts = [];
  h.deletes = [];
  h.toasts = [];
  h.answer = null;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it("gives a note its first borrower and late-fee terms, and shows them once saved", async () => {
  await open(NOTE);
  expect(document.body.textContent).toContain("No borrower linked");
  expect(document.body.textContent).toContain("None stated");
  await click("button-edit-note-borrower");
  await click("borrower");
  await type("input-note-late-fee", "35");
  await type("input-note-grace-days", "10");
  h.routes["/api/notes"] = [{ ...NOTE, borrowerId: 77, lateFee: "35.00", gracePeriodDays: 10 }];
  await click("button-save-note-borrower");
  await settle();
  expect(h.puts).toEqual([["/api/notes/7", { borrowerId: 77, lateFee: "35.00", gracePeriodDays: 10 }]]);
  expect($("button-save-note-borrower")).toBeNull();
  expect(document.body.textContent).toContain("$35.00");
  expect(document.body.textContent).toContain("10 days");
});

it("sends only what was changed, and a cleared grace period as none", async () => {
  await open({ ...NOTE, borrowerId: 12, lateFee: "25", gracePeriodDays: 15 });
  await click("button-edit-note-borrower");
  expect($("borrower")!.textContent).toBe("12");
  await type("input-note-grace-days", "");
  await click("button-save-note-borrower");
  expect(h.puts).toEqual([["/api/notes/7", { gracePeriodDays: null }]]);
});

it("shows the server's own reason when the borrower may not be changed, and keeps the form open", async () => {
  const message = "The borrower on this note can't be changed: they have payments on it.";
  h.answer = { status: 409, body: { error: "CONFLICT", message, statusCode: 409 } };
  await open({ ...NOTE, borrowerId: 12 });
  await click("button-edit-note-borrower");
  await click("borrower");
  await click("button-save-note-borrower");
  expect($("text-note-borrower-refused")!.textContent).toBe(message);
  expect($("text-note-borrower-refused")!.getAttribute("role")).toBe("alert");
  expect($("checkbox-records-are-theirs")).toBeNull();
  expect($("button-save-note-borrower")).not.toBeNull();
});

it("asks whose the records on the note are, and sends the answer only once it is given", async () => {
  const message = "This note already has payments on it. The borrower you choose will be able to see them. Confirm that they belong to this person.";
  h.answer = { status: 409, body: { error: "CONFLICT", message, details: { code: "BORROWER_RECORDS_UNCONFIRMED" }, statusCode: 409 } };
  await open(NOTE);
  await click("button-edit-note-borrower");
  expect($("checkbox-records-are-theirs")).toBeNull();
  await click("borrower");
  await click("button-save-note-borrower");
  expect($("text-note-borrower-refused")!.textContent).toBe(message);
  expect($<HTMLButtonElement>("button-save-note-borrower")!.disabled).toBe(true);
  await click("checkbox-records-are-theirs");
  h.answer = null;
  await click("button-save-note-borrower");
  expect(h.puts).toEqual([["/api/notes/7", { borrowerId: 77 }], ["/api/notes/7", { borrowerId: 77, recordsAreTheirs: true }]]);
});

it("does not send a grace period that is not a number of days", async () => {
  await open(NOTE);
  await click("button-edit-note-borrower");
  await type("input-note-grace-days", "2.5");
  await click("button-save-note-borrower");
  expect(h.puts).toEqual([]);
  expect($("input-note-grace-days")!.getAttribute("aria-invalid")).toBe("true");
});

it("is not offered to someone who may only look", async () => {
  await open(NOTE, false);
  expect(document.body.textContent).toContain("Grace period:");
  expect($("button-edit-note-borrower")).toBeNull();
});

it("the delete dialog says what really happens, and a refusal shows the server's reason", async () => {
  await open({ ...NOTE, borrower: { firstName: "Bo", lastName: "Rrower" } } as typeof NOTE);
  await click("button-delete-note");
  const words = $("confirm-dialog-description")!.textContent!;
  expect(words).toBe("The note for Bo Rrower comes off your Finance page, autopay on it stops, and the borrower can't open it in their portal. Payments already recorded are kept. You can't undo this yourself.");

  const message = "An autopay debit on this note is still clearing, so the note can't be deleted yet.";
  h.answer = { status: 409, body: { error: "CONFLICT", message, statusCode: 409 } };
  await click("button-confirm-action");
  await settle();
  expect(h.deletes).toEqual(["/api/notes/7"]);
  expect(h.toasts).toMatchObject([{ title: "The note wasn't deleted", description: message }]);
  expect($("button-delete-note"), "the note is still there").not.toBeNull();
});
