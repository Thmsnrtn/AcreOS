// @vitest-environment jsdom
/**
 * Setup and getting started send a customer where the work is (2027-01-02).
 *
 * Setup told a note buyer to import their notes, a landlord to bring in a rent
 * roll and a tax investor to bring in certificates, and gave all three the same
 * button: a lead importer. The one link that did open the note import left
 * setup unfinished, so Today sent the customer back to the start of it.
 *
 * Every getting-started step and every setup button is followed to a page that
 * is registered and reads what the link carries; the wizard, the two pages that
 * newly open from a link, and the checklist are rendered for real.
 */
import React, { act } from "react";
import fs from "node:fs";
import path from "node:path";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { navigate } from "wouter/use-browser-location";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));

import { BUSINESS_TYPE_IDS, type BusinessTypeId } from "@shared/business-types";
import OnboardingV2 from "@/pages/onboarding-v2";
import NotesPipelinePage from "@/pages/notes-pipeline";
import RedemptionClockPage from "@/pages/redemption-clock";
import { GettingStartedChecklist } from "@/components/getting-started-checklist";
import { AI_DISCLOSURE_VERSION } from "@/components/onboarding/AiDisclosureDialog";
import { queryClient } from "@/lib/queryClient";
import { CHECKLIST_SIGNALS, getChecklistItems } from "@/lib/onboarding-checklist";
import { getDataStepCopy, isOnboardingVerticalsData } from "@/lib/onboarding-verticals";
import { ONBOARDING_CHECKLIST_DATA } from "../../client/src/data/onboarding-checklist-data";
import { NOTE_ROLE_DATA_OVERRIDES, VERTICAL_ONBOARDING } from "../../client/src/data/onboarding-verticals-data";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { closureOf, linksInSource, pageRoutes, readsInSource, routeFor } from "../helpers/inAppLinks";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const VERTICALS = { verticals: VERTICAL_ONBOARDING, noteRoleOverrides: NOTE_ROLE_DATA_OVERRIDES };
const ROLES = ["invest", "originate"] as const;
const served = (name: string): unknown => JSON.parse(fs.readFileSync(path.join(__dirname, "../../client/public", name), "utf8"));

describe("every step and every setup button opens a page that exists", () => {
  const routes = pageRoutes();
  const routed = new Set(routes.flatMap((r) => r.pages));
  const cache = new Map<string, string[]>();
  /** What is wrong with the link, or null. */
  const fault = (href: string): string | null => {
    const url = new URL(href, "https://x.test");
    const route = routeFor(url.pathname, routes);
    if (!route) return "no page has this path";
    if (route.redirectTo) return `only redirects, to ${route.redirectTo}`;
    const reads = route.pages.flatMap((p) => closureOf(p, routed, cache)).flatMap((f) => readsInSource(f, fs.readFileSync(f, "utf8")));
    for (const [name, value] of url.searchParams) {
      const readers = reads.filter((r) => r.name === name);
      if (!readers.length) return `the page never reads ?${name}=`;
      if (readers.every((r) => r.equals && !r.equals.includes(value))) return `the page does nothing with ?${name}=${value}`;
    }
    return null;
  };

  it("the check itself sees a wrong path, a wrong parameter and a wrong value", () => {
    expect(fault("/no-such-page")).toMatch(/no page/);
    expect(fault("/redemption-clock?bring=1")).toMatch(/never reads/);
    expect(fault("/redemption-clock?import=yes")).toMatch(/does nothing/);
    expect(linksInSource("x.ts", 'const a = "/leads?import=1";')).toHaveLength(1);
  });

  it.each(BUSINESS_TYPE_IDS)("%s", (type) => {
    const steps = getChecklistItems(ONBOARDING_CHECKLIST_DATA, type).map((i) => i.href);
    const jobs = ROLES.map((r) => getDataStepCopy(VERTICALS, type, r).jobHref).filter((href): href is string => href !== null);
    expect(steps.length).toBeGreaterThan(2);
    const bad = [...new Set([...steps, ...jobs, VERTICAL_ONBOARDING[type].finish.path])].map((href) => [href, fault(href)]).filter(([, why]) => why);
    expect(bad).toEqual([]);
  });

  it("every type is offered its own way in, and a list of leads only where leads are the list", () => {
    const leadTypes = BUSINESS_TYPE_IDS.filter((t) => getDataStepCopy(VERTICALS, t, "invest").leadImport);
    expect(leadTypes.sort()).toEqual(
      ["agent_investor", "creative_finance", "developer", "fix_and_flip", "hybrid", "land_flipper", "residential_wholesaler", "subdivider"],
    );
    for (const t of BUSINESS_TYPE_IDS) {
      const copy = getDataStepCopy(VERTICALS, t, "invest");
      expect(copy.leadImport || copy.jobHref !== null, t).toBe(true);
    }
  });

  it("a button with no label or no destination is not served as a button", () => {
    const withJob = (job: unknown) => ({ ...VERTICALS, verticals: { ...VERTICAL_ONBOARDING, buy_and_hold: { ...VERTICAL_ONBOARDING.buy_and_hold, job } } });
    expect(isOnboardingVerticalsData(withJob({ label: "Go", href: "/today" }))).toBe(true);
    expect(isOnboardingVerticalsData(withJob(undefined))).toBe(true);
    expect(isOnboardingVerticalsData(withJob({ label: "Go" }))).toBe(false);
    expect(isOnboardingVerticalsData(withJob({ label: "Go", href: "/today", note: 3 }))).toBe(false);
    const withLeads = (leadImport: unknown) => ({ ...VERTICALS, verticals: { ...VERTICAL_ONBOARDING, land_flipper: { ...VERTICAL_ONBOARDING.land_flipper, leadImport } } });
    expect(isOnboardingVerticalsData(withLeads(true))).toBe(true);
    expect(isOnboardingVerticalsData(withLeads("no"))).toBe(false);
  });
});

