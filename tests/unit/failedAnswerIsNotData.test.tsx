// @vitest-environment jsdom
/**
 * A FAILED ANSWER IS NOT DATA.
 *
 * `fetch(url).then(r => r.json())` hands the server's error body to the screen
 * as if it were the record. The state profile and the checklist crashed on it;
 * the safety check read "APN is blank" and passed "not already closed" for a
 * property it had never read; the investor page offered "Create profile" to
 * someone who has one.
 *
 * The first half runs those screens. The second half reads every query in the
 * client and refuses the shape itself.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

vi.mock("@/hooks/use-toast", () => ({ toast: vi.fn(), useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children?: React.ReactNode }) => <main>{children}</main> }));
vi.mock("@/components/property-combobox", () => ({ PropertyCombobox: () => null }));
vi.mock("@/components/ui/chart", () => ({ CartesianChart: () => null }));
// A plain list box: jsdom cannot open the real one.
vi.mock("@/components/ui/select", () => {
  const pass = ({ children }: { children?: React.ReactNode }) => <>{children}</>;
  return {
    Select: ({ value, onValueChange, children }: { value?: string; onValueChange?: (v: string) => void; children?: React.ReactNode }) => (
      <select value={value} onChange={(e) => onValueChange?.(e.target.value)}><option value="" />{children}</select>
    ),
    SelectTrigger: () => null, SelectValue: () => null, SelectContent: pass,
    SelectItem: ({ value, children }: { value: string; children?: React.ReactNode }) => <option value={value}>{children}</option>,
  };
});

import { queryClient } from "../../client/src/lib/queryClient";
import InvestorDirectoryPage from "../../client/src/pages/investor-directory";
import PriceOptimizerPage from "../../client/src/pages/price-optimizer";
import RegulatoryIntelPage from "../../client/src/pages/regulatory-intel";
import ResellerDashboardPage from "../../client/src/pages/reseller-dashboard";
import SafetyGatesPage from "../../client/src/pages/safety-gates";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let failing: RegExp | null = null;
let answers: Array<[RegExp, unknown]> = [];
let container: HTMLDivElement;
let root: Root;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

beforeEach(() => {
  failing = null;
  answers = [];
  queryClient.clear();
  queryClient.setDefaultOptions({ ...queryClient.getDefaultOptions(), queries: { ...queryClient.getDefaultOptions().queries, retry: false } });
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (media: string) => ({ matches: false, media, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {} }),
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (failing?.test(url)) return json({ error: "X", message: "Something broke", statusCode: 500 }, 500);
    const hit = answers.find(([test]) => test.test(url));
    return hit ? json(hit[1]) : json([]);
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 60)); });
const text = () => (document.body.textContent ?? "").replace(/\s+/g, " ");
const buttonNamed = (name: string) => [...document.body.querySelectorAll("button")].find((b) => b.textContent?.trim() === name) as HTMLButtonElement;
/** The retry of the error that carries this title. */
const retryFor = (title: string) => {
  const heading = [...document.body.querySelectorAll('[data-testid$="-title"]')].find((e) => e.textContent?.includes(title));
  expect(heading, `no error says "${title}"`).toBeTruthy();
  return heading!.closest('[data-testid]:not([data-testid$="-title"])')!.querySelector<HTMLButtonElement>('[data-testid$="-retry-button"]')!;
};

async function show(element: React.ReactElement) {
  await act(async () => root.render(<QueryClientProvider client={queryClient}>{element}</QueryClientProvider>));
  await settle();
}
async function click(el: HTMLElement) {
  await act(async () => { el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); el.click(); });
  await settle();
}
async function choose(value: string) {
  const box = [...document.body.querySelectorAll("select")].find((s) => [...s.options].some((o) => o.value === value))!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(box, value);
    box.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await settle();
}

