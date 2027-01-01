// @vitest-environment jsdom
/**
 * Three small screens: the phone property page's Comps button opens the
 * Comparables tab, a second Slack channel says it will replace the first, and
 * the EDDM map says when it could not count or load.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }), toast: vi.fn() }));
vi.mock("@/hooks/use-persona", () => ({ useTerm: (k: string) => k, usePersona: () => "land_investor" }));
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => ({ isMobile: true }) }));
vi.mock("@/hooks/use-organization", () => ({ useOrganization: () => ({ data: { id: 1 } }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: React.PropsWithChildren) => <div>{children}</div> }));
vi.mock("@/components/parcels/land-snapshot", () => ({ LandSnapshot: () => null }));
vi.mock("@/components/parcels/parcel-biography", () => ({ ParcelBiography: () => null }));
vi.mock("@/components/parcels/subdivision-tab", () => ({ SubdivisionTab: () => null }));
vi.mock("@/components/documents-panel", () => ({ DocumentsPanel: () => null }));
vi.mock("@/components/comps-analysis", () => ({ CompsAnalysis: () => <p>the comparables</p> }));
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: React.PropsWithChildren<{ value: string; onValueChange: (v: string) => void }>) => (
    <select data-testid="provider" value={value} onChange={(e) => onValueChange(e.target.value)}>{children}</select>
  ),
  SelectTrigger: () => null, SelectValue: () => null,
  SelectContent: ({ children }: React.PropsWithChildren) => <>{children}</>,
  SelectItem: ({ value, children }: React.PropsWithChildren<{ value: string }>) => <option value={value}>{children}</option>,
}));
const map = vi.hoisted(() => ({ onMove: undefined as undefined | (() => void) }));
vi.mock("maplibre-gl", () => ({
  Map: class {
    addControl() {} remove() {} once() {} isStyleLoaded() { return false; }
    on(e: string, f: () => void) { if (e === "moveend") map.onMove = f; }
    getBounds() { return { getWest: () => -99, getSouth: () => 26, getEast: () => -98, getNorth: () => 27 }; }
  },
  NavigationControl: class {},
}));

// Its worker import cannot be loaded by the test runner.
vi.mock("@/lib/map-engine", () => ({ STYLE_URLS: { streets: "x" } }));

import ParcelDetailPage from "../../client/src/pages/parcel-detail";
import IntegrationsSettingsPage from "../../client/src/pages/settings/integrations";
import EddmTab from "../../client/src/pages/outreach/mail/eddm";
import { queryClient } from "../../client/src/lib/queryClient";

let root: Root;
let box: HTMLDivElement;
const scrolled: Element[] = [];
let answer: (url: string) => { status?: number; body: unknown };
beforeEach(() => {
  answer = () => ({ body: {} });
  scrolled.length = 0;
  // jsdom has no scrolling of its own.
  Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const { status = 200, body } = answer(String(input));
    return new Response(JSON.stringify(body), { status });
  }));
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  queryClient.clear();
  queryClient.setDefaultOptions({ queries: { ...queryClient.getDefaultOptions().queries, retry: false } });
  box = document.body.appendChild(document.createElement("div"));
  root = createRoot(box);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.innerHTML = ""; vi.unstubAllGlobals(); window.history.pushState({}, "", "/"); });
const settle = (ms = 80) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const show = async (el: React.ReactElement) => {
  await act(async () => root.render(<QueryClientProvider client={queryClient}><TooltipProvider>{el}</TooltipProvider></QueryClientProvider>));
  await settle();
};
const at = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe("the phone property page", () => {
  beforeEach(() => {
    window.history.pushState({}, "", "/parcels/7");
    answer = (url) => (url.endsWith("/api/properties/7") ? { body: { id: 7, apn: "104-32", county: "Navajo", state: "AZ", sizeAcres: "10", status: "prospect", landStatus: "fee" } } : { body: {} });
  });
  it("Comps opens the full page on the comparables", async () => {
    await show(<ParcelDetailPage />);
    expect(box.textContent).not.toContain("the comparables");
    await act(async () => at("mobile-property-comps")!.click());
    await settle();
    expect(box.textContent).toContain("the comparables");
    expect(scrolled.map((el) => el.textContent)).toEqual(["Comparables"]);
  });
  it("the full page opened any other way starts on Overview, and does not run a search", async () => {
    window.history.pushState({}, "", "/parcels/7?desktop=1");
    await show(<ParcelDetailPage />);
    expect(box.textContent).toContain("Comparables");
    expect(box.textContent).not.toContain("the comparables");
    expect(scrolled).toEqual([]);
  });
});

describe("a second channel for the same service", () => {
  const SLACK = { id: 1, provider: "slack", channelName: "#deals", webhookUrl: "https://hooks.slack.com/…", eventTypes: ["big_lead_arrived"], isActive: true, lastError: null };
  it("says it replaces the first, and Teams beside Slack does not", async () => {
    answer = () => ({ body: { integrations: [SLACK] } });
    await show(<IntegrationsSettingsPage />);
    expect(at("channel-will-be-replaced")!.textContent).toBe("Messages already go to #deals. You can have one Slack channel, so saving replaces it.");
    expect(box.textContent).toContain("Replace the Slack channel");
    expect(box.textContent).toContain("Sends when: a lead scores 80 or more");
    const select = at("provider") as HTMLSelectElement;
    await act(async () => { select.value = "teams"; select.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(at("channel-will-be-replaced")).toBeNull();
    expect(box.textContent).toContain("Start sending to this channel");
  });
});

describe("the EDDM map", () => {
  let parcels: { status?: number; body: unknown };
  let routes: { status?: number; body: unknown };
  beforeEach(() => {
    parcels = { body: { type: "FeatureCollection", features: [], total: 1234 } };
    routes = { body: { type: "FeatureCollection", features: [], synthetic: true, notice: "Demo" } };
    answer = (url) => (url.includes("/eddm/parcels") ? parcels : url.includes("/eddm/routes") ? routes : { body: [] });
  });
  const count = () => at("parcels-count")!.textContent;
  const open = async () => { await show(<EddmTab />); await act(async () => at("toggle-parcels")!.click()); };
  it("asks for the map to be moved before it has counted anything, then counts", async () => {
    await open();
    expect(count()).toBe("Move the map to count parcels.");
    await act(async () => map.onMove!());
    await settle();
    expect(count()).toBe("1,234 parcels match");
  });
  it("a count that failed is not 0", async () => {
    parcels = { status: 500, body: { error: "INTERNAL_ERROR", message: "x" } };
    await open();
    await act(async () => map.onMove!());
    await settle();
    expect(count()).toBe("Couldn't count the parcels. Move the map to try again.");
  });
  it("routes that failed to load say so", async () => {
    routes = { status: 500, body: { error: "INTERNAL_ERROR", message: "x" } };
    await show(<EddmTab />);
    expect(at("eddm-routes-error")!.textContent).toContain("Couldn't load the carrier routes");
  });
});
