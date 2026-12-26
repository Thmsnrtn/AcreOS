// @vitest-environment jsdom
/**
 * The parcel page's "Due diligence" figure is the checklist's own count (hunt
 * 2026-12-21, land finding 3). It read five `dueDiligenceData` flags nothing
 * writes, so it said "0/5" beside a finished checklist.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";

vi.mock("wouter", async (original) => ({ ...(await original<object>()), useRoute: () => [true, { id: "7" }] }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/use-persona", () => ({ useTerm: (k: string) => k, usePersona: () => "land_investor" }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => ({ isMobile: false }) }));
vi.mock("@/hooks/use-organization", () => ({ useOrganization: () => ({ data: { id: 1 } }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: React.PropsWithChildren) => <div>{children}</div> }));
vi.mock("@/components/parcels/land-snapshot", () => ({ LandSnapshot: () => null }));
vi.mock("@/components/parcels/parcel-biography", () => ({ ParcelBiography: () => null }));
// Pulls in the map library's worker, which the test runner cannot load.
vi.mock("@/components/parcels/subdivision-tab", () => ({ SubdivisionTab: () => null }));
vi.mock("@/components/documents-panel", () => ({ DocumentsPanel: () => null }));

import ParcelDetailPage from "../../client/src/pages/parcel-detail";
import { queryClient } from "../../client/src/lib/queryClient";

const PARCEL = { id: 7, apn: "104-32-016B", county: "Navajo", state: "AZ", sizeAcres: "10", status: "prospect", landStatus: "fee", dueDiligenceData: null };
const item = (id: string, extra: object = {}) => ({ id, category: "legal", name: id, status: "passed", autoVerified: false, ...extra });
let items: object[] = [];
let checklistStatus = 200;
let root: Root;
let box: HTMLDivElement;
beforeEach(() => {
  checklistStatus = 200;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
    if (url.endsWith("/api/properties/7")) return json(PARCEL);
    if (url.endsWith("/api/due-diligence/7")) return json({ id: 1, propertyId: 7, items, completedPercent: 0 }, checklistStatus);
    return json({});
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  queryClient.clear();
  box = document.createElement("div");
  document.body.appendChild(box);
  root = createRoot(box);
});
afterEach(async () => { await act(async () => root.unmount()); queryClient.clear(); document.body.innerHTML = ""; vi.unstubAllGlobals(); });
const mount = async () => {
  await act(async () => root.render(<QueryClientProvider client={queryClient}><TooltipProvider><ParcelDetailPage /></TooltipProvider></QueryClientProvider>));
  // The card shows "—" until the checklist answers (a failed read is retried first).
  for (let i = 0; i < 150 && !/Due diligence(\d|Couldn)/.test(box.textContent ?? ""); i++) {
    await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
  }
};

describe("the parcel page's due-diligence figure", () => {
  it("is the real checklist, finished", async () => {
    items = ["legal-hoa", "legal-deed", "access-legal"].map((id) => item(id));
    await mount();
    expect(box.textContent).toContain("3 of 3 done");
    expect(box.textContent).not.toContain("0/5");
  });
  it("does not count a pass no source answered", async () => {
    items = [item("legal-hoa"), item("tax-back", { category: "taxes", autoVerified: undefined, notes: "No back taxes" })];
    await mount();
    expect(box.textContent).toContain("1 of 2 done");
  });
  it("a checklist that could not be read says so, not 0", async () => {
    checklistStatus = 500;
    await mount();
    expect(box.textContent).toContain("Couldn't load");
    expect(box.textContent).not.toMatch(/0 of \d+ done/);
  });
});
