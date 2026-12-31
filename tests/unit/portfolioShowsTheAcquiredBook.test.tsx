// @vitest-environment jsdom
/**
 * Finance > Portfolio and Finance > Forecast, rendered, for a customer who
 * bought notes: the acquired book is its own labelled line, a customer who
 * holds only bought notes never reads "$0" or "no notes", and a failed read
 * never reads as $0.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock("@/components/ui/chart", () => ({ CartesianChart: () => null }));

import PortfolioPage from "../../client/src/pages/portfolio";
import CashFlowPage from "../../client/src/pages/cash-flow";

const acquired = { totalNotes: 3, activeNotes: 2, totalPortfolioValue: 27_850.5, totalMonthlyPayment: 342.66, delinquentCount: 1 };
const none = { totalNotes: 0, activeNotes: 0, totalPortfolioValue: 0, totalMonthlyPayment: 0, delinquentCount: 0 };
const summary = (own: boolean, bought: object) => ({
  totalNotes: own ? 1 : 0, activeNotes: own ? 1 : 0, totalPortfolioValue: own ? 500 : 0, totalMonthlyPayment: own ? 300 : 0,
  totalOriginalPrincipal: own ? 10_000 : 0, averageInterestRate: own ? 9 : 0, statusBreakdown: [], byBook: { acquired: bought },
});
const bucket = { count: 0, value: 0 };
const delinquency = {
  delinquencyRate: 0, atRiskAmount: 0, totalDelinquentNotes: 0, totalPrincipalCollected: 9_500, totalInterestCollected: 2_500, monthlyBreakdown: [],
  agingBuckets: { current: bucket, days30: bucket, days60: bucket, days90: bucket, days90Plus: bucket },
};
const month = (expectedPayments: number) => ({ month: "Jan 27", expectedPayments, principal: expectedPayments, interest: 0 });
const projections = {
  totalLent: 10_000, totalCollected: 12_000, collectedPctOfLent: 120, projectedIncome: [month(300), month(205.28), month(0)],
  dueAtMaturity: { notes: 1, amount: 50_000 },
  amortizationSummary: { totalExpectedInterest: null, totalPaymentsRemaining: null, activeNotes: 1 },
};
const forecast = (months: object[], income = 0) => ({ summary: {
  totalProjectedIncome: income, totalProjectedExpenses: 0, netCashFlow: income, incomeBySource: {}, expensesByCategory: {},
  monthlyBreakdown: months, highRiskNoteCount: 0, averagePaymentRiskScore: null, assumptions: [],
} });

let container: HTMLDivElement;
let root: Root;
let served: Record<string, unknown>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  served = {
    "/api/ai/portfolio/alerts": { alerts: [], total: 0, bySeverity: {} },
    "/api/ai/compliance/rules": [],
    "/api/finance/delinquency": delinquency,
    "/api/finance/projections": projections,
    "/api/cash-flow/portfolio/high-risk": { highRisk: [] },
    "/api/cash-flow/portfolio/timeline": { timeline: [] },
  };
  // A path that is not served fails, as a broken read does.
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const body = await served[String(input).split("?")[0]];
    return new Response(JSON.stringify(body ?? { error: "x" }), { status: body ? 200 : 500, headers: { "Content-Type": "application/json" } });
  });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function render(Page: React.ComponentType, stillLoading = 0) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => { root.render(<QueryClientProvider client={client}><Page /></QueryClientProvider>); });
  const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
  for (let i = 0; i < 60 && client.isFetching() > stillLoading; i++) await tick();
  await tick(); // the last answer reaches the screen a turn after it arrives
  expect(client.isFetching()).toBe(stillLoading);
  return container.textContent ?? "";
}
const el = (id: string) => container.querySelector(`[data-testid="${id}"]`);
const LINE = "2 active of 3 acquired notes · $27,850.50 outstanding · $342.66/mo scheduled · 1 past due";

describe("Portfolio", () => {
  it("shows the bought notes on their own line, beside figures that leave them out", async () => {
    served["/api/finance/portfolio-summary"] = summary(true, acquired);
    await render(PortfolioPage);
    expect(el("portfolio-acquired-book")?.textContent).toContain(LINE);
    expect(el("portfolio-acquired-book")?.textContent).toContain("These notes aren't in them.");
    expect(el("link-portfolio-acquired-book")?.getAttribute("href")).toBe("/notes");
    expect(el("text-total-portfolio-value")?.textContent).toBe("$500");
    expect(el("text-active-notes-count")?.textContent).toBe("1");
  });

  it("only bought notes: the acquired book, and not one $0 or 'no notes'", async () => {
    served["/api/finance/portfolio-summary"] = summary(false, acquired);
    const text = await render(PortfolioPage);
    expect(el("portfolio-acquired-book")?.textContent).toContain(LINE);
    expect(text).toContain("You haven't written any loans of your own yet");
    expect(text).not.toMatch(/\$0(?!\d)|No notes|0\.00%/);
    expect(el("text-total-portfolio-value")).toBeNull();
    expect(el("chart-projected-income")).toBeNull();
  });

  it("no bought notes: no acquired line", async () => {
    served["/api/finance/portfolio-summary"] = summary(true, none);
    const text = await render(PortfolioPage);
    expect(el("portfolio-acquired-book")).toBeNull();
    expect(text).not.toMatch(/acquired/i);
  });

  it("says what was lent and collected, and claims no return on it", async () => {
    served["/api/finance/portfolio-summary"] = summary(true, none);
    const text = await render(PortfolioPage);
    expect(el("text-total-lent")?.textContent).toBe("$10,000");
    expect(el("text-total-collected")?.textContent).toBe("$12,000");
    expect(el("text-collected-pct")?.textContent).toBe("120% of the amount lent, principal and interest together");
    expect(text).not.toMatch(/cash-on-cash|ROI|yield|return/i);
    expect(el("text-projected-total")?.textContent).toBe(
      "$505 over the 12 months. Not included: $50,000 owed in full on 1 note whose maturity date falls by then.",
    );
    expect(el("text-payments-remaining")?.textContent).toBe("—");
    expect(el("text-expected-interest")?.textContent).toBe("—");
  });

  it.each(["/api/finance/portfolio-summary", "/api/finance/projections", "/api/finance/delinquency"])("a failed %s is an error, never a zero", async (path) => {
    served["/api/finance/portfolio-summary"] = summary(true, acquired);
    delete served[path];
    const text = await render(PortfolioPage);
    expect(el("portfolio-financials-error")).not.toBeNull();
    expect(text).not.toMatch(/\$\d|No notes to display/);
  });
});

describe("Forecast", () => {
  it("says the bought notes are not in it", async () => {
    served["/api/finance/portfolio-summary"] = summary(true, acquired);
    served["/api/cash-flow/portfolio/summary"] = forecast([{ month: "2027-01", income: 300, expenses: 0, net: 300 }], 300);
    const text = await render(CashFlowPage);
    expect(el("forecast-excludes-acquired")?.textContent).toContain("The 3 notes you acquired aren't in this forecast.");
    expect(text).toContain("$300");
  });

  it("only bought notes: says so instead of a page of $0", async () => {
    served["/api/finance/portfolio-summary"] = summary(false, acquired);
    served["/api/cash-flow/portfolio/summary"] = forecast([]);
    const text = await render(CashFlowPage);
    expect(el("forecast-only-acquired")?.textContent).toContain("The 3 notes you acquired are on the Acquired notes page.");
    expect(el("forecast-only-acquired")?.querySelector("a")?.getAttribute("href")).toBe("/notes");
    expect(text).not.toMatch(/\$0(?!\d)|no active notes|No high-risk/i);
  });

  it("does not flash $0 while it is still finding out about the bought notes", async () => {
    served["/api/finance/portfolio-summary"] = new Promise(() => undefined);
    served["/api/cash-flow/portfolio/summary"] = forecast([]);
    expect(await render(CashFlowPage, 1)).not.toMatch(/\$0/);
  });

  it("no bought notes says nothing about them; a failed read says they are never included", async () => {
    served["/api/cash-flow/portfolio/summary"] = forecast([{ month: "2027-01", income: 300, expenses: 0, net: 300 }], 300);
    await render(CashFlowPage);
    expect(el("forecast-excludes-acquired")?.textContent).toContain("Notes you acquired aren't in this forecast.");
    served["/api/finance/portfolio-summary"] = summary(true, none);
    act(() => root.unmount());
    root = createRoot(container);
    await render(CashFlowPage);
    expect(el("forecast-excludes-acquired")).toBeNull();
  });

  it("a failed high-risk read is not '0 high-risk notes, portfolio looks healthy'", async () => {
    served["/api/finance/portfolio-summary"] = summary(true, none);
    served["/api/cash-flow/portfolio/summary"] = forecast([{ month: "2027-01", income: 300, expenses: 0, net: 300 }], 300);
    delete served["/api/cash-flow/portfolio/high-risk"];
    await render(CashFlowPage);
    const tab = Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).find((t) => t.textContent?.includes("High-risk notes"))!;
    expect(tab.textContent).toBe("High-risk notes");
    await act(async () => { tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
    expect(el("cash-flow-high-risk-error")).not.toBeNull();
    expect(container.textContent).not.toContain("Portfolio looks healthy");
  });
});
