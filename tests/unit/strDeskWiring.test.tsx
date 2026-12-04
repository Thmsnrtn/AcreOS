// @vitest-environment jsdom
/**
 * The short-term-rental decision desk — the client wiring (Step 0 gap
 * sheet short_term_rental.md, work items 2+3, bar (b)). The server half
 * (POST /api/short-term-rental/underwrite, strUnderwritingRoute.test.ts)
 * landed first; the wiring was deferred on the bundle ceiling and lands
 * here, WITH the evidenceLadder flip it makes truthful (evidence rule
 * v2 credits `decided` only when a client calls the endpoint).
 * FALSIFYING: without this slice the page does not exist, App.tsx has no
 * /short-term-rental/underwrite route, and the Bookings panel carries no
 * desk link.
 *
 *   - /short-term-rental/underwrite renders the real workbench on
 *     str_acquisition, with a deep-linked property preselected;
 *   - recording stays DISABLED until the numbers, the call, the
 *     rationale and the review date are all answered — and enables once
 *     they are;
 *   - an unanswered assumption (occupancy left blank) keeps recording
 *     disabled: the engine refuses absent assumptions rather than
 *     defaulting them, and the desk mirrors that refusal;
 *   - the recorded POST goes to /api/short-term-rental/underwrite
 *     carrying the operator's review date; the only non-GET requests
 *     are the preview and the decision (nothing is sent to anyone,
 *     nothing is bought);
 *   - the desk is reached from the Bookings panel on /leases, not a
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
      url === "/api/scenarios/preview"
        ? {
            engineId: "str_acquisition",
            engineVersion: "v",
            metrics: [
              { id: "monthly_cash_flow", value: 84_500, unit: "cents" },
              { id: "cash_on_cash", value: 0.11, unit: "ratio" },
            ],
            assumptions: [],
            inputs: body.inputs,
          }
        : { decisionId: 901, scenarioId: 501 };
    return new Response(JSON.stringify(json), { status: 200, headers: { "Content-Type": "application/json" } });
  }),
}));

import UnderwriteStrPage from "../../client/src/pages/rentals/underwrite-str";

const ROOT = path.resolve(__dirname, "../..");
let container: HTMLDivElement;
let root: Root;
const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

async function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client }, React.createElement(UnderwriteStrPage)));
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
const recordBtn = () => q("underwrite-str-record") as HTMLButtonElement;
const field = (key: string) => q(`underwrite-str-field-${key}`) as HTMLInputElement;

/** The operator's own figures, typed as the operator types them. */
function typeFixture(skip?: string) {
  const values: Record<string, string> = {
    purchasePriceCents: "450000",
    closingCostsCents: "6000",
    adrCents: "250",
    occupancyPct: "62",
    guestFeesPerStayCents: "120",
    cleaningCostPerStayCents: "95",
    platformFeePct: "15",
    averageStayNights: "3",
    annualFixedExpensesCents: "9800",
  };
  for (const [key, value] of Object.entries(values)) {
    if (key === skip) continue;
    setValue(field(key), value);
  }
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
  it("renders the real workbench on str_acquisition with the deep-linked property", async () => {
    await render();
    expect(q("underwrite-str-workbench")).not.toBeNull();
    expect(q("underwrite-str-property")?.getAttribute("data-value")).toBe("7");
  });

  it("an unanswered occupancy keeps recording disabled — absent assumptions are refused, never defaulted", async () => {
    await render();
    typeFixture("occupancyPct");
    await settle();
    act(() => q("underwrite-str-kind-acquire")!.click());
    setValue(q("underwrite-str-rationale") as HTMLTextAreaElement, "The rate and season carry it on my own numbers.");
    act(() => q("underwrite-str-review-in-14")!.click());
    expect(recordBtn().disabled, "no occupancy answer means no underwrite").toBe(true);
  });

  it("recording waits for the call, the rationale and the review date — then records", async () => {
    await render();
    typeFixture();
    await settle();
    // Numbers previewed, but no call / rationale / review date yet.
    expect(recordBtn().disabled).toBe(true);

    act(() => q("underwrite-str-kind-acquire")!.click());
    setValue(q("underwrite-str-rationale") as HTMLTextAreaElement, "My own ADR and occupancy clear the floor after the channel cut and cleaning.");
    expect(recordBtn().disabled, "review date still unanswered").toBe(true);
    act(() => q("underwrite-str-review-in-14")!.click());
    expect(recordBtn().disabled).toBe(false);

    await act(async () => {
      recordBtn().click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(q("underwrite-str-recorded")).not.toBeNull();

    const decide = requests.find((r) => r.url === "/api/short-term-rental/underwrite");
    expect(decide?.method).toBe("POST");
    expect(decide?.body).toMatchObject({ propertyId: 7, kind: "acquire" });
    expect(typeof decide?.body.reviewDueAt).toBe("string");
    expect(decide?.body.inputs).toMatchObject({
      purchasePriceCents: 45_000_000,
      adrCents: 25_000,
      occupancyPct: 62,
      averageStayNights: 3,
    });
    // The flow writes nothing else and sends nothing to anyone.
    expect(requests.filter((r) => r.method !== "GET").map((r) => r.url).filter((u) => u !== "/api/scenarios/preview")).toEqual(["/api/short-term-rental/underwrite"]);
  });
});

describe("placement — reached from the Bookings panel, not a new door", () => {
  const app = stripComments(fs.readFileSync(path.join(ROOT, "client/src/App.tsx"), "utf8"));
  const panel = stripComments(fs.readFileSync(path.join(ROOT, "client/src/components/rentals/bookings-panel.tsx"), "utf8"));

  it("App.tsx routes /short-term-rental/underwrite to the desk behind ProtectedRoute", () => {
    expect(app).toMatch(/<Route path="\/short-term-rental\/underwrite">\s*\{\(\) => <ProtectedRoute component=\{UnderwriteStrPage\} \/>\}/);
    expect(app).toContain('import("@/pages/rentals/underwrite-str")');
  });

  it("the Bookings panel links to the desk", () => {
    expect(panel).toContain('"/short-term-rental/underwrite"');
    expect(panel).toContain('data-testid="str-underwrite-link"');
  });
});
