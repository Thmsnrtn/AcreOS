// @vitest-environment jsdom
/**
 * The Tax optimizer page says which sales its figures leave out and what to
 * enter, shows an unknown gain as not known, and states the 1031 rule as it is.
 * The page is rendered; the figures' own rules are in the .realdb test beside it.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));

import TaxOptimizerPage from "../../client/src/pages/tax-optimizer";

const KNOWN = { dealId: 1, propertyAddress: "1 Mesa Rd", saleProceeds: 100000, realizedGain: 60000, isLongTerm: true, estimatedTax: 9000, notKnown: [], notes: [] };
const NO_COST = {
  dealId: 2, propertyAddress: "2 Dry Wash", saleProceeds: 500000, realizedGain: null, isLongTerm: true, estimatedTax: null,
  notKnown: ["What this property cost isn't recorded. Enter the purchase price on the property."], notes: [],
};
const POSITION = {
  taxYear: 2024, totalRealizedGains: 60000, longTermGains: 60000, shortTermGains: 0, potentialLosses: 0,
  estimatedFederalTax: 9000, estimatedNIIT: 0, totalEstimatedTax: 9000, salesCounted: 1, salesLeftOut: 1, salesWithoutDate: [],
  transactions: [KNOWN, NO_COST], recommendations: [], installmentSaleOpportunities: [], exchange1031Candidates: [],
  taxTable: { year: 2024, basis: "Flat rates." },
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  vi.unstubAllGlobals();
});

async function render(over: object = {}) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ ...POSITION, ...over }), { status: 200 })));
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  const client = new QueryClient();
  await act(async () => root!.render(<QueryClientProvider client={client}><TaxOptimizerPage /></QueryClientProvider>));
  await vi.waitFor(async () => {
    await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    expect(host!.querySelector("dl")).not.toBeNull();
    expect(host!.querySelector("[aria-busy]")).toBeNull();
  }, { timeout: 10_000 });
  return host;
}
const cards = () => host!.querySelector("dl")!.textContent!;
const counted = () => host!.querySelector('[data-testid="text-sales-counted"]')!;
async function openTab(name: RegExp) {
  const tab = [...host!.querySelectorAll('[role="tab"]')].find((t) => name.test(t.textContent!)) as HTMLElement;
  await act(async () => { tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
  return host!.querySelector('[role="tabpanel"][data-state="active"]')!;
}

describe("the tax page", () => {
  it("says how many sales its figures leave out", async () => {
    await render();
    expect(cards()).toContain("$60,000");
    expect(cards()).toContain("Total estimated tax");
    expect(cards()).not.toMatch(/owed/);
    expect(counted().textContent).toContain("1 of 2 closed sales in");
    expect(counted().textContent).toContain("is left out of these figures");
  });

  it("lists the sale with its gain not known and what to enter, never a $0 or the whole price", async () => {
    await render();
    const row = [...(await openTab(/^Transactions/)).querySelectorAll("tbody tr")].find((r) => r.textContent!.includes("Dry Wash"))!;
    const cells = [...row.children].map((c) => c.textContent);
    expect(cells).toEqual(["2 Dry Wash", "$500,000", "Not known", "LT", "Not estimated", NO_COST.notKnown[0]]);
    expect(row.querySelector("a")!.getAttribute("href")).toBe("/deals/2");
  });

  it("a sale with no purchase date shows its term as not known", async () => {
    await render({ transactions: [{ ...KNOWN, isLongTerm: null, estimatedTax: null, notKnown: ["Enter the purchase date on the property."] }] });
    const cells = [...(await openTab(/^Transactions/)).querySelectorAll("tbody td")].map((c) => c.textContent);
    expect(cells).toEqual(["$100,000", "+$60,000", "Not known", "Not estimated", "Enter the purchase date on the property."]);
  });

  it("with every sale left out, no total is a number and the report can't be asked for", async () => {
    await render({ transactions: [NO_COST], salesCounted: 0, salesLeftOut: 1, totalRealizedGains: 0, longTermGains: 0, estimatedFederalTax: 0, totalEstimatedTax: 0 });
    expect(cards()).not.toMatch(/\$/);
    expect(cards().match(/Not known/g)).toHaveLength(4);
    expect([...host!.querySelectorAll("button")].find((b) => /AI report/.test(b.textContent!))!.disabled).toBe(true);
  });

  it("names losses it doesn't subtract, and links the sales with no closing date", async () => {
    await render({ salesLeftOut: 0, potentialLosses: 15000, salesWithoutDate: [8, 9] });
    expect(counted().textContent).toContain("Losses of $15,000 are not subtracted");
    expect(counted().textContent).toContain("2 closed sales have no closing date");
    expect([...counted().querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/deals/8", "/deals/9"]);
  });

  it("says a closed sale can't start a 1031 exchange, with or without one listed", async () => {
    await render();
    const empty = (await openTab(/^1031/)).textContent!;
    expect(empty).toMatch(/must be set up through a qualified intermediary before the sale closes/);
    expect(empty).toMatch(/already closed without one can't use it/);
    expect(empty).toMatch(/held for resale doesn't qualify/);
    expect(empty).not.toMatch(/candidate/);
  });

  it("full deferral takes the net sale price reinvested, not the tax; the dates don't slip a day", async () => {
    await render({ exchange1031Candidates: [{ dealId: 1, propertyAddress: "1 Mesa Rd", gain: 60000, estimatedTax: 9000, deadline45Day: "2024-07-30", deadline180Day: "2024-12-12", requiredReplacementValue: 96000 }] });
    const text = (await openTab(/^1031/)).textContent!;
    expect(text).toMatch(/must cost at least \$96,000/);
    expect(text).not.toMatch(/at least \$9,000/);
    expect(text).toMatch(/any loan paid off must be replaced/);
    expect(text).toContain("Jul 30, 2024");
    expect(text).toContain("Dec 12, 2024");
  });
});
