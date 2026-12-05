// @vitest-environment jsdom
/**
 * The subdivision plan editor's setback check, now asked of the server, never
 * shows an answer for shapes that are no longer on the map.
 *
 * The geometry used to be computed in the browser, synchronously, so the line
 * and the violation count could not lag the plan. Over a network they can, and
 * the two ways that goes wrong are both quiet:
 *
 *   - the previous setback line stays on the map after the boundary moves;
 *   - a check that failed (or has not come back) shows nothing, and "nothing"
 *     is exactly what a plan with no violations shows.
 *
 * This mounts the real editor over a fake map and a stubbed network and walks
 * it through: first answer → edit → failure → retry.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const m = vi.hoisted(() => ({
  handlers: new Map<string, Array<(e: unknown) => void>>(),
  sources: new Map<string, { data: any; setData: (d: any) => void }>(),
  layers: [] as string[],
  drawn: { type: "FeatureCollection", features: [] as any[] },
  setProps: [] as Array<[string, string, unknown]>,
}));

vi.mock("maplibre-gl", () => {
  class FakeMap {
    addControl() {}
    on(type: string, fn: (e: unknown) => void) {
      m.handlers.set(type, [...(m.handlers.get(type) ?? []), fn]);
    }
    once() {}
    off() {}
    remove() {}
    isStyleLoaded() { return true; }
    getSource(id: string) { return m.sources.get(id); }
    addSource(id: string, spec: { data: any }) {
      const s = { data: spec.data, setData(d: any) { s.data = d; } };
      m.sources.set(id, s);
    }
    addLayer(l: { id: string }) { m.layers.push(l.id); }
    getLayer() { return undefined; }
    fitBounds() {}
  }
  class NavigationControl {}
  class LngLatBounds { extend() { return this; } }
  return { Map: FakeMap, NavigationControl, LngLatBounds, setWorkerUrl: () => {}, default: { Map: FakeMap, NavigationControl, LngLatBounds } };
});
vi.mock("maplibre-gl/dist/maplibre-gl.css", () => ({}));
vi.mock("maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url", () => ({ default: "/worker.js" }));
vi.mock("@mapbox/mapbox-gl-draw", () => ({
  default: class {
    static constants = { classes: {} as Record<string, string> };
    static lib = { theme: [] };
    add(fc: any) { m.drawn = fc; return []; }
    getAll() { return m.drawn; }
    deleteAll() {}
    set() {}
    setFeatureProperty(id: string, key: string, value: unknown) { m.setProps.push([id, key, value]); }
  },
}));
vi.mock("@mapbox/mapbox-gl-draw/dist/mapbox-gl-draw.css", () => ({}));
vi.mock("maplibre-contour", () => ({ default: {} }));
vi.mock("../../client/src/lib/clerk-touch", () => ({ touchClerkSession: async () => {} }));

import { SubdivisionPlanEditor } from "../../client/src/components/parcels/subdivision-plan-editor";
import { SETBACK_DEBOUNCE_MS, buildSetbackRequest } from "../../client/src/hooks/use-setback-envelope";
import { SETBACK_ENVELOPE_PATH } from "../../shared/subdivision/setbackEnvelope";

const square = (w: number, s: number, e: number, n: number) => [[[w, s], [e, s], [e, n], [w, n], [w, s]]];
const feature = (id: string, kind: string, coordinates: number[][][]) => ({
  type: "Feature", id, properties: { kind }, geometry: { type: "Polygon", coordinates },
});
const BOUNDARY = feature("b", "parent_boundary", square(-97.002, 32, -97, 32.002));
const LOT = feature("lot-1", "lot", square(-97.0015, 32.0005, -97.001, 32.001));
const SAVED = { type: "FeatureCollection", features: [BOUNDARY, LOT] };
const MOVED_BOUNDARY = feature("b", "parent_boundary", square(-97.003, 32, -97, 32.002));
const EDITED = { type: "FeatureCollection", features: [MOVED_BOUNDARY, LOT] };

const envelopeFor = (tag: string) => ({
  type: "Feature", properties: { tag }, geometry: { type: "Polygon", coordinates: square(-97.0019, 32.0001, -97.0001, 32.0019) },
});

type SetbackReply = { status: number; body: unknown };
let setbackCalls: any[] = [];
let setbackReply: (body: any) => SetbackReply | Promise<SetbackReply>;

function stubNetwork() {
  setbackCalls = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
    const u = String(url);
    if (u === SETBACK_ENVELOPE_PATH) {
      const body = JSON.parse(String(init?.body));
      setbackCalls.push(body);
      const r = await setbackReply(body);
      return json(r.body, r.status);
    }
    if (u.includes("/api/plans/")) {
      return json({ plan: { id: "p1", name: "Plan A", versionNumber: 3, parentParcelId: 9, status: "draft", geojson: SAVED } });
    }
    if (u.includes("/api/zoning/lookup")) {
      return json({ zoningCode: "R-1", zoningDescription: "Single family", setbacks: { front: 25, rear: 20, side: 10 } });
    }
    if (u.includes("/api/properties/9")) return json({ id: 9, address: "1 Synthetic Rd", city: "Testville", state: "TX", zip: "75000" });
    return json(null);
  }));
}

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  vi.unstubAllGlobals();
  m.handlers.clear();
  m.sources.clear();
  m.layers.length = 0;
  m.setProps.length = 0;
  m.drawn = { type: "FeatureCollection", features: [] };
});

// In short slices: React flushes state set inside act() only when that act()
// returns, so one long act would hold the debounce's update until its end.
const wait = async (ms: number) => {
  for (let left = ms; left > 0; left -= 20) {
    await act(async () => { await new Promise((r) => setTimeout(r, Math.min(20, left))); });
  }
};
const settle = () => wait(SETBACK_DEBOUNCE_MS + 150);
const fire = (type: string, e: unknown = {}) => act(async () => { for (const fn of m.handlers.get(type) ?? []) fn(e); });
const text = () => host!.textContent ?? "";
const overlay = () => m.sources.get("setback-overlay")?.data.features ?? null;
const q = (testId: string) => host!.querySelector(`[data-testid="${testId}"]`);

async function mount() {
  stubNetwork();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(<QueryClientProvider client={qc}><SubdivisionPlanEditor planId="p1" /></QueryClientProvider>);
  });
  // Plan, then parcel, then zoning resolve; the map is built on the way.
  for (let i = 0; i < 50 && !text().includes("R-1"); i++) await wait(10);
  expect(text(), "the zoning summary never rendered").toContain("R-1");
  await fire("load");
}

const okReply = (tag: string, outside: number): SetbackReply => ({
  status: 200,
  body: {
    status: "ok", setbackFeet: 25, envelope: envelopeFor(tag),
    lots: [{ id: "lot-1", verdict: outside ? "outside" : "within" }],
    counts: { within: outside ? 0 : 1, outside, unchecked: 0 },
  },
});

describe("the setback check in the subdivision plan editor", () => {
  it("asks the server with the largest setback and the plan's shapes, then draws its answer", async () => {
    setbackReply = () => okReply("first", 1);
    await mount();
    // Before the answer: a pending state, and nothing drawn.
    expect(q("setback-status-pending"), "no pending state while the check is outstanding").not.toBeNull();
    expect(overlay()).toBeNull();
    expect(text()).not.toMatch(/violate/);

    await settle();
    expect(setbackCalls).toHaveLength(1);
    expect(setbackCalls[0]).toEqual({
      setbackFeet: 25,
      boundary: BOUNDARY.geometry.coordinates,
      lots: [{ id: "lot-1", coordinates: LOT.geometry.coordinates }],
    });
    expect(overlay()).toEqual([envelopeFor("first")]);
    expect(m.layers).toEqual(["setback-overlay-fill", "setback-overlay-line"]);
    expect(text()).toMatch(/1 lot violates setback/);
    expect(q("setback-status-pending")).toBeNull();
  });

  it("the moment the boundary is edited, the old line and the old count are gone — before the new answer exists", async () => {
    setbackReply = () => okReply("first", 1);
    await mount();
    await settle();
    expect(overlay()).toEqual([envelopeFor("first")]);

    // The user drags the boundary. The server will answer, but not yet.
    let release!: (r: SetbackReply) => void;
    setbackReply = () => new Promise<SetbackReply>((r) => (release = r));
    m.drawn = EDITED as never;
    await fire("draw.update");

    // Inside the debounce: no request has gone, and nothing stale is shown.
    expect(setbackCalls).toHaveLength(1);
    expect(overlay(), "the previous setback line is still on the map").toEqual([]);
    expect(text()).not.toMatch(/violate/);
    expect(q("setback-status-pending")).not.toBeNull();

    // In flight: still nothing stale.
    await settle();
    expect(setbackCalls).toHaveLength(2);
    expect(setbackCalls[1].boundary).toEqual(MOVED_BOUNDARY.geometry.coordinates);
    expect(overlay()).toEqual([]);
    expect(q("setback-status-pending")).not.toBeNull();

    await act(async () => { release(okReply("second", 0)); });
    await wait(20);
    expect(overlay()).toEqual([envelopeFor("second")]);
    expect(text()).toMatch(/1 lot clears the setback/);
  });

  it("several edits inside the debounce ask the server once, about the last shapes", async () => {
    setbackReply = () => okReply("first", 0);
    await mount();
    await settle();
    expect(setbackCalls).toHaveLength(1);

    for (const west of [-97.0025, -97.0027, -97.003]) {
      m.drawn = { type: "FeatureCollection", features: [feature("b", "parent_boundary", square(west, 32, -97, 32.002)), LOT] } as never;
      await fire("draw.update");
      await wait(40);
    }
    await settle();
    expect(setbackCalls).toHaveLength(2);
    expect(setbackCalls[1].boundary).toEqual(MOVED_BOUNDARY.geometry.coordinates);
  });

  it("a failed check reads as NOT CHECKED — never as no violations — and retry asks again", async () => {
    setbackReply = () => okReply("first", 0);
    await mount();
    await settle();
    expect(text()).toMatch(/1 lot clears the setback/);

    setbackReply = () => ({ status: 500, body: { error: "INTERNAL", message: "boom", statusCode: 500 } });
    m.drawn = EDITED as never;
    await fire("draw.update");
    await settle();

    expect(setbackCalls).toHaveLength(2);
    expect(q("setback-status-error")?.textContent).toMatch(/Setbacks not checked/);
    expect(q("setback-check-error"), "no error state with retry").not.toBeNull();
    expect(q("setback-check-error-title")?.textContent).toBe("Setbacks not checked");
    // Nothing that could be read as a verdict, and no line from the earlier answer.
    expect(text()).not.toMatch(/clears? the setback/);
    expect(text()).not.toMatch(/violate/);
    expect(overlay()).toEqual([]);

    // Retry: the same shapes are asked again, and the answer is then shown.
    setbackReply = () => okReply("after-retry", 1);
    const retry = q("setback-check-error-retry-button") as HTMLButtonElement;
    expect(retry.getAttribute("aria-label")).toBe("Retry");
    await act(async () => { retry.click(); });
    await wait(40);
    expect(setbackCalls).toHaveLength(3);
    expect(setbackCalls[2]).toEqual(setbackCalls[1]);
    expect(q("setback-check-error")).toBeNull();
    expect(overlay()).toEqual([envelopeFor("after-retry")]);
    expect(text()).toMatch(/1 lot violates setback/);
  });

  it("the server's named non-answers are shown as such, with no line", async () => {
    setbackReply = () => ({
      status: 200,
      body: { status: "boundary_invalid", setbackFeet: 25, envelope: null, reason: "The parent boundary is not a simple shape: the outline crosses or touches itself.", lots: [{ id: "lot-1", verdict: "unchecked" }], counts: { within: 0, outside: 0, unchecked: 1 } },
    });
    await mount();
    await settle();
    expect(q("setback-status-invalid")?.textContent).toMatch(/Setbacks not checked — The parent boundary is not a simple shape/);
    expect(overlay()).toBeNull();

    setbackReply = () => ({
      status: 200,
      body: { status: "no_buildable_area", setbackFeet: 25, envelope: null, lots: [{ id: "lot-1", verdict: "outside" }], counts: { within: 0, outside: 1, unchecked: 0 } },
    });
    m.drawn = EDITED as never;
    await fire("draw.update");
    await settle();
    expect(q("setback-status-no-area")?.textContent).toMatch(/25 ft setback leaves no buildable area/);
    expect(overlay()).toBeNull();
  });

  it("lots the server could not check are counted out loud beside the violations", async () => {
    setbackReply = () => ({
      status: 200,
      body: { status: "ok", setbackFeet: 25, envelope: envelopeFor("x"), lots: [{ id: "lot-1", verdict: "unchecked", reason: "r" }], counts: { within: 0, outside: 0, unchecked: 1 } },
    });
    await mount();
    await settle();
    expect(q("setback-status-result")?.textContent).toBe("1 lot not checked");
    expect(text()).not.toMatch(/clears? the setback/);
  });

  it("a new feature is tagged with the kind chip selected NOW, not the one selected when the map was built", async () => {
    setbackReply = () => okReply("first", 0);
    await mount();
    const chip = [...host!.querySelectorAll("button")].find((b) => b.textContent === "Parent boundary")!;
    await act(async () => { chip.click(); });
    await fire("draw.create", { features: [{ id: "new-1" }] });
    expect(m.setProps).toEqual([["new-1", "kind", "parent_boundary"]]);
  });
});

describe("buildSetbackRequest", () => {
  it("says why there is no request rather than sending an empty one", () => {
    expect(buildSetbackRequest(SAVED as never, null)).toBe("no_setback");
    expect(buildSetbackRequest(SAVED as never, 0)).toBe("no_setback");
    expect(buildSetbackRequest({ type: "FeatureCollection", features: [LOT] } as never, 25)).toBe("no_boundary");
    expect(buildSetbackRequest(null, 25)).toBe("no_boundary");
  });

  it("sends polygon lots only, and counts the ones it leaves out", () => {
    const multi = { type: "Feature", id: "m", properties: { kind: "lot" }, geometry: { type: "MultiPolygon", coordinates: [LOT.geometry.coordinates] } };
    const road = { type: "Feature", id: "r", properties: { kind: "road_centerline" }, geometry: { type: "LineString", coordinates: [[-97, 32], [-97.001, 32]] } };
    const noId = { type: "Feature", properties: { kind: "lot" }, geometry: LOT.geometry };
    const plan = buildSetbackRequest({ type: "FeatureCollection", features: [BOUNDARY, LOT, multi, road, noId] } as never, 25);
    if (typeof plan === "string") throw new Error(plan);
    expect(plan.lotsNotSent).toBe(1);
    expect(plan.body.lots.map((l) => l.id)).toEqual(["lot-1", "lot-4"]);
    expect(plan.body.boundary).toBe(BOUNDARY.geometry.coordinates);
  });
});
