// @vitest-environment jsdom
/**
 * The Due Diligence tab, rendered, over a served checklist (hunt 2026-12-21,
 * land finding 1). The server here keeps the whole `items` array each PUT
 * sends, exactly as `updateDueDiligenceChecklist` does, so a lookup that writes
 * from a stale list loses the others' results in this test too.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ api: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/queryClient", async (original) => ({ ...(await original<object>()), apiRequest: h.api }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: h.toast }) }));
vi.mock("@/components/required-disclaimer", () => ({ RequiredDisclaimer: () => null }));
vi.mock("@/components/Glossary", () => ({ GlossaryTerm: ({ children }: React.PropsWithChildren) => <>{children}</> }));

import { DueDiligencePanel } from "../../client/src/components/due-diligence-panel";

type Item = Record<string, unknown> & { id: string };
const ITEMS: Array<[string, string, string]> = [
  ["env-flood", "environmental", "Flood Zone Check"],
  ["env-wetlands", "environmental", "Wetlands Assessment"],
  ["env-soil", "environmental", "Soil Analysis"],
  ["env-epa", "environmental", "EPA Superfund Sites"],
  ["tax-history", "taxes", "Tax History Review"],
  ["tax-back", "taxes", "Back Taxes Check"],
  ["tax-sale", "taxes", "Tax Sale Status"],
];
const pending = (): Item[] => ITEMS.map(([id, category, name]) => ({ id, category, name, status: "pending" }));

let served: Item[] = [];
let answers: Record<string, unknown> = {};
let puts: Item[][] = [];
let root: Root;
let box: HTMLDivElement;
let qc: QueryClient;
const checklist = () => ({ id: 1, propertyId: 7, items: served, completedPercent: 100 });
const NO_SOURCE = { annualTax: null, backTaxes: null, taxSaleStatus: "unknown", lastPaidDate: null, source: null, details: { message: "Parcel not found in any provider" } };
const NONE = { status: "unavailable", source: null, details: { message: "this parcel has no map coordinates." } };

beforeEach(() => {
  h.api.mockReset().mockImplementation(async (method: string, url: string, body?: { items: Item[] }) => {
    if (method === "PUT") {
      // Later writes answer faster, so an unqueued race would show.
      await new Promise((r) => setTimeout(r, Math.max(1, 15 - puts.length * 5)));
      puts.push(body!.items);
      served = body!.items;
      return new Response(JSON.stringify(checklist()));
    }
    const answer = answers[url.split("/").pop()!];
    if (answer instanceof Error) throw answer;
    return new Response(JSON.stringify(answer));
  });
  h.toast.mockReset();
  puts = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string) =>
    new Response(JSON.stringify(String(url).includes("/property/") ? { dossiers: [] } : checklist()))));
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
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 120)); });
const mount = async () => {
  await act(async () => root.render(<QueryClientProvider client={qc}><DueDiligencePanel propertyId={7} /></QueryClientProvider>));
  await settle();
};
const at = (testid: string) => box.querySelector<HTMLElement>(`[data-testid="${testid}"]`);
const click = async (testid: string) => { await act(async () => at(testid)!.click()); await settle(); };
const statusOf = (id: string) => /status ([a-z ]+)\./.exec(at(`button-status-${id}`)!.getAttribute("aria-label")!)![1];
const percent = () => at("text-progress-percent")!.textContent;

describe("Run all lookups", () => {
  it("nothing answered: no item is passed or failed, each says why, progress stays 0", async () => {
    served = pending();
    answers = { "flood-zone": NONE, wetlands: NONE, soil: NONE, environmental: NONE, tax: NO_SOURCE };
    await mount();
    await click("button-run-all-lookups");
    expect(puts).toHaveLength(1);
    for (const [id] of ITEMS) {
      expect(statusOf(id), id).toBe("pending");
      expect(at(`lookup-note-${id}`)!.textContent, id).toMatch(/^Not checked: /);
    }
    expect(box.textContent).not.toMatch(/No back taxes|No wetlands detected|No EPA Superfund/);
    expect(percent()).toBe("0% complete");
  });

  it("keeps every result, and a failed lookup leaves its item open", async () => {
    served = pending();
    answers = {
      "flood-zone": { status: "mapped", zone: "Zone X", riskLevel: "low", source: "FEMA NFHL" },
      wetlands: { hasWetlands: false, source: "NWI" },
      soil: new Error("500"),
      environmental: { nearbySites: [{}, {}], sitesWithinRadius: 2, riskLevel: "low", source: "EPA TRI" },
      tax: NO_SOURCE,
    };
    await mount();
    await click("button-run-all-lookups");
    expect(["env-flood", "env-wetlands", "env-soil", "env-epa", "tax-back"].map(statusOf)).toEqual(["passed", "passed", "pending", "warning", "pending"]);
    expect(served.find((i) => i.id === "env-epa")!.lookupNote).toMatch(/2 facilities/);
    expect(h.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Soil: lookup failed" }));
  });

  it("lookups pressed one after the other keep each other's results", async () => {
    served = pending();
    answers = { "flood-zone": { status: "mapped", zone: "Zone X", riskLevel: "low", source: "FEMA NFHL" }, wetlands: { hasWetlands: false, source: "NWI" } };
    await mount();
    await act(async () => { at("button-lookup-env-flood")!.click(); at("button-lookup-env-wetlands")!.click(); });
    await settle();
    expect(puts).toHaveLength(2);
    expect(["env-flood", "env-wetlands"].map((id) => served.find((i) => i.id === id)!.status)).toEqual(["passed", "passed"]);
  });
});

describe("a checklist saved with false passes", () => {
  beforeEach(() => {
    served = pending().map((i) =>
      i.id === "tax-back" ? { ...i, status: "passed", notes: "No back taxes" }
        : i.id === "env-wetlands" ? { ...i, status: "passed", notes: "No wetlands detected", researchData: { hasWetlands: false, source: "N/A" } }
          : i);
  });

  it("says not verified, drops the false note, does not count it, and is not rewritten", async () => {
    await mount();
    for (const id of ["tax-back", "env-wetlands"]) {
      expect(statusOf(id)).toBe("not verified");
      expect(at(`not-verified-${id}`)!.textContent).toBe("Not verified");
    }
    expect(box.textContent).not.toMatch(/No back taxes|No wetlands detected/);
    expect(box.querySelector<HTMLTextAreaElement>('[data-testid="textarea-notes-tax-back"]')!.value).toBe("");
    expect(percent()).toBe("0% complete");
    expect(puts).toHaveLength(0);
  });

  it("the user can confirm it by setting the status", async () => {
    await mount();
    await click("button-status-tax-back");
    expect(statusOf("tax-back")).toBe("passed");
    expect(served.find((i) => i.id === "tax-back")).toMatchObject({ status: "passed", autoVerified: false });
    // and an unanswered lookup afterwards does not undo it
    answers = { tax: NO_SOURCE };
    await click("button-lookup-tax-history");
    expect(statusOf("tax-back")).toBe("passed");
  });
});
