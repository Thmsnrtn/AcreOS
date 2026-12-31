// @vitest-environment jsdom
/**
 * The screens behind a flip's profit: where purchase closing costs are typed,
 * and what Finance calls each figure. Real components, rendered.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

vi.mock("wouter", () => ({
  useRoute: () => [true, { id: "r1" }],
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => React.createElement("a", { href }, children),
}));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children) }));
vi.mock("@/hooks/use-document-title", () => ({ useDocumentTitle: () => undefined }));
vi.mock("@/components/rehabs/draws-section", () => ({ DrawsSection: () => null }));
vi.mock("@/components/parcels/arv-calculator", () => ({ ArvCalculator: () => null }));
vi.mock("@/components/rehabs/rehab-photo-gallery", () => ({ RehabPhotoGallery: () => null }));
vi.mock("@/components/rehabs/bids-section", () => ({ BidsSection: () => null }));
vi.mock("@/components/property-combobox", () => ({
  PropertyCombobox: ({ onChange }: { onChange: (id: number) => void }) => React.createElement("button", { "data-testid": "pick", onClick: () => onChange(7) }, "pick"),
}));
vi.mock("@/hooks/use-persona", () => ({
  usePersona: () => "fix_flipper",
  useTerm: (k: string) => (k === "entity.property.plural" ? "Projects" : k),
  useVocabulary: () => (k: string) => ({ "entity.deal.plural": "Flips", "pipeline.stage.closed": "Sold" })[k] ?? k,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { queryClient } from "../../client/src/lib/queryClient";

let host: HTMLDivElement;
let root: Root;
let sent: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
let rehab: Record<string, unknown> = {};
let missing: string[] = [];
const realFetch = globalThis.fetch;
const q = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const text = (id: string) => q(id)?.textContent?.replace(/\s+/g, " ").trim() ?? "";
const settle = async () => { for (let i = 0; i < 4; i++) await act(async () => { await new Promise((r) => setTimeout(r, 15)); }); };

function detail() {
  const totals = { budgetCents: 0, committedCents: 0, spentCents: 6_000_000, varianceCents: 0, byCategory: {}, daysOnSite: null, accruedHoldingCents: null };
  return {
    rehab, items: [], totals,
    variance: { lines: [], project: { estimateCents: 0, committedCents: 0, committedLineCount: 0, uncommittedLineCount: 0, actualCents: 0, actualVsEstimateCents: 0, actualVsCommittedCents: null }, flags: [] },
    estimateLock: { locked: true, message: "" },
    exit: { decisions: [] },
    realized: {
      facts: { salePriceCents: 23_000_000, sellingCostsCents: 1_600_000, closingDate: "2026-12-10", recordedBy: "u", recordedAt: "2026-12-11T00:00:00Z" },
      scenario: null,
      grading: {
        holdDays: null, investedCents: null, realizedNetCents: missing.length ? null : 1_765_000, netMissing: missing, realizedRoiRatio: null,
        investedParts: { purchaseCents: 13_000_000, purchaseClosingCents: null, rehabSpentCents: 6_000_000, holdingRecordedCents: 375_000 },
        deltas: { saleVsArvCents: null, holdDaysVsScenarioDays: null, netVsScenarioProfitCents: null, roiVsScenarioRatio: null },
      },
    },
  };
}

beforeEach(() => {
  sent = [];
  missing = ["purchase closing costs"];
  rehab = { id: "r1", propertyId: 7, name: "12 Elm", status: "closed", startedAt: null, plannedListingDate: null, purchasePriceCents: 13_000_000, purchaseClosingCents: null, budgetTotalCents: null, spentTotalCents: 6_000_000, holdingCostMonthlyCents: null, arvCents: null, targetMarginCents: null };
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  globalThis.fetch = vi.fn(async (url: unknown, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      const body = JSON.parse(String(init?.body));
      sent.push({ method, url: String(url), body });
      Object.assign(rehab, body);
      return new Response(JSON.stringify({ rehab }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    const u = String(url);
    return new Response(JSON.stringify(u.includes("/api/rehabs/r1") ? detail() : u.endsWith("/api/rehabs") ? { rehabs: [] } : { templates: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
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
  await settle();
}
async function type(id: string, value: string) {
  const input = host.querySelector(`#${id}`) as HTMLInputElement;
  expect(input, id).toBeTruthy();
  expect(host.querySelector(`label[for="${id}"]`), `a label for ${id}`).toBeTruthy();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function press(label: string) {
  const button = Array.from(host.querySelectorAll("button")).find((b) => b.textContent?.trim() === label) as HTMLButtonElement;
  expect(button, label).toBeTruthy();
  await act(async () => { button.click(); });
  await settle();
}

describe("a project's purchase closing costs", () => {
  const page = async () => show(React.createElement((await import("../../client/src/pages/rehab-detail")).default));

  it("can be added on the project's page, and the missing profit says where", async () => {
    await page();
    expect(text("rehab-realized-grading")).toContain("purchase closing costs not recorded. What the purchase cost goes under “What you paid” at the top of this page.");
    expect((host.querySelector("#purchase-closing") as HTMLInputElement).value).toBe("");
    queryClient.setQueryData(["/api/finance/outcome"], {});
    queryClient.setQueryData(["/api/finance/portfolio-summary"], {});
    await type("purchase-closing", "2600.50");
    await press("Save what you paid");
    // Only what changed is sent.
    expect(sent).toEqual([{ method: "PATCH", url: "/api/rehabs/r1", body: { purchaseClosingCents: 260_050 } }]);
    expect((host.querySelector("#purchase-closing") as HTMLInputElement).value).toBe("2600.5");
    // Finance is read again rather than showing the old profit.
    for (const key of ["/api/finance/outcome", "/api/finance/portfolio-summary"]) expect(queryClient.getQueryState([key])?.isInvalidated, key).toBe(true);
  });

  it("0 is saved as 0, and a cleared box as not recorded", async () => {
    await page();
    await type("purchase-closing", "0");
    await press("Save what you paid");
    await type("purchase-closing", "");
    await press("Save what you paid");
    expect(sent.map((s) => s.body)).toEqual([{ purchaseClosingCents: 0 }, { purchaseClosingCents: null }]);
  });

  it.each([["2600", 260_000], ["0", 0], ["", undefined]])("typed as %j when the project is created", async (typed, cents) => {
    await show(React.createElement((await import("../../client/src/pages/rehabs")).default));
    await press("New rehab");
    await press("pick");
    await type("rehab-name", "12 Elm");
    if (typed) await type("rehab-purchase-closing", typed);
    await press("Create rehab");
    expect(sent).toHaveLength(1);
    expect(sent[0].body.purchaseClosingCents).toBe(cents);
  });
});

describe("Finance names what each figure leaves out", () => {
  const g = (basis: string, sales: number, cents: number, missingCosts: string[] = []) => ({ basis, sales, priceCents: 23_000_000 * sales, cents, missing: missingCosts });
  async function pnl(projects: object) {
    queryClient.setQueryData(["/api/finance/portfolio-summary"], {
      totalNotes: 0, activeNotes: 0, totalPortfolioValue: 0, totalMonthlyPayment: 0, monthlyCashFlow: [],
      projects: { salesWithoutPurchasePrice: 0, salesOutsideMargin: 0, top: [], ...projects },
    });
    const { PersonaFinanceHero } = await import("../../client/src/components/finance/PersonaFinanceHero");
    await show(React.createElement(PersonaFinanceHero));
  }

  it("a finished rehab is a net after every cost; the others stand apart from it", async () => {
    const groups = [g("all_costs", 1, 1_765_000), g("some_costs", 2, 4_000_000, ["holding costs", "selling costs"]), g("price_only", 1, 10_000_000)];
    await pnl({ netMtd: 17650, grossMarginPct: 7.7, monthSales: groups, marginSales: groups[0], salesOutsideMargin: 3 });
    expect(text("text-projects-net-label")).toBe("Net (MTD)");
    expect(text("text-projects-net-mtd")).toBe("$17,650");
    expect(text("text-projects-net-basis")).toBe("1 rehab sale, after every recorded cost.");
    expect(text("text-projects-margin-basis")).toContain("3 other sales are not in it.");
    expect(text("text-projects-also-some_costs")).toBe("Also sold this month: $40,000. 2 rehab sales. Not recorded on one or more of them, so not taken off: holding costs, selling costs.");
    expect(text("text-projects-also-price_only")).toContain("$100,000. 1 sale with no rehab project.");
  });

  it("with a cost missing, the figure is not called a net", async () => {
    const only = g("some_costs", 1, 2_025_000, ["purchase closing costs"]);
    await pnl({ netMtd: 20250, grossMarginPct: 8.8, monthSales: [only], marginSales: only });
    expect(text("text-projects-net-label")).toBe("Before costs not recorded (MTD)");
    expect(text("text-projects-net-basis")).toBe("1 rehab sale. Not recorded, so not taken off: purchase closing costs.");
  });

  it("with no rehab project, it is the sale price less the purchase", async () => {
    const only = g("price_only", 1, 10_000_000);
    await pnl({ netMtd: 100000, grossMarginPct: 43.5, monthSales: [only], marginSales: only, top: [
      { id: 1, label: "Fulton, GA", net: 50000, status: "listed", projected: true, basis: "some_costs", missing: ["selling costs"] },
      { id: 2, label: "Cobb, GA", net: 40000, status: "listed", projected: true, basis: "price_only", missing: [] },
    ] });
    expect(text("text-projects-net-label")).toBe("Sale price less purchase (MTD)");
    expect(text("text-projects-margin-basis")).toContain("Only the purchase price and any recorded closing costs are taken off.");
    expect(text("list-top-projects")).toContain("$50,000asking price less costs recorded so far");
    expect(text("list-top-projects")).toContain("$40,000asking price less purchase");
  });

  async function results(over: object) {
    queryClient.setQueryData(["/api/finance/outcome"], {
      dealsClosed: { total: 2, acquisitions: 1, dispositions: 1, assigned: 0, other: 0 }, excluded: { ownerFinancedSales: 0, salesMissingSalePrice: 0 },
      closingCostsRecordedOn: 0, included: "", beforeCosts: null, salesPriceOnly: 0, ...over,
    });
    const { CustomerOutcomeCard } = await import("../../client/src/components/finance/CustomerOutcomeCard");
    await show(React.createElement(CustomerOutcomeCard));
  }

  it("Your results: a sale with a cost missing sits outside the profit, by name", async () => {
    await results({ realisedProfit: { status: "shown", cents: 11_765_000, salesCounted: 2 }, salesPriceOnly: 1, beforeCosts: { sales: 1, cents: 2_025_000, missing: ["purchase closing costs"] } });
    expect(text("outcome-profit")).toBe("$117,650");
    expect(text("outcome-price-only")).toBe("Only the purchase price and recorded closing costs are taken off 1 of them.");
    expect(text("outcome-before-costs")).toBe("Not in it: $20,250 from 1 rehab sale, before costs not recorded: purchase closing costs.");
  });

  it("Your results: with every cost recorded, nothing is hedged", async () => {
    await results({ realisedProfit: { status: "shown", cents: 1_765_000, salesCounted: 1 } });
    expect(text("outcome-profit")).toBe("$17,650");
    expect(q("outcome-price-only")).toBeNull();
    expect(q("outcome-before-costs")).toBeNull();
  });

  it("the founder's letter counts the sales it left out", async () => {
    queryClient.setQueryData(["/api/founder/customer-outcomes"], { orgsWithAClosedDeal: 2, dealsClosed: 4, salesCounted: 1, realisedProfitCents: 1_765_000, orgsProfitShown: 1, orgsProfitRefused: 1, salesBeforeCosts: 1, label: "" });
    const { LetterCustomerOutcomes } = await import("../../client/src/components/founder/LetterCustomerOutcomes");
    await show(React.createElement(LetterCustomerOutcomes));
    expect(text("letter-outcomes-line")).toContain("Realised profit $17,650 from 1 sale (1 customer). 1 customer is missing a purchase price or a rehab cost, so not summed. 1 rehab sale is left out until every cost is recorded.");
  });
});
