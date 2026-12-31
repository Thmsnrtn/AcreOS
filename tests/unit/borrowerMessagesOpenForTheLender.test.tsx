// @vitest-environment jsdom
/**
 * A borrower writes from their portal and the lender can read and answer it.
 *
 * Found 2026-12-30 by walking the app at phone width with real records: the
 * notice linked to the bought-note page ("Note not found") and the thread was
 * drawn only there, for notes whose payers have no portal. No screen showed a
 * borrower's message. The real pages are mounted here; only the server's
 * answers are given.
 */
import React, { act } from "react";
import fs from "node:fs";
import path from "node:path";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stripComments, REPO_SWEEP_TIMEOUT_MS } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

type Answer = { status: number; body: unknown };
const h = vi.hoisted(() => ({ client: null as unknown as QueryClient, routes: {} as Record<string, Answer>, asked: [] as string[], sent: [] as Array<{ url: string; body: unknown }> }));

const respond = (url: string) => {
  h.asked.push(url);
  const a = h.routes[url] ?? { status: 500, body: { error: "x", message: "x" } };
  return new Response(JSON.stringify(a.body), { status: a.status, headers: { "Content-Type": "application/json" } });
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
    defaultOptions: { queries: { retry: false, retryDelay: 0, staleTime: Infinity, queryFn: async ({ queryKey }) => (await read(queryKey.filter((k) => typeof k === "string").join(""))).json() } },
  });
  const apiRequest = async (_method: string, url: string, body?: unknown) => {
    h.sent.push({ url, body });
    return new Response(JSON.stringify(body ?? {}), { status: 201, headers: { "Content-Type": "application/json" } });
  };
  return { ...actual, queryClient: h.client, apiRequest, fetchJsonArray: async (u: string) => (await read(u)).json() };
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
import NoteDetailPage from "../../client/src/pages/note-detail";
import { originatedNoteId } from "../../server/utils/originatedNoteId";
import { financeBookFigures } from "../../shared/notes/personaFinanceMetrics";
import { viewerCalendarDay } from "../../client/src/lib/calendar-date";

let root: Root;
let container: HTMLDivElement;

