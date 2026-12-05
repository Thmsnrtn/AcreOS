// @vitest-environment jsdom
/**
 * The mobile-home decision desk (Step 0 gap sheet mobile_home.md, work
 * item 3, bar (b)) — the client half that makes the decision route
 * REACHABLE, which is what the readiness measurement credits.
 * FALSIFYING: on the server-only tree (PR #946) the page does not
 * exist, App.tsx has no /mobile-home/underwrite route, and the Units
 * panel carries no desk link.
 *
 *   - /mobile-home/underwrite renders the real workbench on
 *     mobile_home_acquisition, with a deep-linked property preselected;
 *   - recording stays DISABLED until the numbers, the call, the
 *     rationale and the review date are all answered — and enables once
 *     they are;
 *   - the recorded POST goes to /api/mobile-home/underwrite carrying
 *     the operator's review date; the only non-GET requests are the
 *     preview and the decision (nothing is sent to anyone, nothing is
 *     bought);
 *   - DESK PARITY with multifamily: the desk previews through the
 *     desk-scoped /api/mobile-home/preview with { propertyId, inputs } —
 *     never the shared preview — and the client never types or sends a
 *     measuredOpEx* key: measured expenses are derived server-side;
 *   - the POH/TOH mix crosses the wire exactly as the operator
 *     recorded it — the desk records their designation and presents it
 *     as nothing else (no registry check exists or is claimed);
 *   - the desk is reached from the Units panel's pads surface, not a
 *     new door.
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
      url === "/api/mobile-home/preview"
        ? {
            engineId: "mobile_home_acquisition",
            engineVersion: "v",
            metrics: [
              { id: "annual_noi", value: 11_040_000, unit: "cents" },
              { id: "cap_rate", value: 0.1299, unit: "ratio" },
            ],
            assumptions: [],
            inputs: body.inputs,
          }
        : { decisionId: 901, scenarioId: 501 };
    return new Response(JSON.stringify(json), { status: 200, headers: { "Content-Type": "application/json" } });
  }),
}));

import MobileHomeUnderwritePage from "../../client/src/pages/mobile-home/underwrite";
import { MOBILE_HOME_ACQUISITION_FIELDS } from "../../shared/economics/fields/mobileHomeAcquisition";

const ROOT = path.resolve(__dirname, "../..");
let container: HTMLDivElement;
let root: Root;
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

async function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client }, React.createElement(MobileHomeUnderwritePage)));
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
function setValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value")!.set!;
  act(() => {
    setter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const recordBtn = () => q("underwrite-mobile-home-record") as HTMLButtonElement;
const field = (key: string) => q(`underwrite-mobile-home-field-${key}`) as HTMLInputElement;

/** The recorded-figures fixture, typed as the operator types it. */
function typeFixture() {
  setValue(field("purchasePriceCents"), "850000");
  setValue(field("lotCount"), "40");
  setValue(field("occupiedLotCount"), "32");
  setValue(field("parkOwnedHomeCount"), "10");
  setValue(field("monthlyLotRentCents"), "14400");
  setValue(field("monthlyPohHomeRentCents"), "3000");
  setValue(field("utilityRecoveryMonthlyCents"), "400");
  setValue(field("downPaymentPct"), "25");
  setValue(field("interestRatePct"), "7");
  setValue(field("amortizationYears"), "20");
}

