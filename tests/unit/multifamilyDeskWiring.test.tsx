// @vitest-environment jsdom
/**
 * Multifamily desk client wiring (the stacked follow-on to PR #944).
 *
 * Pins:
 *   1. Deep link — /multifamily/underwrite?propertyId=<id> opens the REAL
 *      desk page with that property preselected; a junk id preselects
 *      nothing.
 *   2. The preview seam — the desk previews through its OWN endpoint
 *      (POST /api/multifamily/preview, body { propertyId, inputs }), never
 *      the shared /api/scenarios/preview, because measured operating
 *      expense is derived server-side from the property's ledger. No
 *      preview fires before a property is chosen, and the client never
 *      sends a measuredOpEx* key anywhere: a typed figure must not pose
 *      as a measurement.
 *   3. Recording — the only writes in the flow are the desk preview and
 *      the decision itself (POST /api/multifamily/underwrite).
 *   4. Gating — the sidebar child sits inside the Rentals module and is
 *      gated to multifamily alone; the App route exists exactly once.
 *   5. Fields — the form carries operator inputs only: no measuredOpEx*
 *      field exists to type into.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";

const h = vi.hoisted(() => ({ search: "" }));

vi.mock("wouter", () => ({
  useSearch: () => h.search,
  Link: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) =>
    React.createElement("a", { href, ...rest }, children),
}));
vi.mock("../../client/src/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children),
}));
vi.mock("../../client/src/hooks/use-document-title", () => ({ useDocumentTitle: () => undefined }));
vi.mock("../../client/src/components/property-combobox", () => ({
  PropertyCombobox: (p: { value: number | null; onChange: (id: number) => void; "data-testid"?: string }) =>
    React.createElement(
      "button",
      { type: "button", "data-testid": p["data-testid"], "data-value": String(p.value), onClick: () => p.onChange(p.value ?? 7) },
      "pick",
    ),
}));

const requests: Array<{ method: string; url: string; body: any }> = [];
vi.mock("../../client/src/lib/queryClient", () => ({
  apiRequest: vi.fn(async (method: string, url: string, body: any) => {
    requests.push({ method, url, body });
    const json =
      url === "/api/multifamily/preview"
        ? {
            engineId: "multifamily_noi",
            engineVersion: "multifamily-noi-2",
            metrics: [
              { id: "annual_noi", value: 21_240_000, unit: "cents" },
              { id: "cap_rate", value: 0.236, unit: "ratio" },
            ],
            assumptions: [],
            inputs: body.inputs,
          }
        : { decisionId: 901, scenarioId: 501 };
    return new Response(JSON.stringify(json), { status: 200, headers: { "Content-Type": "application/json" } });
  }),
}));

import MultifamilyUnderwritePage from "../../client/src/pages/multifamily/underwrite";
import { MULTIFAMILY_NOI_FIELDS } from "../../shared/economics/fields/multifamilyNoi";

let container: HTMLDivElement;
let root: Root;
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

async function render(el: React.ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client }, el));
  });
}
async function settle() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 450));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}
function setValue(el: HTMLElement, value: string) {
  const proto =
    el.tagName === "SELECT"
      ? HTMLSelectElement.prototype
      : el.tagName === "TEXTAREA"
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
  });
}

/** Fill every REQUIRED field with an operator's own answer. */
function fillRequired() {
  for (const f of MULTIFAMILY_NOI_FIELDS) {
    if (f.optional) continue;
    const el = q(`underwrite-multifamily-field-${f.key}`) as HTMLElement;
    setValue(el, f.unit === "select" ? (f.options![0] as string) : "10");
  }
}

