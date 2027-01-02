// @vitest-environment jsdom
/**
 * Following a link to a record opens that record (2026-12-23).
 *
 * linkParametersAreRead.test.ts holds the rule for every link in the source.
 * This file follows links through the real palette and pages. (The inbox's lead
 * link is followed in inboxLeadPopulationUi.test.tsx, the server's search
 * results in apnSearch.realdb.test.ts.)
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navigate } from "wouter/use-browser-location";

const who = vi.hoisted(() => ({ user: null as null | { id: string; email: string }, clerk: { isLoaded: true, isSignedIn: false } }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: who.user, isLoading: false, isAuthenticated: !!who.user, isFounder: false, authFailCount: 0, logout: async () => {} }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock("maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url", () => ({ default: "" }));
vi.mock("@/lib/map-engine", () => ({}));
vi.mock("@/components/parcels/land-snapshot", () => ({ LandSnapshot: () => null }));
vi.mock("@/components/leads/LeadQualityDistribution", () => ({ LeadQualityDistribution: () => null }));
vi.mock("@/components/billing/VerticalSelectSection", () => ({ VerticalSelectSection: () => null }));
vi.mock("@/contexts/theme-context", async (orig) => ({ ...(await orig<object>()), useTheme: () => ({ theme: "light", resolvedTheme: "light", resolvedMode: "light", themeConfig: { theme: "acreos" }, setTheme() {} }) }));
vi.mock("@clerk/react", () => ({
  useClerk: () => who.clerk,
  useUser: () => who.clerk,
  ClerkProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SignUp: (p: { initialValues?: { emailAddress?: string } }) => <p data-testid="sign-up">{p.initialValues?.emailAddress ?? "(empty)"}</p>,
  SignIn: () => null,
}));

import App from "@/App";
import AuthPage from "@/pages/auth-page";
import MailCreditsTab from "@/pages/outreach/mail/credits";
import { Toaster } from "@/components/ui/toaster";
import { CommandPalette } from "@/components/command-palette";
import AVMPage from "@/pages/avm";
import DocumentsPage from "@/pages/documents";
import LeadsPage from "@/pages/leads";
import MarketIntelligencePage from "@/pages/market-intelligence";
import ParcelDetailPage from "@/pages/parcel-detail";
import PricingPage from "@/pages/pricing";
import PropertyEnrichmentPage from "@/pages/property-enrichment";
import RedemptionClockPage from "@/pages/redemption-clock";
import TasksPage from "@/pages/tasks";
import { buildPaxPriorities } from "../../server/services/today/paxPriorities";
import { linkToObservedRecord } from "../../server/services/today/observedRecordLink";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let answers: Record<string, unknown>;
let asked: string[];
const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
const flush = (ms = 20) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const tid = <T extends HTMLElement = HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
const address = () => window.location.pathname + window.location.search;
const open = async (url: string, ui: React.ReactElement) => {
  navigate(url);
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false, queryFn: async ({ queryKey }) => (await fetch(String(queryKey[0]))).json() } } })}>
        {ui}
      </QueryClientProvider>,
    );
  });
  await flush();
};
const type = async (el: HTMLInputElement, value: string) => {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush(400);
};

beforeEach(() => {
  who.user = { id: "u1", email: "" };
  answers = { "/api/me/permissions": { role: "owner", permissions: {} } };
  asked = [];
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia;
  Element.prototype.scrollIntoView ??= () => {};
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input instanceof Request ? input.url : input).replace(/^https?:\/\/[^/]+/, "");
    asked.push(url);
    const key = Object.keys(answers).filter((k) => url.startsWith(k)).sort((a, b) => b.length - a.length)[0];
    return json(key ? answers[key] : []);
  }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  navigate("/");
});

describe("the palette", () => {
  const openPalette = async () => {
    await open("/today", <CommandPalette />);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true })); document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true })); });
    await flush(100);
  };
  const pick = async (text: string) => {
    const item = [...document.querySelectorAll<HTMLElement>("[cmdk-item]")].find((e) => e.textContent?.includes(text));
    expect(item, `no "${text}" in the palette: ${[...document.querySelectorAll("[cmdk-item]")].map((e) => e.textContent).join(" | ")}`).toBeDefined();
    await act(async () => item!.click());
  };

  it.each([
    ["Ana Ruiz", "/leads/7"],
    ["Mesa Tract", "/parcels/8"],
    ["Mesa Deal", "/deals/9"],
  ])("the recent item %s opens %s", async (text, url) => {
    answers["/api/recent-items"] = { leads: [{ id: 7, name: "Ana Ruiz" }], properties: [{ id: 8, name: "Mesa Tract" }], deals: [{ id: 9, name: "Mesa Deal" }] };
    await openPalette();
    await pick(text);
    expect(address()).toBe(url);
  });

  it.each([
    ["/api/leads/paginated", { data: [{ id: 7, firstName: "Quill", lastName: "Ruiz", email: "" }], hasMore: false }, "Quill", "Lead: Quill Ruiz", "/leads/7"],
    ["/api/properties", { data: [{ id: 8, county: "Quillfield", state: "AZ", apn: "1-2" }] }, "Quillfield", "Property: Quillfield, AZ", "/parcels/8"],
    ["/api/deals", { data: [{ id: 912, status: "negotiating", type: "acquisition", title: "" }] }, "912", "Deal #912", "/deals/912"],
  ])("a match from %s opens the record while the server search has nothing", async (api, body, term, label, url) => {
    answers[api as string] = body;
    answers["/api/search"] = { results: [], query: term, total: 0 };
    await openPalette();
    await type(tid<HTMLInputElement>("command-palette-input")!, term as string);
    await pick(label as string);
    expect(address()).toBe(url);
  });

  it("an email address opens Leads searched for it", async () => {
    await openPalette();
    await type(tid<HTMLInputElement>("command-palette-input")!, "ana@example.test");
    await act(async () => tid("command-palette-entity-match")!.click());
    expect(address()).toBe("/leads?q=ana%40example.test");
  });
});

describe("Leads follows ?q= and ?import=1", () => {
  const width = window.innerWidth;
  const setWidth = (value: number) => Object.defineProperty(window, "innerWidth", { value, configurable: true, writable: true });
  afterEach(() => setWidth(width));
  const people = [
    { id: 1, firstName: "Ana", lastName: "Ruiz", email: "ana@example.test", phone: "(512) 555-0100", status: "new" },
    { id: 2, firstName: "Bo", lastName: "Lee", email: "bo@example.test", phone: "(512) 555-0199", status: "new" },
  ];

  it("desktop: a link followed while the page is open changes the search", async () => {
    setWidth(1280);
    await open("/leads?q=ana", <LeadsPage />);
    expect(tid<HTMLInputElement>("input-search-leads")!.value).toBe("ana");
    await act(async () => navigate("/leads?q=bo%40example.test"));
    await flush(50);
    expect(tid<HTMLInputElement>("input-search-leads")!.value).toBe("bo@example.test");
    expect(asked.some((u) => u.includes("q=bo%40example.test"))).toBe(true);
  });

  it.each([["ana@example.test"], ["5125550100"]])("phone: %s finds the one lead", async (q) => {
    setWidth(390);
    answers["/api/leads"] = { data: people, total: 2, hasMore: false, nextCursor: null };
    await open(`/leads?q=${encodeURIComponent(q)}`, <LeadsPage />);
    await flush(50);
    const list = tid("mobile-lead-list")!;
    expect(list.querySelector<HTMLInputElement>('input[type="search"]')!.value).toBe(q);
    expect(list.textContent).toContain("Ana Ruiz");
    expect(list.textContent).not.toContain("Bo Lee");
  });

  it("phone: ?import=1 opens the importer", async () => {
    setWidth(390);
    await open("/leads", <LeadsPage />);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    act(() => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await open("/leads?import=1", <LeadsPage />);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });
});

describe("a page opens on what the link named", () => {
  const parcel = { id: 42, county: "Navajo", state: "AZ", apn: "1-2-3", sizeAcres: "5", address: null, status: "prospect" };

  it.each([["valuation", "/avm", AVMPage], ["enrichment", "/property-enrichment", PropertyEnrichmentPage]])("%s: ?propertyId= has the parcel chosen", async (_n, url, Page) => {
    answers["/api/properties/42"] = parcel;
    await open(`${url}?propertyId=42`, <Page />);
    await flush(50);
    expect(document.querySelector('[role="combobox"]')!.textContent).toContain("Navajo, AZ · APN 1-2-3");
  });

  it("market intelligence: county and state are filled in", async () => {
    await open("/market-intelligence?county=Navajo&state=AZ", <MarketIntelligencePage />);
    expect([...document.querySelectorAll("input")].map((i) => i.value)).toEqual(expect.arrayContaining(["Navajo"]));
    expect(document.querySelector("form")!.textContent + [...document.querySelectorAll("input")].map((i) => i.value).join()).toContain("AZ");
  });

  it("tax certificates: ?state= filters the list it asks for", async () => {
    await open("/redemption-clock?state=AZ", <RedemptionClockPage />);
    expect(asked.some((u) => u.startsWith("/api/tax-certificates") && u.includes("state=AZ"))).toBe(true);
  });

  it("pricing: opens on the interval last paid for, annual otherwise", async () => {
    await open("/pricing?interval=monthly", <PricingPage />);
    expect(document.querySelector('[role="switch"]')!.getAttribute("aria-checked")).toBe("false");
    act(() => root.unmount());
    root = createRoot(document.body.appendChild(document.createElement("div")));
    await open("/pricing?interval=yearly", <PricingPage />);
    expect(document.querySelector('[role="switch"]')!.getAttribute("aria-checked")).toBe("true");
  });

  it("tasks: Today's Open task opens that task, and closing it stops asking", async () => {
    // The list does not hold it: the link is followed by the task's own read.
    answers["/api/tasks"] = [];
    answers["/api/tasks/12"] = { id: 12, title: "Call the Hendersons", description: null, dueDate: "2027-01-02T00:00:00.000Z", priority: "urgent", status: "pending", entityType: "none", entityId: null, assignedTo: null, isRecurring: false, recurrenceRule: null };
    await open("/tasks?task=12", <TasksPage />);
    await flush(50);
    expect(tid<HTMLInputElement>("input-task-title")!.value).toBe("Call the Hendersons");
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await flush(50);
    expect(tid("input-task-title")).toBeNull();
    expect(address()).toBe("/tasks");
    // The same link again opens it again.
    await act(async () => navigate("/tasks?task=12"));
    await flush(50);
    expect(tid("input-task-title")).not.toBeNull();
  });

  it("tasks: a task that isn't there says so, and the list stays", async () => {
    answers["/api/tasks"] = [{ id: 3, title: "Call the county", description: null, dueDate: null, priority: "low", status: "pending", entityType: "deal", entityId: 9, recordDeleted: true }];
    const served = globalThis.fetch;
    vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) =>
      String(input).includes("/api/tasks/99")
        ? new Response(JSON.stringify({ error: "NOT_FOUND", message: "Task not found" }), { status: 404, headers: { "Content-Type": "application/json" } })
        : served(input as RequestInfo, init)));
    await open("/tasks?task=99", <><TasksPage /><Toaster /></>);
    await flush(50);
    expect(document.body.textContent).toContain("Couldn't open that task");
    expect(tid("input-task-title")).toBeNull();
    // Its deal was deleted, and the row says it.
    expect(tid("task-row-3")!.textContent).toContain("deal #9 (deleted)");
  });

  const overview = { templates: [], documents: [], packages: [{ id: 5, name: "Closing packet", status: "draft", documents: [] }] };
  it("documents: a deal's Create package opens the dialog with that deal chosen", async () => {
    answers["/api/documents/overview"] = overview;
    answers["/api/deals"] = { data: [{ id: 9, status: "negotiating", type: "acquisition" }] };
    await open("/documents?action=create-package&dealId=9", <DocumentsPage />);
    await flush(50);
    expect(tid("text-create-package-title")).not.toBeNull();
    expect(document.querySelector("#select-package-deal")!.textContent).toMatch(/9/);
    expect(address()).toBe("/documents");
  });

  it("documents: a deal's View opens that package, once", async () => {
    answers["/api/documents/overview"] = overview;
    await open("/documents?packageId=5", <DocumentsPage />);
    await flush(50);
    expect(tid("text-package-detail-title")!.textContent).toContain("Closing packet");
    expect(address()).toBe("/documents");
  });

  const parcelTools = async () => {
    answers["/api/properties/42"] = parcel;
    const { Route } = await import("wouter");
    await open("/parcels/42", <Route path="/parcels/:id" component={ParcelDetailPage} />);
    await flush(50);
    const tab = [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent?.includes("Actions"))!;
    await act(async () => { tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
    await flush(50);
    return [...document.querySelectorAll("a")].map((a) => a.getAttribute("href") ?? "");
  };
  it("the parcel page hands its parcel to every tool it links to", async () => {
    expect(await parcelTools()).toEqual(expect.arrayContaining([
      "/property-enrichment?propertyId=42", "/avm?propertyId=42", "/market-intelligence?county=Navajo&state=AZ",
    ]));
  });

  it("the parcel page offers no tool that is switched off for the account", async () => {
    const off = ["/avm", "/market-intelligence"];
    answers["/api/config/features"] = { enabledKeys: [], enabledRoutes: [], disabledRoutes: off, controlledRoutes: off };
    document.cookie = "__session=on";
    try {
      const links = await parcelTools();
      expect(links).toContain("/property-enrichment?propertyId=42");
      expect(links.filter((h) => off.some((r) => h.startsWith(r)))).toEqual([]);
    } finally {
      document.cookie = "__session=; max-age=0";
    }
  });
});

describe("a link from an email, the landing page or a checkout does what it says", () => {
  it("the address typed on the landing page is filled in at sign-up", async () => {
    who.user = null;
    vi.stubGlobal("__ENV__", { VITE_CLERK_PUBLISHABLE_KEY: "pk_test" });
    await open("/auth?mode=register&email=ana%40example.test", <AuthPage />);
    await act(async () => tid("checkbox-tos-accept")!.click());
    expect(tid("sign-up")!.textContent).toBe("ana@example.test");
  });

  it.each([["success", "Checkout complete"], ["cancelled", "Checkout cancelled"]])("back from buying mail credits (%s): says so, once", async (outcome, words) => {
    answers["/api/outreach/mail/credits"] = null;
    await open(`/outreach/mail?credits=${outcome}#credits`, <><Toaster /><MailCreditsTab /></>);
    expect(document.body.textContent).toContain(words);
    expect(address()).toBe("/outreach/mail");
  });
});

describe("links the server writes", () => {
  it("a suggestion links and names the kind of record it is about", () => {
    const link = (relatedEntityType: string, relatedEntityId: unknown) => linkToObservedRecord({ relatedEntityType, relatedEntityId });
    expect(link("lead", 7)).toEqual({ actionLabel: "Open lead", actionUrl: "/leads/7" });
    expect(link("property", 8)).toEqual({ actionLabel: "Open property", actionUrl: "/parcels/8" });
    expect(link("deal", 9)).toEqual({ actionLabel: "Open deal", actionUrl: "/deals/9" });
    for (const m of [undefined, null, {}, { relatedEntityType: "note", relatedEntityId: 3 }, { relatedEntityType: "lead" }]) {
      expect(linkToObservedRecord(m)).toEqual({ actionLabel: "Open leads", actionUrl: "/leads" });
    }
  });

  it("Pax's lead priorities open the list without claiming a filter it lacks", () => {
    const rows = buildPaxPriorities({ unscoredCount: 2, staleCount: 12, lastCampaignDaysAgo: 0, runsLandMail: true });
    expect(rows.map((r) => [r.actionLabel, r.actionUrl])).toEqual([["Open leads", "/leads"], ["Open leads", "/leads"]]);
    // A count the customer can check, and no conversion claim nobody measured.
    expect(rows[0].description).toBe("You have 2 leads without a score yet.");
  });
});

// Last: the whole app stays busy after it is unmounted (its own toasts).
describe("the survey email", () => {
  it("the survey email's button opens the survey, dismissed before or not", async () => {
    localStorage.setItem("nps_dismissed_at", new Date().toISOString());
    answers["/api/nps/pending"] = { shouldShow: false, trigger: null };
    await open("/today?nps=1", <App />);
    await vi.waitFor(async () => { await flush(50); expect(document.body.textContent).toContain("How likely are you to recommend"); }, { timeout: 20_000 });
    // The app loads its other pages behind this one. One that arrives after the
    // file has closed makes React warn into a closed worker, and vitest fails a
    // run whose every test passed (CI, 2026-12-24). So wait for them.
    await act(async () => { await vi.dynamicImportSettled(); });
  }, 90_000);
});