let root: Root;
let answers: Record<string, unknown>;
let sent: Array<{ url: string; body: Record<string, any> }>;
let asked: string[];
/** A request that never answers. */
let held: string | null;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const tid = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const address = () => window.location.pathname + window.location.search;
const flush = (ms = 20) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
async function until(cond: () => unknown, what: string) {
  const deadline = Date.now() + 5000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}`);
    await flush(10);
  }
}
const open = async (url: string, ui: React.ReactElement) => {
  navigate(url);
  await act(async () => root.render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>));
};

beforeEach(() => {
  queryClient.clear();
  sent = [];
  asked = [];
  held = null;
  answers = {
    "/onboarding-verticals.json": served("onboarding-verticals.json"),
    "/onboarding-checklist.json": served("onboarding-checklist.json"),
    "/api/me/ai-disclosure/status": { disclosed: true, version: AI_DISCLOSURE_VERSION, at: "2026-11-01T00:00:00Z" },
  };
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input).replace(/^https?:\/\/[^/]+/, "");
    asked.push(url);
    if (init?.method && init.method !== "GET") sent.push({ url, body: typeof init.body === "string" ? JSON.parse(init.body) : {} });
    const key = Object.keys(answers).filter((k) => url.startsWith(k)).sort((a, b) => b.length - a.length)[0];
    if (!key) return json({});
    if (key === held) await new Promise(() => {});
    return answers[key] instanceof Response ? (answers[key] as Response).clone() : json(answers[key]);
  }));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  queryClient.clear();
  vi.unstubAllGlobals();
  navigate("/");
});

const atDataStep = async (businessType: BusinessTypeId, noteRole = "invest") => {
  answers["/api/onboarding/status"] = { completed: false, currentStep: 1, data: { businessType, noteRole } };
  await open("/onboarding-v2", <OnboardingV2 />);
  await until(() => tid("card-load-sample-data"), "the data step");
};

describe("setup's import button", () => {
  it.each<[BusinessTypeId, string, string | null, string | null, RegExp | null]>([
    ["note_investor", "invest", "Import your note portfolio", "/notes?action=new", null],
    ["note_investor", "originate", "Create your first note", "/finance?action=new", null],
    ["tax_lien_deed", "invest", "Import your certificates", "/redemption-clock?import=1", null],
    ["buy_and_hold", "invest", "Add your first property", "/properties?action=new", /open Leases, then Units, and choose Import rent roll/],
    ["land_flipper", "invest", null, null, null],
    ["residential_wholesaler", "invest", null, null, null],
  ])("%s (%s)", async (type, role, label, href, note) => {
    await atDataStep(type, role);
    const job = tid("button-setup-first-job");
    const leadsButton = tid("button-setup-import-leads");
    expect(job?.textContent?.trim() ?? null).toBe(label);
    expect(leadsButton?.textContent?.trim() ?? null).toBe(label === null ? "Import seller leads" : null);
    if (note) expect(tid("text-setup-import-note")!.textContent).toMatch(note);
    else expect(tid("text-setup-import-note")).toBeNull();
    if (!job) return;

    // Setup is finished first, with no sample records, and then the page opens.
    await act(async () => job.click());
    await until(() => address() === href, `${href}, not ${address()}`);
    const done = sent.filter((s) => s.url.includes("/api/onboarding/complete") && !s.url.includes("complete-step"));
    expect(done).toHaveLength(1);
    expect(done[0].body).toMatchObject({ seedSampleData: false, formData: { businessType: type } });
  });

  it("cannot be pressed twice while setup is finishing", async () => {
    await atDataStep("tax_lien_deed");
    held = "/api/onboarding/complete";
    answers[held] = {};
    await act(async () => tid("button-setup-first-job")!.click());
    await flush(50);
    await act(async () => tid("button-setup-first-job")!.click());
    await flush(50);
    expect(sent.filter((s) => s.url.endsWith("/api/onboarding/complete"))).toHaveLength(1);
    expect(tid("button-setup-first-job")!.hasAttribute("disabled")).toBe(true);
  });

  it("stays in setup when finishing it failed", async () => {
    await atDataStep("tax_lien_deed");
    answers["/api/onboarding/complete"] = json({ error: "INTERNAL", message: "Something went wrong" }, 500);
    await act(async () => tid("button-setup-first-job")!.click());
    await flush(100);
    expect(address()).toBe("/onboarding-v2");
    expect(tid("button-setup-first-job")).not.toBeNull();
  });
});

describe("the pages open what the link promised", () => {
  const dialog = () => document.querySelector('[role="dialog"]')?.textContent ?? "";

  it("the redemption clock opens its importer, its form, or neither", async () => {
    await open("/redemption-clock?import=1", <RedemptionClockPage />);
    await until(() => dialog().includes("Import certificates"), "the certificate importer");
    await act(async () => root.render(<></>));
    await open("/redemption-clock?action=new", <RedemptionClockPage />);
    await until(() => dialog().includes("Add tax certificate"), "the certificate form");
    await act(async () => root.render(<></>));
    await open("/redemption-clock", <RedemptionClockPage />);
    await flush(50);
    expect(dialog()).toBe("");
  });

  it("the note pipeline opens its form only when asked", async () => {
    answers["/api/note-acquisitions"] = { acquisitions: [], stageCounts: {}, total: 0 };
    await open("/notes/pipeline?action=new", <NotesPipelinePage />);
    await until(() => dialog().includes("New acquisition"), "the new-purchase form");
    await act(async () => root.render(<></>));
    await open("/notes/pipeline", <NotesPipelinePage />);
    await flush(50);
    expect(dialog()).toBe("");
  });
});

describe("the list on Today", () => {
  it("asks again on the way back, so finished work is ticked without waiting", async () => {
    const none = Object.fromEntries(CHECKLIST_SIGNALS.map((s) => [s, false]));
    answers["/api/organization"] = { id: 1, subscriptionTier: "free", settings: {}, onboardingData: { businessType: "note_investor" } };
    answers["/api/onboarding/checklist-status"] = none;
    await open("/today", <GettingStartedChecklist />);
    await until(() => document.body.textContent!.includes("0/3"), "nothing done");
    await act(async () => root.render(<p>another page</p>));
    answers["/api/onboarding/checklist-status"] = { ...none, hasNote: true };
    await open("/today", <GettingStartedChecklist />);
    await until(() => document.body.textContent!.includes("1/3"), "the import ticked");
    expect(asked.filter((u) => u.includes("checklist-status"))).toHaveLength(2);
  });
});