beforeEach(() => {
  requests.length = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("1. the deep link opens the desk with the property preselected", () => {
  it("?propertyId=7 preselects property 7", async () => {
    h.search = "propertyId=7";
    await render(React.createElement(MultifamilyUnderwritePage));
    expect(q("underwrite-multifamily-workbench")).not.toBeNull();
    expect(q("underwrite-multifamily-property")?.getAttribute("data-value")).toBe("7");
  });

  it.each(["", "propertyId=abc", "propertyId=-3", "propertyId=1.5"])("%s preselects nothing", async (s) => {
    h.search = s;
    await render(React.createElement(MultifamilyUnderwritePage));
    expect(q("underwrite-multifamily-property")?.getAttribute("data-value")).toBe("null");
  });
});

describe("2. the preview seam — desk-scoped, property-bound, no measured claims sent", () => {
  it("previews through /api/multifamily/preview with { propertyId, inputs } — never the shared preview", async () => {
    h.search = "propertyId=7";
    await render(React.createElement(MultifamilyUnderwritePage));
    fillRequired();
    await settle();
    const previews = requests.filter((r) => r.url.endsWith("/preview"));
    expect(previews.length).toBeGreaterThan(0);
    for (const p of previews) {
      expect(p.url).toBe("/api/multifamily/preview");
      expect(p.body.propertyId).toBe(7);
      expect(p.body.engineId).toBeUndefined();
    }
    expect(requests.some((r) => r.url === "/api/scenarios/preview")).toBe(false);
    // The shown numbers are the desk preview's.
    expect(q("underwrite-multifamily-metric-annual_noi")?.textContent).toContain("$212,400");
  });

  it("no preview fires before a property is chosen — there is no ledger to measure", async () => {
    h.search = "";
    await render(React.createElement(MultifamilyUnderwritePage));
    fillRequired();
    await settle();
    expect(requests.filter((r) => r.url.endsWith("/preview"))).toEqual([]);
  });

  it("the client never sends a measuredOpEx* key — measured is derived, not typed", async () => {
    h.search = "propertyId=7";
    await render(React.createElement(MultifamilyUnderwritePage));
    fillRequired();
    await settle();
    act(() => q("underwrite-multifamily-kind-acquire")!.click());
    setValue(q("underwrite-multifamily-rationale") as HTMLElement, "NOI is built from the building's own records.");
    act(() => q("underwrite-multifamily-review-in-14")!.click());
    const record = q("underwrite-multifamily-record") as HTMLButtonElement;
    expect(record.disabled, "the desk should be recordable once every answer is given").toBe(false);
    await act(async () => {
      record.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(q("underwrite-multifamily-recorded"), "the decision was not recorded").not.toBeNull();
    for (const r of requests) {
      const inputs = (r.body?.inputs ?? {}) as Record<string, unknown>;
      for (const k of Object.keys(inputs)) expect(k.startsWith("measuredOpEx")).toBe(false);
    }
    // 3. the only writes in the whole flow: the desk preview + the decision.
    const writes = requests.filter((r) => r.method !== "GET").map((r) => r.url);
    expect(new Set(writes)).toEqual(new Set(["/api/multifamily/preview", "/api/multifamily/underwrite"]));
    expect(writes.filter((u) => u === "/api/multifamily/underwrite")).toHaveLength(1);
  });
});

describe("4/5. gating and fields", () => {
  const ROOT = path.resolve(__dirname, "../..");
  const read = (p: string) => stripComments(fs.readFileSync(path.join(ROOT, p), "utf8"));

  it("the form carries operator inputs only — no measuredOpEx* field exists", () => {
    expect(MULTIFAMILY_NOI_FIELDS.map((f) => f.key).filter((k) => k.startsWith("measuredOpEx"))).toEqual([]);
    expect(MULTIFAMILY_NOI_FIELDS.map((f) => f.key)).toEqual(
      expect.arrayContaining(["monthlyRentCollectedCents", "valuationCents", "valuationBasis", "structureClass"]),
    );
  });

  it("the sidebar child sits inside the Rentals module and is gated to multifamily alone", () => {
    const sidebar = read("client/src/components/layout-sidebar.tsx");
    const start = sidebar.indexOf('id: "landlord"');
    const end = sidebar.indexOf('id: "flipper"', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const rentals = sidebar.slice(start, end);
    const child = rentals.split("\n").find((l) => l.includes('href: "/multifamily/underwrite"'));
    expect(child, "the desk is not a child of the Rentals module").toBeDefined();
    expect(child).toMatch(/businessTypeOnly:\s*\["multifamily"\]\s*}/);
    expect(sidebar.split('href: "/multifamily/underwrite"').length - 1).toBe(1);
  });

  it("the App route exists exactly once", () => {
    const app = read("client/src/App.tsx");
    expect(app.split('path="/multifamily/underwrite"').length - 1).toBe(1);
  });
});
