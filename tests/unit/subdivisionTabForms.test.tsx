// @vitest-environment jsdom
/**
 * The Subdivision tab's cost split, permit gates and plans, as a person sees
 * them. Before 2026-12-31: Re-allocate opened with blank boxes and sent them
 * as 0, a permit gate had no place for its expected date while /permits said
 * every gate was on time, and a plan's screen promised the earlier drawings it
 * was overwriting. The routes' half is in `lotCostAndPermitForms.realdb` and
 * `subdivisionPlanVersions.realdb`.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const drawOptions = vi.hoisted(() => [] as Array<Record<string, any>>);
vi.mock("@/components/parcels/buildability-screen", () => ({ BuildabilityScreenSection: () => null }));
vi.mock("@/components/parcels/subdivision-decision-desk", () => ({ SubdivisionDecisionDeskSection: () => null }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: () => {} }));
vi.mock("maplibre-gl", () => {
  class FakeMap { addControl() {} on() {} once() {} off() {} remove() {} isStyleLoaded() { return false; } getSource() { return undefined; } getLayer() { return undefined; } fitBounds() {} }
  class NavigationControl {}
  return { Map: FakeMap, NavigationControl, setWorkerUrl: () => {}, default: { Map: FakeMap, NavigationControl } };
});
vi.mock("maplibre-gl/dist/maplibre-gl.css", () => ({}));
vi.mock("maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url", () => ({ default: "/worker.js" }));
vi.mock("@mapbox/mapbox-gl-draw/dist/mapbox-gl-draw.css", () => ({}));
vi.mock("maplibre-contour", () => ({ default: {} }));
vi.mock("@mapbox/mapbox-gl-draw", () => ({
  default: class {
    static constants = { classes: {} as Record<string, string> };
    static lib = { theme: [] };
    static modes = {};
    constructor(o: Record<string, unknown>) { drawOptions.push(o); }
    add() { return []; } getAll() { return { type: "FeatureCollection", features: [] }; } deleteAll() {} set() {} setFeatureProperty() {}
  },
}));
import { SubdivisionTab } from "../../client/src/components/parcels/subdivision-tab";
import PermitsPage from "../../client/src/pages/permits";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => {};
Element.prototype.hasPointerCapture = () => false;

const lot = (id: number) => ({ id, childLotNumber: String(id), apn: `A-${id}`, sizeAcres: "5", status: "owned", listPrice: null, soldPrice: null, soldDate: null, buyerId: null, daysOnMarket: null, allocatedBasisCents: 1_000_000, allocationMethod: "frontage" });
const gate = (id: string, more: object = {}) => ({ id, sequence: 1, gateKey: id, label: `Gate ${id}`, status: "not_started", submittedAt: null, expectedReturnAt: null, completedAt: null, feeCents: null, contactName: null, contactEmail: null, contactPhone: null, referenceNumber: null, notes: null, stalled: false, ...more });
const checklist = { id: "c", title: "Llano", countyState: "TX", countyName: "Llano", templateKey: "t", completedAt: null, completedCount: 0, stalledCount: 0 };
const drawn = (id: string, versionNumber: number, more: object = {}) => ({ id, name: "Plan A", versionNumber, status: "draft", lotCount: 2, roadCount: 1, totalAcres: 10.5, totalRoadFeet: 1200, notes: null, updatedAt: "2026-12-01T12:00:00Z", versions: [], ...more });

let answers: Record<string, unknown>;
let sent: Array<{ url: string; body: any }>;
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  drawOptions.length = 0;
  sent = [];
  answers = {
    "/api/parcels/9/subdivision": {
      parent: { id: 9, apn: "P", address: null, county: "Llano", state: "TX", sizeAcres: "15", purchasePrice: "50000", purchaseDate: null },
      children: [lot(1), lot(2)],
      metrics: { childCount: 2, totalChildAcres: 10, totalParentAcres: 15, parentBasisCents: 5_000_000, soldProceedsCents: 0, soldChildCount: 0, soldWithoutPriceCount: 0, remainingChildCount: 2, remainingChildAcres: 10, blendedCostPerRemainingAcreCents: null, breakevenAtCurrentAskingCents: null, pipelineCounts: {} },
    },
    "/api/parcels/9/basis-allocation": { method: "frontage", figures: { 1: 300, 2: 100.5 }, allocations: [], keptLand: null, notes: [] },
    "/api/parcels/9/permits": { checklists: [] },
    "/api/permit-templates": { templates: [] },
    "/api/parcels/9/plans": { plans: [] },
    "/api/me/permissions": { role: "member", permissions: { canEditProperties: true, canDeleteProperties: true } },
  };
  vi.stubGlobal("fetch", async (url: string, init?: { method?: string; body?: string }) => {
    if (init?.method && init.method !== "GET") {
      sent.push({ url: String(url), body: JSON.parse(init.body ?? "{}") });
      return new Response("{}");
    }
    const found = answers[String(url)];
    return found ? new Response(JSON.stringify(found)) : new Response("{}", { status: 500 });
  });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 60)); });
async function show(ui: React.ReactElement = <SubdivisionTab parentParcelId={9} />) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => root.render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>));
  // The sections ask for their own data once the parcel's has come.
  await settle();
  for (let i = 0; i < 100 && /Loading content/.test(text()); i++) await settle();
  await settle();
}
const text = () => (host.textContent ?? "").replace(/\s+/g, " ");
const button = (name: RegExp) => [...host.querySelectorAll("button")].find((b) => name.test(b.getAttribute("aria-label") ?? b.textContent ?? ""));
const click = async (name: RegExp) => { expect(button(name), `no button ${name}`).toBeDefined(); await act(async () => button(name)!.click()); await settle(); };
const field = (label: string) => {
  const forId = [...host.querySelectorAll("label")].find((l) => l.textContent === label)?.htmlFor;
  return (forId ? document.getElementById(forId) : host.querySelector(`[aria-label="${label}"]`)) as HTMLInputElement | null;
};
const type = (label: string, value: string) => act(async () => {
  const el = field(label)!;
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const pick = async (combobox: string, option: string) => {
  const press = (el: Element, key: string) => act(async () => { el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); await new Promise((r) => setTimeout(r, 20)); });
  await press(field(combobox)!, "ArrowDown");
  await press([...document.querySelectorAll('[role="option"]')].find((o) => o.textContent === option)!, "Enter");
  await settle();
};

describe("the cost split", () => {
  it("opens with the saved method and figures, and sends them back unchanged", async () => {
    await show();
    expect([1, 2].map((n) => field(`Frontage feet for lot ${n}`)?.value)).toEqual(["300", "100.5"]);
    await click(/allocate basis/i);
    expect(sent).toEqual([{ url: "/api/parcels/9/basis-allocation", body: { method: "frontage", frontages: { 1: 300, 2: 100.5 } } }]);
  });

  it("a blank figure is named and nothing can be sent; a typed 0 is a figure", async () => {
    await show();
    await type("Frontage feet for lot 2", "");
    expect(host.querySelector('[data-testid="basis-blank"]')?.textContent).toBe("Enter a figure for lot 2. A blank is not counted as 0.");
    expect(button(/allocate basis/i)?.disabled).toBe(true);
    await type("Frontage feet for lot 2", "0");
    await click(/allocate basis/i);
    expect(sent[0].body.frontages).toEqual({ 1: 300, 2: 0 });
  });

  it("another method starts blank, not with the saved method's figures", async () => {
    await show();
    await pick("Method", "Appraisal (per-lot value)");
    expect([1, 2].map((n) => field(`Appraisal for lot ${n}`)?.value)).toEqual(["", ""]);
    expect(button(/allocate basis/i)?.disabled).toBe(true);
  });

  it("can't be sent while the saved split could not be read", async () => {
    delete answers["/api/parcels/9/basis-allocation"];
    await show();
    expect(button(/allocate basis/i)?.disabled).toBe(true);
  });
});

describe("a permit gate", () => {
  const gates = (...g: object[]) => { answers["/api/parcels/9/permits"] = { checklists: [{ ...checklist, gates: g }] }; };

  it("takes its dates, fee, contact and notes", async () => {
    gates(gate("a", { status: "submitted", submittedAt: "2026-12-01", contactName: "Desk" }));
    await show();
    expect(text()).toContain("No date yet");
    await click(/^Add date for Gate a$/);
    expect(field("Submitted")?.value).toBe("2026-12-01");
    await type("Expected back", "2027-01-15");
    await type("Fee ($)", "1,250.50");
    await type("Notes", "Two copies");
    await click(/^Save$/);
    expect(sent).toEqual([{ url: "/api/permit-gates/a", body: { expectedReturnAt: "2027-01-15", submittedAt: "2026-12-01", feeCents: 125_050, referenceNumber: null, contactName: "Desk", contactPhone: null, contactEmail: null, notes: "Two copies" } }]);
    expect(host.querySelector('[data-testid="permit-gate-details"]')).toBeNull();
  });

  it("asks for the expected date as soon as it is marked submitted", async () => {
    gates(gate("a"));
    await show();
    await pick("Status of Gate a", "submitted");
    expect(sent[0].body.status).toBe("submitted");
    expect(field("Expected back")).not.toBeNull();
  });

  it("is shown as stalled when the server says so", async () => {
    gates(gate("a", { status: "submitted", expectedReturnAt: "2026-12-01", stalled: true }), gate("b", { status: "submitted", expectedReturnAt: "2026-12-01" }));
    await show();
    const rows = [...host.querySelectorAll("tr")].filter((r) => /Gate [ab]/.test(r.textContent ?? ""));
    expect(rows.map((r) => !!r.querySelector(".lucide-clock"))).toEqual([true, false]);
  });
});

describe("the Permits page", () => {
  const page = async (submitted: number, submittedWithoutDate: number) => {
    answers["/api/permits/stalled"] = { count: 0, stalled: [], submitted, submittedWithoutDate, asOf: "2026-12-31" };
    await show(<PermitsPage />);
    return text();
  };

  it("never says all is on time while a submitted gate has no date", async () => {
    const said = await page(3, 2);
    expect(said).toContain("No gate is past its expected date.");
    expect(said).toContain("2 submitted gates have no expected date, so we can't tell whether they are late.");
    expect(said).not.toMatch(/on time|still before the expected date/);
  });

  it("says it when every one has a date, and nothing when none is submitted", async () => {
    expect(await page(2, 0)).toContain("Nothing stalled. All 2 submitted gates are still before the expected date.");
    await act(async () => root.unmount());
    root = createRoot(host);
    expect(await page(0, 0)).toContain("No permit gate is submitted or in review right now.");
  });
});

describe("a plan", () => {
  it("lists its earlier versions and opens one to look at", async () => {
    answers["/api/parcels/9/plans"] = { plans: [drawn("live", 3, { totalAcres: null, versions: [drawn("old", 2), drawn("older", 1, { lotCount: 0, roadCount: 0 })] })] };
    answers["/api/plans/old"] = { plan: { id: "old", name: "Plan A", versionNumber: 2, parentParcelId: 9, status: "superseded", geojson: { type: "FeatureCollection", features: [] } } };
    answers["/api/plans/live"] = { plan: { id: "live", name: "Plan A", versionNumber: 3, parentParcelId: 9, status: "draft", geojson: { type: "FeatureCollection", features: [] } } };
    await show();
    expect(text()).toContain("2 lots · acres not measured · 1,200 ft road");
    await click(/^Earlier versions \(2\)$/);
    expect(text()).toContain("v2, saved Dec 1, 2026 · 2 lots · 10.50 ac · 1,200 ft road");
    expect(text()).toContain("Nothing drawn yet");
    await click(/^Open version 2 of Plan A$/);
    await settle();
    expect(text()).toContain("An earlier version, kept as it was.");
    expect(button(/Save/)).toBeUndefined();
    expect(drawOptions.at(-1)).toMatchObject({ defaultMode: "view_only" });
    expect(drawOptions.at(-1)?.controls).toBeUndefined();
    await click(/^Edit on map$/);
    await settle();
    expect(text()).not.toContain("An earlier version, kept as it was.");
    expect(drawOptions.at(-1)?.controls).toMatchObject({ polygon: true });
  });

  it("promises nothing that already exists and names nobody", async () => {
    await show();
    expect(text()).toContain("the one before it is kept as an earlier version you can open");
    expect(text()).not.toMatch(/ships next|Earl\b|Brigid/);
  });
});

it("a read-only member can change none of it", async () => {
  answers["/api/me/permissions"] = { role: "viewer", permissions: { canEditProperties: false, canDeleteProperties: false } };
  answers["/api/parcels/9/permits"] = { checklists: [{ ...checklist, gates: [gate("a", { status: "submitted" })] }] };
  answers["/api/parcels/9/plans"] = { plans: [drawn("live", 1)] };
  await show();
  expect(text()).toContain("Your role can look at this subdivision but not change it.");
  expect(button(/allocate basis/i)?.disabled).toBe(true);
  expect(button(/for Gate a$/)).toBeUndefined();
  expect([field("Status of Gate a"), field("Status of Plan A")].map((e) => (e as unknown as HTMLButtonElement).disabled)).toEqual([true, true]);
  expect(button(/^Open map$/)).toBeDefined();
});
