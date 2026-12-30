// @vitest-environment jsdom
/**
 * Settings → Notifications shows a switch only where flipping it does
 * something, and a notice opens the record it is about.
 *
 * Real components, fed what the real preferences service answers for the schema.
 * Which pairs are real is tests/unit/notificationSwitchesAreReal.test.ts; that
 * the senders obey them is teamNotices.realdb.test.ts.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Sent = { method: string; url: string; body: unknown };
const h = vi.hoisted(() => ({ client: null as unknown as QueryClient, routes: {} as Record<string, unknown>, sent: [] as Sent[] }));

const respond = (url: string) =>
  new Response(JSON.stringify(url in h.routes ? h.routes[url] : { error: "x", message: "x" }), {
    status: url in h.routes ? 200 : 500,
    headers: { "Content-Type": "application/json" },
  });

vi.mock("@/lib/queryClient", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  const { QueryClient } = await import("@tanstack/react-query");
  const read = async (url: string) => {
    const res = respond(url);
    if (!res.ok) throw new Error(`${res.status}: x`);
    return res;
  };
  h.client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, queryFn: async ({ queryKey }) => (await read(queryKey.filter((k) => typeof k === "string").join(""))).json() } },
  });
  const apiRequest = async (method: string, url: string, body?: unknown) => {
    h.sent.push({ method, url, body });
    return new Response(JSON.stringify(body ?? {}), { status: 200, headers: { "Content-Type": "application/json" } });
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

import { NotificationPreferences } from "../../client/src/components/notification-preferences";
import { NotificationCenter } from "../../client/src/components/notification-center";
import FinancePage from "../../client/src/pages/finance";
import { NOTIFICATION_SCHEMA, notificationPrefsService } from "../../server/services/notificationPreferences";
import { LIVE_NOTIFICATIONS } from "../../server/services/notificationLivePairs";
import { financeBookFigures } from "../../shared/notes/personaFinanceMetrics";
import { viewerCalendarDay } from "../../client/src/lib/calendar-date";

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
  h.sent = [];
  window.history.replaceState(null, "", "/");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const settle = (ms = 60) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function mount(page: React.ReactElement, ms?: number) {
  await act(async () => root.render(<QueryClientProvider client={h.client}>{page}</QueryClientProvider>));
  await settle(ms);
}
const click = async (el: Element | null) => {
  expect(el).not.toBeNull();
  await act(async () => (el as HTMLElement).click());
  await settle();
};

describe("Settings → Notifications", () => {
  /** An old choice for something no longer drawn, and one for something drawn. */
  const OLD = { "deal.offer_sent": { email: false }, "lead.responded": { sms: false, email: true } };
  const showSettings = (overrides: Record<string, unknown> = OLD) => {
    h.routes = {
      "/api/notifications/preferences/schema": JSON.parse(JSON.stringify(notificationPrefsService.getSchema())),
      "/api/notifications/preferences": { overrides, globalMute: false, weeklyDigest: true, digestDay: "monday", digestHour: 9 },
      "/api/notifications/digest-subscription": { enabled: false },
    };
    return mount(<NotificationPreferences />);
  };
  const everyPair = NOTIFICATION_SCHEMA.flatMap((c) => c.events.flatMap((e) => ["inApp", "email", "sms", "push"].map((ch) => `notification-${e.id}-${ch}`)));
  const live = LIVE_NOTIFICATIONS.flatMap((l) => l.channels.map((ch) => `notification-${l.eventId}-${ch}`));

  it("draws a switch for every pair a sender checks and for no other", async () => {
    await showSettings();
    const drawn = [...container.querySelectorAll('[role="switch"]')].map((s) => s.getAttribute("data-testid")).filter((id) => everyPair.includes(id ?? ""));
    expect(drawn.sort()).toEqual([...live].sort());
    expect(drawn.length).toBeGreaterThan(15);
    // Nothing promised for later, and no heading left over an empty list.
    expect(container.textContent).not.toMatch(/coming soon/i);
    for (const list of container.querySelectorAll("section ul")) expect(list.children.length).toBeGreaterThan(0);
  });

  it("names each switch for the alert it controls", async () => {
    await showSettings();
    const name = (id: string) => container.querySelector(`[data-testid="${id}"]`)?.getAttribute("aria-label");
    expect(name("notification-deal.closing_reminder-push")).toBe("A tax certificate's redemption deadline is near via Push");
    expect(name("notification-finance.payment_missed-email")).toBe("A payment is missed via Email");
    expect(name("notification-finance.payment_missed-push")).toBe("A borrower reminder is ready for your tap via Push");
    expect(name("notification-pax.needs_you-push")).toBe("Pax has an urgent card via Push");
  });

  it("counts only the switches it shows", async () => {
    await showSettings({});
    const on = container.querySelectorAll('section [role="switch"][aria-checked="true"]').length;
    expect(on).toBeGreaterThan(5);
    expect(container.textContent).toContain(`${on} channels active`);
  });

  it("keeps the choices stored for what it no longer shows", async () => {
    await showSettings();
    await click(container.querySelector('[data-testid="notification-lead.responded-email"]'));
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({
      method: "PUT",
      url: "/api/notifications/preferences",
      body: { overrides: { "deal.offer_sent": { email: false }, "lead.responded": { sms: false, email: false } } },
    });
  });
});

describe("a notice opens the record it is about", () => {
  const notice = (over: Record<string, unknown>) => ({ id: 1, type: "lead.responded", title: "Sam replied", message: "m", isRead: false, createdAt: "2026-12-20T00:00:00.000Z", entityType: null, entityId: null, metadata: null, ...over });
  const linkOf = async (over: Record<string, unknown>) => {
    h.routes = { "/api/notifications": [notice(over)], "/api/notifications/count": { count: 1 } };
    await mount(<NotificationCenter />);
    await click(container.querySelector('[data-testid="button-notifications"]'));
    const item = document.querySelector('[data-testid="notification-item-1"]');
    expect(item).not.toBeNull();
    return item?.closest("a")?.getAttribute("href") ?? null;
  };

  it("goes where the notice says", async () => {
    expect(await linkOf({ entityType: "lead", entityId: 12, metadata: { actionUrl: "/leads/12" } })).toBe("/leads/12");
  });
  it("never leaves the app on a notice's word", async () => {
    expect(await linkOf({ entityType: "deal", entityId: 3, metadata: { actionUrl: "//evil.example/x" } })).toBe("/deals");
  });

  it("opens a loan for a notice that names only its number", async () => {
    // Added 2026-12-30: this answered /notes/12, the bought-note page.
    expect(await linkOf({ entityType: "note", entityId: 12 })).toBe("/finance?note=12");
  });

  it("opens the note named in the Finance link, once", async () => {
    const note = {
      id: 7, organizationId: 5, status: "active", borrowerId: null, propertyId: null, originalPrincipal: "10000.00", currentBalance: "9000.00",
      interestRate: "10", termMonths: 24, monthlyPayment: "500.00", nextPaymentDate: "2027-01-01T00:00:00.000Z",
      startDate: "2026-12-01T00:00:00.000Z", firstPaymentDate: "2027-01-01T00:00:00.000Z", amortizationSchedule: [],
    };
    h.routes = { "/api/notes": [note], "/api/notes/finance-figures": { ...financeBookFigures([note] as never, viewerCalendarDay()), sampleNotesExcluded: 0 } };
    window.history.replaceState(null, "", "/finance?note=7");
    await mount(<FinancePage />, 250);
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain("9,000");
    expect(window.location.search).toBe("");
  });
});
