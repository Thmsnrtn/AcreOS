// @vitest-environment jsdom
/**
 * The blind-offer letter prints the exact price, once in words and once in
 * figures, and they agree.
 *
 * The real wizard, walked step by step, over a report from the REAL calculator
 * (only the USDA read is scripted). Until 2026-12-21 the letter used the screen's
 * compact formatter: a $12,480 offer read "12 THOUSAND 480 DOLLARS ($12.5K)" and
 * a $1,250,000 one read "1.3 MILLION DOLLARS ($1.25M)".
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/lib/queryClient", async (original) => ({ ...await original<object>(), apiRequest: h.api }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: React.PropsWithChildren) => <div>{children}</div> }));
vi.mock("../../server/services/usdaNassService", () => ({ getCachedCountySnapshot: async () => null, getCachedLandTrend: async () => null }));
vi.mock("../../server/utils/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() } }));

import BlindOfferWizardPage from "../../client/src/pages/blind-offer-wizard";
import { calculateBlindOffer } from "../../server/services/blindOfferCalculator";

let root: Root;
let container: HTMLDivElement;
let comps: Array<Record<string, unknown>> = [];
/** What the org saved in Settings; undefined: nothing. */
let commits: Array<Record<string, unknown>> = [];
let pulledFrom = {};
let saved: Parameters<typeof calculateBlindOffer>[0]["ownerFinanceDefaults"];
let land: Parameters<typeof calculateBlindOffer>[0]["landDealDefaults"];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ comps, source: "attom", ...pulledFrom }))));
  h.api.mockImplementation(async (_m: string, url: string, body: Parameters<typeof calculateBlindOffer>[0]) => {
    if (url === "/api/data-intel/blind-offer/commit") {
      commits.push(body as never);
      return new Response(JSON.stringify({ decisionSnapshotId: 901 }));
    }
    if (url !== "/api/data-intel/blind-offer") throw new Error(`unexpected ${url}`);
    return new Response(JSON.stringify(await calculateBlindOffer({ ...body, ownerFinanceDefaults: saved, landDealDefaults: land })));
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  saved = undefined;
  land = undefined;
  commits = [];
  pulledFrom = {};
  window.history.pushState({}, "", "/");
});

const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
async function press(label: RegExp) {
  const button = [...container.querySelectorAll("button")].find((b) => label.test(b.textContent ?? ""));
  if (!button) throw new Error(`no button ${label}; page says: ${container.textContent?.slice(0, 400)}`);
  await act(async () => button.click());
  await settle();
}

/** The letter for a parcel whose lowest sale is `total` dollars for 10 acres. */
async function letterFor(total: number): Promise<string> {
  await exitStrategiesFor(total);
  await press(/Generate offer letter/);
  return container.querySelector('pre[aria-label="Offer letter draft"]')!.textContent!;
}

async function exitStrategiesFor(total: number): Promise<string> {
  await offersFor(total);
  await press(/View exit strategies/);
  return container.textContent!;
}

/** Up to step 3, where the three offers are. */
async function offersFor(total: number, query = "") {
  const saleDate = new Date().toISOString().slice(0, 10);
  comps = [0, 1, 2, 3, 4].map((i) => ({ pricePerAcre: total / 10 + i, acres: 10, totalPrice: total + i * 10, source: "county_records", saleDate }));
  window.history.pushState({}, "", "/blind-offer-wizard?state=AZ&county=Mohave&acres=10" + query);
  await act(async () => root.render(
    <QueryClientProvider client={new QueryClient()}><BlindOfferWizardPage /></QueryClientProvider>,
  ));
  await press(/Continue to comp research/);
  await press(/Calculate offer/);
}

describe("the blind-offer letter's price", () => {
  it.each([
    [12_500, "THREE THOUSAND ONE HUNDRED TWENTY-FIVE DOLLARS ($3,125)"],
    [49_920, "TWELVE THOUSAND FOUR HUNDRED EIGHTY DOLLARS ($12,480)"],
    [5_000_000, "ONE MILLION TWO HUNDRED FIFTY THOUSAND DOLLARS ($1,250,000)"],
  ])("a lowest sale of $%d", async (lowestSale, price) => {
    const letter = await letterFor(lowestSale);
    expect(letter).toContain(`I am prepared to offer you ${price} for your property.`);
  });
});

/**
 * The owner-finance card (2026-12-30). It said "9% interest, 84-month note" and
 * "× 84 months" whatever terms the figures were worked out on, a balloon was paid
 * twice, and a 0% rate read NaN. Lowest sale $20,000: the land sells at $22,022
 * (10% over the median sale) and the offer is $5,000.
 */