const state = { code: "TX", name: "Texas", sellerFinancingRisk: "low", riskScore: 20, waterRightsSystem: "hybrid", agriculturalExemptionAvailable: false, subdivisionRegulations: "moderate" };
const detail = { ...state, deedTypes: ["warranty_deed"], todDeedAvailable: false, requiredDisclosures: [], practitionerNotes: "Check the plat.", lastReviewed: "2026-01-01" };
const STATES: [RegExp, unknown] = [/regulatory\/states$/, [state]];
const tab = (name: string) => [...document.body.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent?.includes(name))!;

describe("the screens that read an error as an answer", () => {
  it("a state profile that failed says so instead of taking the page down", async () => {
    answers = [STATES, [/states\/TX/, detail]];
    failing = /states\/TX/;
    await show(<RegulatoryIntelPage />);
    await click([...document.body.querySelectorAll<HTMLElement>(".cursor-pointer")].find((e) => e.textContent?.includes("Texas"))!);
    expect(document.body.querySelector('[data-testid="regulatory-state-detail-error"]')).not.toBeNull();

    failing = null;
    await click(document.body.querySelector<HTMLElement>('[data-testid="regulatory-state-detail-error-retry-button"]')!);
    expect(text()).toContain("Check the plat.");
  });

  it("a state checklist that failed says so instead of taking the page down", async () => {
    answers = [STATES, [/checklist\/TX/, { state: "TX", stateName: "Texas", items: [] }]];
    failing = /checklist\/TX/;
    await show(<RegulatoryIntelPage />);
    await click(tab("DD checklist"));
    await choose("TX");
    expect(document.body.querySelector('[data-testid="regulatory-checklist-error"]')).not.toBeNull();

    failing = null;
    await click(document.body.querySelector<HTMLElement>('[data-testid="regulatory-checklist-error-retry-button"]')!);
    expect(text()).toContain("Texas due-diligence checklist");
  });

  it("the safety check doesn't judge a property it couldn't read", async () => {
    answers = [[/\/api\/deals/, { data: [{ id: 4, status: "negotiating", offerAmount: "5000", propertyId: 12 }] }], [/properties\/12/, { id: 12, apn: "R-12", status: "owned" }]];
    failing = /properties\/12/;
    await show(<SafetyGatesPage />);
    await choose("4");
    expect(text()).not.toContain("APN is blank");
    expect(text()).toContain("Property not loaded.");

    failing = null;
    await click(retryFor("Couldn't load the property"));
    expect(text()).toContain("R-12");
    expect(text()).not.toContain("Couldn't load the property");
  });

  it("an investor whose profile didn't load isn't offered a new, blank one", async () => {
    answers = [[/investor-profiles\/my/, { profile: { id: 1, displayName: "Ada Land Co", verificationStatus: "verified" } }], [/directory/, { profiles: [], count: 0 }]];
    failing = /investor-profiles\/my/;
    await show(<InvestorDirectoryPage />);
    expect(text()).not.toContain("Create your investor profile");
    expect(buttonNamed("Create profile").disabled).toBe(true);
    expect(buttonNamed("Get verified").disabled).toBe(true);

    failing = null;
    await click(retryFor("Couldn't load your profile"));
    expect(text()).toContain("Ada Land Co");
    expect(buttonNamed("Edit profile").disabled).toBe(false);
  });

  it("a directory that didn't load isn't called empty", async () => {
    answers = [[/investor-profiles\/my/, { profile: null }], [/directory/, { profiles: [], count: 0 }]];
    failing = /directory/;
    await show(<InvestorDirectoryPage />);
    expect(text()).not.toContain("No verified investors yet.");
    expect(buttonNamed("Create profile").disabled).toBe(false);

    failing = null;
    await click(retryFor("Couldn't load the investor directory"));
    expect(text()).toContain("No verified investors yet.");
  });

  it("past price results that didn't load are named as missing", async () => {
    answers = [[/accuracy\/stats/, { metrics: { totalRecommendations: 7, averageAccuracy: 0.9, acceptanceRate: 0.5, avgPriceDeviation: 0.1 } }]];
    failing = /accuracy\/stats/;
    await show(<PriceOptimizerPage />);

    failing = null;
    await click(retryFor("Couldn't load your past results"));
    expect(text()).toContain("Total recommendations7");
    expect(text()).not.toContain("Couldn't load your past results");
  });

  it.each([
    ["tenants", /white-label\/tenants/, null, "tenants", "No tenants found"],
    ["revenue", /white-label\/revenue-trend/, "Analytics", "the revenue trend", "No revenue data yet"],
    ["totals", /white-label\/analytics/, null, "your reseller analytics", null],
  ] as const)("a reseller's %s that didn't load aren't shown as none", async (_name, url, open, what, empty) => {
    answers = [[/white-label\/tenants/, { tenants: [] }], [/revenue-trend/, { trend: [] }], [/white-label\/analytics/, { analytics: null }]];
    failing = url;
    await show(<ResellerDashboardPage />);
    if (open) await click(tab(open));
    if (empty) expect(text()).not.toContain(empty);

    failing = null;
    await click(retryFor(`Couldn't load ${what}`));
    expect(text()).not.toContain(`Couldn't load ${what}`);
    if (empty) expect(text()).toContain(empty);
  });
});

