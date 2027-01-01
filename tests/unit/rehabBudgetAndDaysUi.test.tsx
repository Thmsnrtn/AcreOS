// @vitest-environment jsdom
/**
 * The rehab screens say which budget they show, let it and the start date be
 * corrected, and never count days past a close (hunt 11, findings 2, 4 and 7).
 * The real pages over a fetch mock.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

vi.mock("wouter", async (orig) => ({ ...(await orig<typeof import("wouter")>()), useRoute: () => [true, { id: "r1" }] }));
vi.mock("../../client/src/components/rehabs/draws-section", () => ({ DrawsSection: () => null }));
vi.mock("../../client/src/hooks/use-persona", () => ({ usePersona: () => null }));
vi.mock("../../client/src/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children) }));
vi.mock("../../client/src/components/parcels/arv-calculator", () => ({ ArvCalculator: () => null }));
vi.mock("../../client/src/components/rehabs/rehab-photo-gallery", () => ({ RehabPhotoGallery: () => null }));
vi.mock("../../client/src/components/rehabs/bids-section", () => ({ BidsSection: () => null }));

import { queryClient } from "../../client/src/lib/queryClient";
import RehabsPage from "../../client/src/pages/rehabs";
import RehabDetailPage from "../../client/src/pages/rehab-detail";
import { TypeSpecificWidgets } from "../../client/src/components/dashboard/type-specific-widgets";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const defaults = queryClient.getDefaultOptions();
queryClient.setDefaultOptions({ ...defaults, queries: { ...defaults.queries, retry: false } });

let served: Record<string, { body: unknown; status?: number }>;
let writes: Array<{ method: string; url: string; body: unknown }>;
let container: HTMLDivElement;
let root: Root;

const byId = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const text = () => container.textContent ?? "";
async function flush() {
  for (let i = 0; i < 8; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function mount(el: React.ReactElement) {
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(TooltipProvider, null, el)));
  });
  await flush();
}
async function type(id: string, value: string) {
  const input = container.querySelector<HTMLInputElement>(`#${id}`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function click(el: Element | null | undefined) {
  expect(el, "element to click").toBeTruthy();
  await act(async () => { el!.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
  await flush();
}
const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);

beforeEach(() => {
  served = { "/api/rehab-scope-templates": { body: { templates: [] } } };
  writes = [];
  queryClient.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (method !== "GET") {
      writes.push({ method, url, body: JSON.parse(String(init?.body ?? "null")) });
      return new Response(JSON.stringify({ rehab: {} }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const hit = served[url] ?? { body: {} };
    return new Response(JSON.stringify(hit.body), { status: hit.status ?? 200, headers: { "Content-Type": "application/json" } });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("Active rehabs", () => {
  const row = (id: string, budget: unknown, spentTotalCents = 1_000_000) => ({
    id, propertyId: 1, name: id, status: "framing", startedAt: null, plannedListingDate: null, purchasePriceCents: null, budget, spentTotalCents, arvCents: null, updatedAt: "2026-07-01",
  });
  beforeEach(() => {
    served["/api/rehabs"] = { body: { rehabs: [row("a", { cents: 6_000_000, source: "lines" }), row("b", { cents: 4_500_000, source: "typed" }), row("c", { cents: null, source: null })] } };
  });

  it("the list shows the budget, which figure it is, and no variance without one", async () => {
    await mount(React.createElement(RehabsPage));
    expect(byId("rehab-budget-a")?.textContent).toBe("$60,000from your line items");
    expect(byId("rehab-budget-b")?.textContent).toBe("$45,000from the total you typed");
    expect(byId("rehab-variance-a")?.textContent).toMatch(/50,000/);
    expect(byId("rehab-budget-c")?.textContent).toBe("—");
    expect(byId("rehab-variance-c")?.textContent).toBe("—");
  });

  it("the board shows the same, and a failed load says so instead of empty columns", async () => {
    await mount(React.createElement(RehabsPage));
    await click(container.querySelector('button[aria-label="Board view"]'));
    expect(text()).toContain("$60,000 budget (your estimate, from your line items)");
    expect(text()).toContain("No budget yet");

    served["/api/rehabs"] = { body: { error: "internal", message: "x" }, status: 500 };
    await act(async () => { queryClient.clear(); root.unmount(); });
    root = createRoot(container);
    await mount(React.createElement(RehabsPage));
    await click(container.querySelector('button[aria-label="Board view"]'));
    expect(text()).toMatch(/couldn't load|went wrong|try again/i);
    expect(text()).not.toMatch(/listed|framing/i);
  });
});

describe("the project page", () => {
  const detail = (rehab: object = {}, totals: object = {}) => ({
    rehab: {
      id: "r1", propertyId: 1, name: "1 Elm", status: "framing", startedAt: "2026-03-01", plannedListingDate: null, purchasePriceCents: 10_000_000, purchaseClosingCents: null,
      budgetTotalCents: 4_500_000, spentTotalCents: 3_000_000, holdingCostMonthlyCents: 300_000, arvCents: 24_500_000, targetMarginCents: null, notes: null, ...rehab,
    },
    items: [],
    estimateLock: { locked: false },
    variance: { lines: [], flags: [], project: { estimateCents: 0, committedCents: null, committedLineCount: 0, uncommittedLineCount: 0, actualCents: 0, actualVsEstimateCents: 0, actualVsCommittedCents: null } },
    totals: { budgetCents: 6_000_000, committedCents: 0, spentCents: 3_000_000, varianceCents: -3_000_000, byCategory: {}, daysOnSite: 30, accruedHoldingCents: 300_000, holdingEndedOn: null, holdingNotCounted: null, ...totals },
  });
  const open = async (rehab?: object, totals?: object) => {
    served["/api/rehabs/r1"] = { body: detail(rehab, totals) };
    await mount(React.createElement(RehabDetailPage));
  };

  it("with priced lines, the budget, the share spent and the margin use them, and the typed total is not offered", async () => {
    await open();
    expect(byId("rehab-budget-tile")?.textContent).toBe("$60,000");
    expect(text()).toContain("from your line items");
    expect(text()).toContain("50% spent");
    // $245,000 less $100,000 less $60,000.
    expect(text()).toContain("$85,000");
    expect(byId("rehab-budget-source")?.textContent).toContain("The $45,000 you typed is no longer used.");
    expect(container.querySelector("#rehab-typed-budget")).toBeNull();
  });

  it("with no priced line, the typed total is the budget and can be changed", async () => {
    await open({}, { budgetCents: 0 });
    expect(byId("rehab-budget-tile")?.textContent).toBe("$45,000");
    expect(text()).toContain("from the total you typed");
    expect(text()).toContain("$100,000");
    await type("rehab-typed-budget", "52,000");
    await click(button("Save budget and holding cost"));
    expect(writes).toEqual([{ method: "PATCH", url: "/api/rehabs/r1", body: { budgetTotalCents: 5_200_000 } }]);
  });

  it("no budget at all is not $0, and blanks clear while 0 is an answer", async () => {
    await open({ budgetTotalCents: null }, { budgetCents: 0 });
    expect(byId("rehab-budget-tile")?.textContent).toBe("—");
    expect(text()).toContain("No budget to measure against yet");
    expect((button("Save budget and holding cost") as HTMLButtonElement).disabled).toBe(true);
    await type("rehab-typed-budget", "4k");
    expect((button("Save budget and holding cost") as HTMLButtonElement).disabled).toBe(true);
    await type("rehab-typed-budget", "0");
    await type("rehab-monthly-holding", "");
    await type("rehab-start-date", "2026-03-05");
    await click(button("Save budget and holding cost"));
    expect(writes[0].body).toEqual({ budgetTotalCents: 0, holdingCostMonthlyCents: null, startedAt: "2026-03-05" });
  });

  it.each([
    ["stopped", {}, { holdingEndedOn: "2026-03-31" }, /\$100\/day, stopped .*Mar.*31/],
    ["end not known", { status: "closed" }, { daysOnSite: null, accruedHoldingCents: null, holdingNotCounted: "no_end" }, /no closing date is recorded, so the end isn't known/],
    ["no start", { startedAt: null }, { daysOnSite: null, accruedHoldingCents: null, holdingNotCounted: "no_start" }, /add a start date below/],
    ["no monthly cost", { holdingCostMonthlyCents: null }, { accruedHoldingCents: null }, /add a monthly holding cost below/],
  ])("the holding cost says its state: %s", async (_name, rehab, totals, want) => {
    await open(rehab, totals);
    expect(byId("rehab-holding-note")?.textContent).toMatch(want);
  });
});

describe("the Today card", () => {
  const rehab = (i: number, over = {}) => ({ id: `r${i}`, name: `P${i}`, status: "framing", budgetCents: 1_000_000, budgetSource: "lines", spentCents: 250_000, spentPct: 25, arvCents: 25_000_000, flags: [], ...over });
  const widget = async (body: unknown) => {
    served["/api/flipper/dashboard"] = { body };
    await mount(React.createElement(TypeSpecificWidgets, { businessType: "fix_and_flip", organizationId: 1 }));
  };

  it("counts and adds every active project, and says the list is the latest few", async () => {
    await widget({
      hasData: true, activeRehabs: [rehab(1), rehab(2, { budgetCents: null, budgetSource: null, spentPct: null })],
      totals: { projectCount: 8, totalArvCents: 200_000_000, noArvCount: 1, totalBudgetCents: 1, totalSpentCents: 1, noBudgetCount: 1, spentPct: 25 }, stalledDraws: 0, necEligible: 0,
    });
    expect(text()).toContain("8 projects");
    expect(text()).toContain("$2000K");
    expect(text()).toContain("Showing the latest 2 of 8. See all");
    expect(text()).toContain("25% of budget spent (1 without a budget left out)");
    expect(text()).toContain("1 without an ARV left out");
    expect(text()).toContain("$2,500 spent, no budget yet");
  });

  it("with no active project it still shows the contractor and draw counts", async () => {
    await widget({
      hasData: true, activeRehabs: [], stalledDraws: 2, necEligible: 3,
      totals: { projectCount: 0, totalArvCents: 0, noArvCount: 0, totalBudgetCents: 0, totalSpentCents: 0, noBudgetCount: 0, spentPct: null },
    });
    expect(text()).toContain("2 stalled draws");
    expect(text()).toContain("3");
    expect(text()).not.toContain("Active rehabs");
  });
});