describe("the owner-finance card says the terms it was worked out on", () => {
  const card = (page: string) => page.slice(page.indexOf("Owner financing"), page.indexOf("How the two compare"));
  const cents = (n: number) => Math.round(n * 100) / 100;
  const report = async () => {
    const r = await calculateBlindOffer({
      state: "AZ", county: "Mohave", targetAcres: 10, ownerFinanceDefaults: saved,
      comps: [0, 1, 2, 3, 4].map((i) => ({ pricePerAcre: 2000 + i, acres: 10, totalPrice: 20_000 + i * 10, source: "county_records", saleDate: "2026-12-01" })) as never,
    });
    if (r.status !== "ok") throw new Error(r.status);
    return r;
  };

  it("nothing saved: 9% over 84 months, with the cost of the land down", async () => {
    const page = card(await exitStrategiesFor(20_000));
    expect(page).toContain("9% interest, 84-month note.");
    expect(page).toContain("/mo × 84 months");
    expect(page).toContain("$5.0K (capital recovered)");
    expect(page).not.toMatch(/balloon/i);
  });

  it("saved terms are the ones it names, in the card, the advice and the summary", async () => {
    saved = { apr: 9.9, termMonths: 120, downPaymentPct: 20, balloon: false };
    const page = await exitStrategiesFor(20_000);
    expect(card(page)).toContain("9.9% interest, 120-month note.");
    expect(card(page)).toContain("$232/mo × 120 months");
    // $4,404 down doesn't bring back the $5,000 paid for the land.
    expect(card(page)).not.toContain("capital recovered");
    expect(page).not.toMatch(/84[- ]month|over 7 years/);
    await press(/Generate offer letter/);
    expect(container.textContent).toContain("for 120 months");
    expect(container.textContent).not.toContain("84 months");
    const r = await report();
    expect(r.exitComparison).toContain("over 10 years");
    expect(r.exitComparison).toContain("$232/month for 120 months.");
  });

  it("a balloon pays the loan back once", async () => {
    saved = { apr: 9.9, termMonths: 120, downPaymentPct: 20, balloon: true };
    const { ownerFinanceScenario: of_, exitComparison } = await report();
    const loan = cents(of_.salePrice * 0.8);
    expect(Math.abs(of_.loanAmount - loan)).toBeLessThanOrEqual(1);
    expect(of_.monthlyPayment).toBe(145); // interest only: $17,618 at 9.9% a year
    const interest = loan * 0.099 * 10;
    expect(Math.abs(of_.totalCollected - (of_.salePrice + interest))).toBeLessThanOrEqual(2);
    expect(exitComparison).toContain("a balloon of $17,618 at the end");
    const page = card(await exitStrategiesFor(20_000));
    expect(page).toContain("120-month note, interest-only payments, balloon at the end.");
    expect(page).toContain("$145/mo × 120 months");
    expect(page).toContain("Balloon at the end$17.6K");
  });

  it("0% interest is the loan in equal parts, with or without a balloon", async () => {
    saved = { apr: 0, termMonths: 120, downPaymentPct: 20, balloon: false };
    const level = (await report()).ownerFinanceScenario;
    expect(level.monthlyPayment).toBe(147);
    expect(Math.abs(level.totalCollected - level.salePrice)).toBeLessThanOrEqual(1);
    const page = await exitStrategiesFor(20_000);
    expect(card(page)).toContain("0% interest, 120-month note.");
    expect(page).not.toContain("NaN");
    saved = { ...saved, balloon: true };
    const balloon = (await report()).ownerFinanceScenario;
    expect(balloon.monthlyPayment).toBe(0);
    expect(Math.abs(balloon.totalCollected - balloon.salePrice)).toBeLessThanOrEqual(1);
  });

  it("a saved 0% down is 0% down", async () => {
    saved = { apr: 9.9, termMonths: 120, downPaymentPct: 0, balloon: false };
    const { ownerFinanceScenario: of_ } = await report();
    expect(of_.downPayment).toBe(0);
    expect(of_.loanAmount).toBe(of_.salePrice);
  });
});

/**
 * Three offers are shown and any of them can be taken (2026-12-30). They looked
 * like a choice and weren't: the letter and the record always used the
 * recommended one, and the record said the other two were "Not taken".
 */