const SRC = path.resolve(__dirname, "../../client/src");
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? files(p) : /\.tsx?$/.test(e.name) ? [p] : [];
  });

/** Anything that looks at whether the server said yes. */
const LOOKS = new Set(["ok", "status", "okOrThrow", "nullOn404", "throwIfResNotOk"]);

/** Inline query functions that fetch, and those of them that never look at the answer's status. */
function readQueryFns(name: string, source: string) {
  const sf = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true, name.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  let fetching = 0;
  const blind: number[] = [];
  const visit = (n: ts.Node) => {
    const body = ts.isPropertyAssignment(n) && n.name.getText() === "queryFn" ? n.initializer : ts.isMethodDeclaration(n) && n.name.getText() === "queryFn" ? n.body : undefined;
    if (body) {
      let fetches = false, looks = false;
      const inside = (m: ts.Node) => {
        if (ts.isCallExpression(m) && m.expression.getText() === "fetch") fetches = true;
        if (ts.isIdentifier(m) && LOOKS.has(m.text)) looks = true;
        ts.forEachChild(m, inside);
      };
      inside(body);
      if (fetches) fetching++;
      if (fetches && !looks) blind.push(sf.getLineAndCharacterOfPosition(n.getStart()).line + 1);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { fetching, blind };
}

/** Waiting for a pull request already open that fixes them. Only ever shorter. */
const WAITING = ["components/attribution-analytics.tsx", "components/cohort-analytics.tsx"];

describe("no query hands a refusal to the screen as data", () => {
  it("every inline query function that fetches looks at the answer", () => {
    let fetching = 0;
    const found: string[] = [];
    for (const f of files(SRC)) {
      const rel = path.relative(SRC, f);
      const r = readQueryFns(rel, readFileSync(f, "utf8"));
      fetching += r.fetching;
      if (!WAITING.includes(rel)) found.push(...r.blind.map((line) => `${rel}:${line}`));
    }
    expect(found, "use the app's default query function, or okOrThrow (@/lib/fetch-honesty)").toEqual([]);
    expect(fetching, "population floor: the scan must still find these").toBeGreaterThanOrEqual(250);
  });

  it.each([
    ["an arrow with then", 'useQuery({ queryFn: () => fetch("/api/x").then(r => r.json()) })'],
    ["a block body", 'useQuery({ queryFn: async () => { const r = await fetch("/api/x"); return r.json(); } })'],
    ["a method", 'useQuery({ async queryFn() { const r = await fetch("/api/x"); return r.json(); } })'],
    ["a comment that mentions .ok", 'useQuery({ queryFn: () => fetch("/api/x").then(r => /* r.ok */ r.json()) })'],
  ])("sees %s", (_name, source) => {
    expect(readQueryFns("x.tsx", source).blind).toEqual([1]);
  });

  it("accepts one that looks", () => {
    expect(readQueryFns("x.tsx", 'useQuery({ queryFn: async () => (await okOrThrow(await fetch("/api/x"))).json() })')).toEqual({ fetching: 1, blind: [] });
  });
});
