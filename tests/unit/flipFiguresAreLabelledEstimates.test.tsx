// @vitest-environment jsdom
/**
 * Fix-and-flip surfaces — every ARV / MAO / rehab-budget figure a customer
 * sees is labelled an ESTIMATE and says whose it is (refuse-not-fabricate).
 *
 * Population (the three surfaces the founder named): /flip-analyzer (MAO card
 * after a calculation), the flip decision desk (FlipDecisionPanel), and
 * /rehabs (create form, list table, board). Each surface is RENDERED and the
 * labels are read from the DOM — no source scanning, so a comment cannot
 * satisfy or trip it.
 *
 * A figure label is a dt / th / label / board-card budget span whose text names
 * ARV, MAO, rehab estimate or budget. Its row must say "estimate" and carry a
 * source word (yours, saved calculation, scope, entered…). Each surface has a
 * floor on how many labels it must yield, so a selector that silently stops
 * matching cannot read as "all clean".
 *
 * MUTATION PROBES (each went RED, then restored): revert any one label to the
 * bare "ARV" / "Budget" / "MAO" wording; drop the rehab-estimate source note.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Route, Router } from "wouter";
import { computeMao, resolveFlipDefaults, PLATFORM_FLIP_DEFAULTS } from "../../server/services/flipUnderwriting";

vi.mock("@/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("div", null, children),
}));
import FlipAnalyzerPage from "../../client/src/pages/flip-analyzer";
import RehabsPage from "../../client/src/pages/rehabs";
import { FlipDecisionPanel } from "../../client/src/components/flip/FlipDecisionPanel";

const FIGURE = /\b(ARV|MAO)\b|rehab estimate|\bbudget\b/i;
const SOURCE = /(your|saved|entered|stated|scope|calculation)/i; // no \b: dt text concatenates label+note

/** Rendered figure labels: each is `[label text, row text that must carry the estimate + source]`. */
function figureLabels(c: HTMLElement): Array<{ label: string; row: string }> {
  const out: Array<{ label: string; row: string }> = [];
  c.querySelectorAll("dt, th, label").forEach((el) => {
    const t = (el.textContent ?? "").trim();
    if (!FIGURE.test(t)) return;
    out.push({ label: t, row: el.tagName === "DT" ? (el.parentElement?.textContent ?? t) : t });
  });
  // The MAO card headline and the board cards' budget span are not dt/th/label.
  c.querySelectorAll("p, span").forEach((el) => {
    if (el.children.length > 0) return;
    const t = (el.textContent ?? "").trim();
    if (/^your mao\b/i.test(t) || /^\$[\d,]+ budget\b/i.test(t)) out.push({ label: t, row: t });
  });
  return out;
}
function expectAllEstimates(c: HTMLElement, floor: number) {
  const labels = figureLabels(c);
  expect(labels.length, "surface yielded too few figure labels — selector went blind").toBeGreaterThanOrEqual(floor);
  for (const { label, row } of labels) {
    expect(row, `"${label}" is not labelled an estimate`).toMatch(/estimate/i);
    expect(row, `"${label}" does not say whose estimate it is`).toMatch(SOURCE);
  }
}

let container: HTMLDivElement;
let root: Root;
const flush = () => act(async () => { for (let i = 0; i < 4; i++) await new Promise((r) => setTimeout(r, 5)); });
const wrap = (node: React.ReactNode, path = "/") =>
  React.createElement(QueryClientProvider, { client: new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } }) },
    React.createElement(Router, null, React.createElement(Route, { path }, node)));