const LOAN = {
  id: 7, organizationId: 5, status: "active", borrowerId: null, propertyId: null, originalPrincipal: "10000.00", currentBalance: "9000.00",
  interestRate: "10", termMonths: 24, monthlyPayment: "500.00", nextPaymentDate: "2027-01-01T00:00:00.000Z",
  startDate: "2026-12-01T00:00:00.000Z", firstPaymentDate: "2027-01-01T00:00:00.000Z", amortizationSchedule: [],
};
const THREAD = "/api/notes/7/borrower-messages";
const MESSAGE = { id: 1, noteId: 7, orgId: 5, senderType: "borrower", content: "Can I pay on the 5th this month?", readAt: null, createdAt: "2026-12-30T15:00:00.000Z" };
const ok = (body: unknown): Answer => ({ status: 200, body });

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
  h.asked = [];
  h.sent = [];
  h.routes = {
    "/api/notes": ok([LOAN]),
    "/api/notes/finance-figures": ok({ ...financeBookFigures([LOAN] as never, viewerCalendarDay()), sampleNotesExcluded: 0 }),
    [`${THREAD}/unread-count`]: ok({ count: 0 }),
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
async function openLoan(thread: Answer) {
  h.routes[THREAD] = thread;
  window.history.replaceState(null, "", "/finance?note=7");
  await act(async () => root.render(<QueryClientProvider client={h.client}><FinancePage /></QueryClientProvider>));
  await vi.waitFor(async () => {
    await settle(20);
    expect(h.asked).toContain(THREAD);
    expect(document.querySelector('[aria-label="Loading borrower messages"]')).toBeNull();
  }, { timeout: 20_000 });
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("9,000");
}
const at = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe("the loan a borrower wrote about", () => {
  it("shows the message and sends the answer to that loan's thread", async () => {
    await openLoan(ok([MESSAGE]));
    expect(at("borrower-message-1")?.textContent).toContain("Can I pay on the 5th");
    const box = at("borrower-message-reply-input") as HTMLTextAreaElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Yes, the 5th is fine.");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => at("borrower-message-reply-send")!.click());
    await settle();
    expect(h.sent).toEqual([{ url: `${THREAD}/reply`, body: { content: "Yes, the 5th is fine." } }]);
  });

  it("with no messages takes one line, and still lets the lender write first", async () => {
    await openLoan(ok([]));
    expect(at("borrower-messages-empty")).not.toBeNull();
    expect(at("borrower-message-reply-input")).toBeNull();
    await act(async () => at("borrower-message-write-first")!.click());
    expect(at("borrower-message-reply-input")).not.toBeNull();
  });

  it("says when the thread did not load, and offers no answer box under it", async () => {
    await openLoan({ status: 500, body: {} });
    expect(at("borrower-messages-panel")?.textContent).toContain("couldn't load");
    expect(at("borrower-message-reply-input")).toBeNull();
  });

  it("is not drawn for someone who may not open the loan's borrower", async () => {
    await openLoan({ status: 404, body: {} });
    expect(at("borrower-messages-panel")).toBeNull();
    expect(h.asked.filter((u) => u === THREAD)).toHaveLength(1);
  });
});

describe("an address with the wrong kind of note id", () => {
  const show = async (url: string) => {
    window.history.replaceState(null, "", url);
    await act(async () => root.render(<QueryClientProvider client={h.client}><NoteDetailPage /></QueryClientProvider>));
    await settle();
  };
  it("a loan's number on the bought-note page goes to the loan", async () => {
    await show("/notes/7");
    expect(window.location.pathname + window.location.search).toBe("/finance?note=7");
    // The pages around it load their own things; nothing asks for a bought note.
    expect(h.asked.filter((u) => u.startsWith("/api/notes/7"))).toEqual([]);
  });
  it("a bought note stays on its own page", async () => {
    await show("/notes/7af34fd6-7397-479e-9718-49aea0529c19");
    expect(window.location.pathname).toBe("/notes/7af34fd6-7397-479e-9718-49aea0529c19");
    expect(h.asked).toContain("/api/notes/7af34fd6-7397-479e-9718-49aea0529c19");
  });

  it("reads as a loan only when it is entirely a whole number", () => {
    expect(originatedNoteId("42")).toBe(42);
    for (const bad of ["42af34fd-7397-479e-9718-49aea0529c19", "42.5", "4e2", " 42", "0", "-1", "", undefined, "99999999999"]) expect(originatedNoteId(bad)).toBeNull();
  });
});

describe("card payments in the same loan", () => {
  it.each([
    [undefined, "Connect your own Stripe account to accept card payments here", "couldn’t reach Stripe"],
    ["unknown", "couldn’t reach Stripe to check your account", "Connect your own Stripe account"],
    ["gone", "Stripe says your account no longer exists, or no longer lets RangeMeridian use it", "Connect your own Stripe account"],
  ])("with Stripe's answer %s, says what is true", async (problem, says, never) => {
    h.routes["/api/stripe/connect/status"] = ok({ isConnected: false, chargesEnabled: false, payoutsEnabled: false, detailsSubmitted: false, problem });
    await openLoan(ok([]));
    await vi.waitFor(() => expect(document.body.textContent).toContain(says));
    expect(document.body.textContent).not.toContain(never);
  });
});

describe("no server route shortens a note id", () => {
  const SERVER = path.resolve(__dirname, "../../server");
  const files = (fs.readdirSync(SERVER, { recursive: true }) as string[]).filter((f) => f.endsWith(".ts"));
  /** parseInt / parseFloat over a route parameter that names a note. */
  const shortened = (src: string) => {
    const found = [...src.matchAll(/parse(?:Int|Float)\(\s*(?:String\()?(?:routeParam\()?req\.params\.(\w*[nN]ote\w*)/g)].map((m) => m[1]);
    for (const m of src.matchAll(/"\/api\/notes\/:(\w+)[^"]*"/g)) {
      const next = src.slice(m.index! + m[0].length).search(/\n\s*(?:api|app|router)\.(?:get|post|put|patch|delete)\(/);
      const body = next < 0 ? src.slice(m.index!) : src.slice(m.index!, m.index! + m[0].length + next);
      if (new RegExp(`parse(?:Int|Float)\\([^\\n]*req\\.params\\.${m[1]}\\b`).test(body)) found.push(m[0]);
    }
    return found;
  };

  it("anywhere under server/", () => {
    const bad = files.flatMap((f) => shortened(stripComments(fs.readFileSync(path.join(SERVER, f), "utf8"))).map((w) => `${f}: ${w}`));
    expect(bad).toEqual([]);
  });
  it("and would notice one that did", () => {
    expect(files.length).toBeGreaterThan(500);
    expect(shortened('const noteId = parseInt(routeParam(req.params.noteId));')).toEqual(["noteId"]);
    expect(shortened('api.get("/api/notes/:id/x", async (req) => {\n  const n = Number.parseInt(routeParam(req.params.id), 10);\n});')).toHaveLength(1);
  });
});
