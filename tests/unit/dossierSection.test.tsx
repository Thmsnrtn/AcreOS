// @vitest-environment jsdom
/**
 * The AI dossier on the due-diligence panel (hunt 2026-12-31): it opens on the
 * newest report, follows one being written, and never puts a score beside
 * "Not enough checked".
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ api: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/queryClient", async (original) => ({ ...(await original<object>()), apiRequest: h.api }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: h.toast }), toast: h.toast }));
vi.mock("@/components/required-disclaimer", () => ({ RequiredDisclaimer: () => null }));
vi.mock("@/components/Glossary", () => ({ GlossaryTerm: ({ children }: React.PropsWithChildren) => <>{children}</> }));

import { DueDiligencePanel } from "../../client/src/components/due-diligence-panel";

let dossiers: Array<Record<string, unknown>> | null = [];
let asked: string[] = [];
let root: Root;
let box: HTMLDivElement;
let qc: QueryClient;

const REPORT = {
  id: 4, propertyId: 7, status: "completed", recommendation: "hold", investabilityScore: 62, riskScore: 30,
  completedAt: "2026-12-30T18:00:00.000Z", executiveSummary: "Clear title, wetlands at the pin.",
  greenFlags: ["Clear title"], redFlags: ["Wetlands present"],
  findings: {
    titleStatus: { clear: true, liens: [], encumbrances: [] },
    environmental: { clean: false, wetlands: true, concerns: ["Wetlands mapped at the property's pin"] },
    comps: { unverified: true, trend: "Unable to determine" },
  },
};

beforeEach(() => {
  dossiers = [];
  asked = [];
  h.toast.mockReset();
  h.api.mockReset().mockImplementation(async (_m: string, url: string) => {
    asked.push(url);
    dossiers = [{ id: 9, propertyId: 7, status: "queued" }, ...(dossiers ?? [])];
    return new Response(JSON.stringify({ success: true, dossierId: 9 }));
  });
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (!String(url).includes("/property/")) return new Response(JSON.stringify({ id: 1, propertyId: 7, items: [], completedPercent: 0 }));
    return dossiers ? new Response(JSON.stringify({ dossiers })) : new Response("{}", { status: 500 });
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  box = document.createElement("div");
  document.body.appendChild(box);
  root = createRoot(box);
});
afterEach(async () => {
  await act(async () => root.unmount());
  qc.clear();
  box.remove();
  vi.unstubAllGlobals();
});
const settle = (ms = 80) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const mount = async () => {
  await act(async () => root.render(<QueryClientProvider client={qc}><DueDiligencePanel propertyId={7} /></QueryClientProvider>));
  await settle();
};
const at = (testid: string) => box.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
const press = async (testid: string) => { await act(async () => at(testid)!.click()); await settle(); };

it("none yet: Generate starts one, and the screen follows it to the end", async () => {
  await mount();
  await press("button-generate-dossier");
  expect(asked).toEqual(["/api/ai/due-diligence/request"]);
  expect(at("dossier-loading")).not.toBeNull();
  expect(at("button-generate-dossier")).toBeNull();
  dossiers = [{ ...REPORT, id: 9 }];
  await settle(3300);
  expect(at("dossier-results")!.textContent).toMatch(/Clear title, wetlands at the pin/);
});

it("reopening shows the newest report and its date, and offers a new one", async () => {
  dossiers = [REPORT, { ...REPORT, id: 3, executiveSummary: "An older one." }];
  await mount();
  const text = at("dossier-results")!.textContent!;
  expect(text).toMatch(/Clear title, wetlands at the pin/);
  expect(text).not.toMatch(/An older one/);
  expect(text).toMatch(/Written Dec 30, 2026/);
  expect(text).toMatch(/Investability: 62%/);
  expect(at("dossier-comps-section")!.textContent).toMatch(/Not checked/);
  await press("button-rerun-dossier");
  expect(asked).toEqual(["/api/ai/due-diligence/request"]);
  expect(at("dossier-loading")).not.toBeNull();
});

describe("what it does not say", () => {
  it("no score beside 'Not enough checked'", async () => {
    dossiers = [{ ...REPORT, recommendation: "Not enough checked", investabilityScore: 5, riskScore: 100 }];
    await mount();
    expect(at("dossier-not-scored")).not.toBeNull();
    expect(at("dossier-results")!.textContent).not.toMatch(/Investability|Risk|100%/);
  });

  it("a failed load is not 'none yet'", async () => {
    dossiers = null;
    await mount();
    expect(at("dossier-error")).not.toBeNull();
    expect(at("button-generate-dossier")).toBeNull();
  });

  it("one that failed says so and can be tried again", async () => {
    dossiers = [{ id: 4, propertyId: 7, status: "failed" }];
    await mount();
    expect(at("dossier-failed")!.textContent).toMatch(/didn't finish/);
    await press("button-regenerate-dossier");
    expect(asked).toHaveLength(1);
  });
});