describe("the customer picks the offer", () => {
  const radios = () => [...container.querySelectorAll<HTMLElement>('[role="radio"]')];
  const checked = () => radios().filter((r) => r.getAttribute("aria-checked") === "true").map((r) => r.getAttribute("aria-label"));
  const pick = async (name: RegExp) => {
    await act(async () => radios().find((r) => name.test(r.getAttribute("aria-label")!))!.click());
    await settle();
  };
  const letter = () => container.querySelector('pre[aria-label="Offer letter draft"]')!.textContent!;
  const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`);

  it("from a named radio group with the recommended one already chosen", async () => {
    await offersFor(20_000);
    const group = container.querySelector('[role="radiogroup"]')!;
    expect(document.getElementById(group.getAttribute("aria-labelledby")!)!.textContent).toBe("Choose your offer");
    expect(radios().map((r) => r.getAttribute("aria-label"))).toEqual([
      "Low (20%), offer $4,000", "Standard (25%), offer $5,000, recommended", "Hot market (33%), offer $6,600",
    ]);
    expect(checked()).toEqual(["Standard (25%), offer $5,000, recommended"]);
    // One Tab stop, which lands on the chosen offer.
    expect((group as HTMLElement).tabIndex).toBe(0);
    await act(async () => (group as HTMLElement).focus());
    expect(document.activeElement).toBe(radios()[1]);
    expect(radios().every((r) => /focus-visible:ring/.test(r.className))).toBe(true);
  });

  it("with the arrow keys too", async () => {
    await offersFor(20_000);
    const current = radios()[1];
    await act(async () => current.focus());
    await act(async () => { current.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true })); });
    await settle();
    expect(checked()).toEqual(["Low (20%), offer $4,000"]);
    expect(document.activeElement).toBe(radios()[0]);
  });

  it("and the exits, the letter and the record follow it", async () => {
    await offersFor(20_000, "&propertyId=7");
    await pick(/^Low/);
    await press(/View exit strategies/);
    expect(byId("blind-offer-exit-basis")!.textContent).toBe("Worked out on your Low (20%) offer of $4,000.");
    // $20,020 less 8%, less $4,080 to buy, less $200.20 to hold.
    expect(container.textContent).toContain("Net profit$14.1K");
    await press(/Generate offer letter/);
    expect(letter()).toContain("FOUR THOUSAND DOLLARS ($4,000)");
    expect(container.textContent).toContain("Your offer$4.0KLow (20%)");
    expect(byId("blind-offer-commit-amount")!.textContent).toContain("This records an offer of $4,000, Low (20%), the amount in the letter above.");
    await press(/No set date/);
    await press(/Record this decision/);
    expect(commits).toHaveLength(1);
    expect(commits[0]).toMatchObject({
      propertyId: 7, offerAmount: 4000, tier: "aggressive",
      alternatives: [{ choice: "Standard (25%): $5,000", reason: "Not taken." }, { choice: "Hot market (33%): $6,600", reason: "Not taken." }],
    });
    expect(byId("blind-offer-commit-done")!.textContent).toContain("Recorded: an offer of $4,000, Low (20%). Decision #901.");
    expect(byId("blind-offer-commit-done")!.textContent).toMatch(/letter you mail\s+gives another amount, this record doesn't show it/);
  });

  it("and keeps the choice through a new calculation", async () => {
    await offersFor(20_000);
    await pick(/^Hot market/);
    await press(/Back/);
    await press(/Calculate offer/);
    expect(checked()).toEqual(["Hot market (33%), offer $6,600"]);
  });

  it("but not through to another parcel", async () => {
    await offersFor(20_000);
    await pick(/^Hot market/);
    await press(/Back/);
    await press(/Back/);
    const acres = container.querySelector<HTMLInputElement>("#target-acres, #acres, [name=acres], input[type=number]")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(acres, "20");
      acres.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press(/Continue to comp research/);
    await press(/Calculate offer/);
    expect(checked()).toEqual(["Standard (25%), offer $10,000, recommended"]);
  });
});

describe("what the exit and comps steps say", () => {
  it("there is no break-even price when the costs take all of it", async () => {
    land = { dispositionCostPct: 99.5 };
    expect(await exitStrategiesFor(20_000)).toMatch(/[Bb]reak-?\s?even[^$]{0,60}Not applicable/);
  });

  it("the flip card names the hold it used, and nothing is recommended", async () => {
    const page = await exitStrategiesFor(20_000);
    expect(page).toContain("Buy, list and sell, worked out on a 60-day hold.");
    expect(page).not.toMatch(/30-45|recommend/i);
    expect(page).toContain("ROI on total cost248%");
    expect(page).toContain("ROI on total cost395%");
    expect(page).toContain("How the two compare");
  });

  it("the owner-finance card links to where its terms are saved, without losing the wizard", async () => {
    await exitStrategiesFor(20_000);
    const link = container.querySelector<HTMLAnchorElement>('[data-testid="blind-offer-change-terms"]')!;
    expect(link.textContent!.trim()).toBe("Change these terms");
    expect(link.getAttribute("href")).toBe("/settings/underwriting");
    expect(link.target).toBe("_blank");
  });

  it("how many of the sales found are listed, only when some aren't", async () => {
    pulledFrom = { salesFound: 60 };
    await offersFor(20_000);
    await press(/Back/);
    await press(/Auto-load/);
    expect(container.querySelector('[data-testid="blind-offer-comps-shown"]')!.textContent)
      .toBe("Showing 5 of 60 sales: the closest in size to your 10 acres, plus the lowest price per acre.");
    pulledFrom = { salesFound: 5 };
    await press(/Refresh/);
    expect(container.querySelector('[data-testid="blind-offer-comps-shown"]')).toBeNull();
  });
});
