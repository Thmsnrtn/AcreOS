// @vitest-environment jsdom
/**
 * What the customer reads: the gain on a sold property, and the Portfolio P&L's
 * lines and notes, when the costs are all recorded, partly recorded, or on a
 * project that hasn't sold.
 */
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { queryClient } from "@/lib/queryClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children) }));

let root: Root;
let host: HTMLDivElement;
let answers: Record<string, { status: number; body: unknown }>;
let asked: string[];
const realFetch = globalThis.fetch;
const byTest = (id: string) => host.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;

beforeEach(() => {
  asked = [];
  answers = {};
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  globalThis.fetch = vi.fn(async (url: unknown) => {
    asked.push(String(url));
    const a = answers[String(url)] ?? { status: 404, body: {} };
    return new Response(JSON.stringify(a.body), { status: a.status, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  queryClient.clear();
  globalThis.fetch = realFetch;
});
async function show(node: React.ReactElement) {
  await act(async () => { root.render(React.createElement(QueryClientProvider, { client: queryClient }, node)); });
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}

describe("the gain on a sold property", () => {
  const badge = async (sale: unknown, over: object = {}, status = 200) => {
    answers["/api/properties/7/sale-result"] = { status, body: { sale } };
    const { HoldPeriodBadge } = await import("../../client/src/components/properties/hold-period-badge");
    await show(React.createElement(HoldPeriodBadge, {
      property: { id: 7, purchaseDate: new Date("2026-01-01T00:00:00Z"), soldDate: new Date("2026-07-01T00:00:00Z"), soldPrice: "230000", ...over },
    }));
  };

  it("is what the sale made after its costs, and the tax estimate follows it", async () => {
    await badge({ basis: "all_costs", cents: 1_765_000, missing: [] });
    expect(byTest("text-sale-gain")).toBe("Gain $17,650");
    expect(byTest("text-sale-costs-missing")).toBeNull();
    // 17% of $17,650, not of $100,000.
    expect(host.textContent).toContain("the timing cost is roughly $3,001.");
  });

  it("says which costs nobody recorded", async () => {
    await badge({ basis: "some_costs", cents: 4_000_000, missing: ["holding costs", "selling costs"] });
    expect(byTest("text-sale-gain")).toBe("Gain $40,000 before costs not recorded");
    expect(byTest("text-sale-costs-missing")).toBe("Not recorded on the rehab project, so not taken off: holding costs, selling costs.");
    expect(host.textContent).toContain("roughly $6,800, less once every cost is recorded.");
  });

  it("calls a loss a loss, with no tax estimate", async () => {
    await badge({ basis: "all_costs", cents: -500_000, missing: [] });
    expect(byTest("text-sale-gain")).toBe("Loss $5,000");
    expect(host.textContent).not.toContain("timing cost");
  });

  it("shows no figure when a price is missing, and says when it could not be read", async () => {
    await badge(null);
    expect(byTest("text-sale-gain")).toBeNull();
    expect(byTest("text-sale-gain-failed")).toBeNull();
    queryClient.clear();
    await act(async () => root.render(null));
    await badge(null, {}, 500);
    // A failed read is tried again before it is given up on.
    for (let i = 0; i < 100 && !byTest("text-sale-gain-failed"); i++) await act(async () => { await new Promise((r) => setTimeout(r, 100)); });
    expect(byTest("text-sale-gain")).toBeNull();
    expect(byTest("text-sale-gain-failed") ?? "nothing").toContain("Couldn't work out the gain");
  }, 20_000);

  it("asks nothing about a property still held", async () => {
    await badge(null, { soldDate: null, soldPrice: null });
    expect(asked).toEqual([]);
    expect(byTest("hold-period-held")).toContain("Current holding period");
  });
});

describe("the Portfolio P&L page", () => {
  const YEAR = new Date().getFullYear();
  const report = (otherCosts: number, rehabs: object) => ({
    orgId: 1, dealsAssigned: 0, dealsCountedAsFee: 0,
    periods: [{ label: `${YEAR}-Q1`, acquisitionCost: 130_000, saleProceeds: 230_000, interestIncome: 0, assignmentFees: 0, otherIncome: 0, otherCosts, totalRevenue: 230_000, grossProfit: 100_000, netProfit: 100_000 - otherCosts, grossMargin: 0.43, dealsAcquired: 1, dealsSold: 1 }],
    totals: { acquisitionCost: 130_000, saleProceeds: 230_000, interestIncome: 0, assignmentFees: 0, otherCosts, totalRevenue: 230_000, netProfit: 100_000 - otherCosts, cocReturn: 0.083, irr: null },
    rehabs,
  });
  const page = async (r: unknown) => {
    answers["/api/portfolio-pnl/periods"] = { status: 200, body: { years: [YEAR] } };
    answers[`/api/portfolio-pnl/${YEAR}`] = { status: 200, body: { report: r } };
    await show(React.createElement((await import("../../client/src/pages/portfolio-pnl")).default));
  };
  const rows = () => Object.fromEntries(Array.from(host.querySelectorAll("dl > div")).map((d) => [d.querySelector("dt")?.textContent, d.querySelector("dd")?.textContent]));

  it("takes the costs off between gross and net, in the quarter too", async () => {
    await page(report(82_350, { soldWithCostsMissing: 0, missing: [], notCountedYet: 0 }));
    expect(rows()).toMatchObject({ "Gross profit": "+$100,000.00", "Rehab, holding, closing and selling costs": "−$82,350.00", "Net profit": "+$17,650.00" });
    expect(host.querySelector('[aria-label="Quarterly revenue and profit"]')?.textContent).toContain("+$17,650.00");
    expect(byTest("pnl-rehab-missing-note")).toBeNull();
    expect(byTest("pnl-rehab-unsold-note")).toBeNull();
  });

  it("names what isn't recorded and what isn't counted yet", async () => {
    await page(report(0, { soldWithCostsMissing: 1, missing: ["holding costs"], notCountedYet: 66_350 }));
    expect(rows()).not.toHaveProperty("Rehab, holding, closing and selling costs");
    expect(byTest("pnl-rehab-missing-note")).toBe("One rehab sold this year with costs not recorded (holding costs). They are not taken off here, so the net profit reads high.");
    expect(byTest("pnl-rehab-unsold-note")).toBe("$66,350.00 is recorded on rehab projects with no closed sale deal. A project's costs come off in the year its sale deal closes, so this amount is in no year yet.");
  });
});