function json(b: unknown) {
  return Promise.resolve(new Response(JSON.stringify(b), { status: 200, headers: { "Content-Type": "application/json" } }));
}
function fetchMock(url: string, init?: RequestInit) {
  const body = init?.body ? JSON.parse(String(init.body)) : null;
  if (url.startsWith("/api/properties")) return json([{ id: 7, address: "1 Main", city: "A", state: "GA", apn: "1" }]);
  if (url === "/api/flip-analyzer/defaults") {
    const r = resolveFlipDefaults(null);
    return json({ values: r.values, sources: r.sources, isCustomised: r.isCustomised, platformDefaults: PLATFORM_FLIP_DEFAULTS });
  }
  if (url.startsWith("/api/flip-analyzer/subject/"))
    return json({
      property: { id: 7, apn: "1", address: "1 Main", city: "A", state: "GA", zip: "30315", squareFeet: 1650, locatable: true },
      arv: { arvCents: 28_500_000, source: "saved_arv", confidence: "medium", compCount: 3, calculatedAt: "2026-07-01T12:00:00.000Z" },
      rehabEstimate: { cents: 4_500_000, source: "rehab_budget", rehabId: "r1" },
      monthlyHoldingCostCents: null,
      priceCandidates: { purchasePriceCents: null, listPriceCents: null },
    });
  if (url === "/api/flip-analyzer/mao") {
    const r = resolveFlipDefaults(null);
    const res = computeMao({ arvCents: body.arvCents, rehabEstimateCents: body.rehabEstimateCents ?? 0, purchasePriceCents: null, feeCents: 0, defaults: r.values });
    return json({ ...res, arvSource: "saved_arv", arvBasis: null, rulesAreCustomised: r.isCustomised });
  }
  if (url.startsWith("/api/rehabs/")) return json({ totals: { budgetCents: 4_300_000 }, items: [{ budgetCents: 2_500_000 }] });
  if (url === "/api/rehabs")
    return json({ rehabs: [{ id: "r1", propertyId: 7, name: "1 Main", status: "demo", startedAt: null, plannedListingDate: null, purchasePriceCents: 10_000_000, budget: { cents: 6_500_000, source: "typed" }, spentTotalCents: 1_000_000, arvCents: 24_500_000, updatedAt: "2026-07-01" }] });
  if (url === "/api/flip-analyzer/comps")
    return json({ status: "unavailable", reason: "provider_not_configured", message: "none", comps: [], subjectSqft: 1650 });
  return json([]);
}

beforeEach(() => {
  window.history.pushState({}, "", "/");
  vi.stubGlobal("fetch", vi.fn((i: RequestInfo | URL, init?: RequestInit) => fetchMock(String(i), init)));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("fix-and-flip figures are labelled estimates, with a source", () => {
  it("/flip-analyzer MAO card", async () => {
    window.history.pushState({}, "", "/flip-analyzer/7");
    await act(async () => root.render(wrap(React.createElement(FlipAnalyzerPage), "/flip-analyzer/:propertyId")));
    await flush();
    const input = container.querySelector<HTMLInputElement>('[data-testid="input-flip-arv"]')!;
    await act(async () => { input.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
    await flush();
    expect(container.querySelector('[data-testid="flip-mao-result"]')).not.toBeNull();
    expectAllEstimates(container, 4); // MAO headline, ARV row, Rehab estimate row + the ARV input label
  });

  it("flip decision desk", async () => {
    await act(async () => root.render(wrap(React.createElement(FlipDecisionPanel, {
      screenRun: true, propertyId: 7, arvCents: 30_000_000, savedArvCents: 30_000_000, arvFromCompMedian: false,
      rehabProjectId: null, rehabFieldCents: 4_000_000, purchasePriceCents: 15_000_000, feeCents: 0, holdComparisonSeen: null,
    }))));
    await flush();
    expect(container.querySelector('[data-testid="flip-decision-metrics"]')).not.toBeNull();
    expectAllEstimates(container, 3); // ARV, Rehab estimate, MAO
  });

  it("/rehabs form, list table and board", async () => {
    await act(async () => root.render(wrap(React.createElement(RehabsPage))));
    await flush();
    const click = (el: Element) => act(async () => { el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true })); });
    await click([...container.querySelectorAll("button")].find((b) => /new rehab/i.test(b.textContent ?? ""))!);
    expect(container.querySelector("#rehab-budget-total")).not.toBeNull();
    expectAllEstimates(container, 4); // budget + ARV form labels, budget + ARV table headers
    await click(container.querySelector('button[aria-label="Board view"]')!);
    await flush();
    expect(container.textContent).toMatch(/\$65,000 budget/);
    expectAllEstimates(container, 3); // form budget + ARV labels, board card (the table is replaced by the board)
  });
});