beforeEach(() => {
  requests.length = 0;
  h.search = "propertyId=7";
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("the desk", () => {
  it("renders the real workbench on mobile_home_acquisition with the deep-linked property", async () => {
    await render();
    expect(q("underwrite-mobile-home-workbench")).not.toBeNull();
    expect(q("underwrite-mobile-home-property")?.getAttribute("data-value")).toBe("7");
    // All four calls the route accepts are on the desk.
    for (const kind of ["acquire", "offer", "hold", "pass"]) {
      expect(q(`underwrite-mobile-home-kind-${kind}`), `kind ${kind}`).not.toBeNull();
    }
  });

  it("the page copy keeps the home designation the operator's own record", async () => {
    await render();
    expect(container.textContent).toMatch(/your own record/);
    expect(container.textContent).toMatch(/not\s+checked against any title or registry/);
  });

  it("recording waits for the call, the rationale and the review date — then records", async () => {
    await render();
    typeFixture();
    await settle();
    // Numbers previewed, but no call / rationale / review date yet.
    expect(recordBtn().disabled).toBe(true);

    act(() => q("underwrite-mobile-home-kind-offer")!.click());
    setValue(q("underwrite-mobile-home-rationale") as HTMLTextAreaElement, "The recorded pads carry the income; expenses are measured from a full year of records.");
    expect(recordBtn().disabled, "review date still unanswered").toBe(true);
    act(() => q("underwrite-mobile-home-review-in-14")!.click());
    expect(recordBtn().disabled).toBe(false);

    await act(async () => {
      recordBtn().click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(q("underwrite-mobile-home-recorded")).not.toBeNull();

    const decide = requests.find((r) => r.url === "/api/mobile-home/underwrite");
    expect(decide?.method).toBe("POST");
    expect(decide?.body).toMatchObject({ propertyId: 7, kind: "offer" });
    expect(typeof decide?.body.reviewDueAt).toBe("string");
    // The operator's recorded figures cross the wire as recorded —
    // the POH count and its home rent as a pair, never decomposed.
    expect(decide?.body.inputs).toMatchObject({
      purchasePriceCents: 85_000_000,
      lotCount: 40,
      occupiedLotCount: 32,
      parkOwnedHomeCount: 10,
      monthlyLotRentCents: 1_440_000,
      monthlyPohHomeRentCents: 300_000,
    });
    // Measured expenses are the server's to derive: no measuredOpEx* key is ever sent.
    for (const r of requests) {
      for (const k of Object.keys((r.body?.inputs ?? {}) as Record<string, unknown>)) {
        expect(k.startsWith("measuredOpEx"), `${r.url} sent ${k}`).toBe(false);
      }
    }
    // The flow writes nothing else and sends nothing to anyone: the desk
    // preview (any number of times) and exactly one decision.
    const writes = requests.filter((r) => r.method !== "GET").map((r) => r.url);
    expect(new Set(writes)).toEqual(new Set(["/api/mobile-home/preview", "/api/mobile-home/underwrite"]));
    expect(writes.filter((u) => u === "/api/mobile-home/underwrite")).toHaveLength(1);
  });

  it("previews through /api/mobile-home/preview with { propertyId, inputs } — never the shared preview", async () => {
    await render();
    typeFixture();
    await settle();
    const previews = requests.filter((r) => r.url.endsWith("/preview"));
    expect(previews.length).toBeGreaterThan(0);
    for (const p of previews) {
      expect(p.url).toBe("/api/mobile-home/preview");
      expect(p.body.propertyId).toBe(7);
      expect(p.body.engineId).toBeUndefined();
    }
    expect(requests.some((r) => r.url === "/api/scenarios/preview")).toBe(false);
  });

  it("no preview fires before a property is chosen — there is no ledger to measure", async () => {
    h.search = "";
    await render();
    typeFixture();
    await settle();
    expect(requests.filter((r) => r.url.endsWith("/preview"))).toEqual([]);
  });

  it("the form carries operator inputs only — no measuredOpEx* field, and the one typed expense is the labelled ratio override", () => {
    const keys = MOBILE_HOME_ACQUISITION_FIELDS.map((f) => f.key);
    expect(keys.filter((k) => k.startsWith("measuredOpEx"))).toEqual([]);
    const ratio = MOBILE_HOME_ACQUISITION_FIELDS.find((f) => f.key === "opExBps");
    expect(ratio?.optional).toBe(true);
    expect(ratio?.label).toMatch(/override/i);
  });
});

describe("placement — reached from the Units panel's pads surface, not a new door", () => {
  const app = stripComments(fs.readFileSync(path.join(ROOT, "client/src/App.tsx"), "utf8"));
  const panel = stripComments(fs.readFileSync(path.join(ROOT, "client/src/components/rentals/units-panel.tsx"), "utf8"));

  it("App.tsx routes /mobile-home/underwrite to the desk behind ProtectedRoute", () => {
    expect(app).toMatch(/<Route path="\/mobile-home\/underwrite">\s*\{\(\) => <ProtectedRoute component=\{MobileHomeUnderwritePage\} \/>\}/);
    expect(app).toContain('import("@/pages/mobile-home/underwrite")');
  });

  it("the Units panel links to the desk", () => {
    expect(panel).toContain('"/mobile-home/underwrite"');
    expect(panel).toContain('data-testid="mobile-home-underwrite-link"');
  });
});
