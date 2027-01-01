// @vitest-environment jsdom
/**
 * The Finance door's wholesaler and projects heroes never show a number that
 * does not exist (founder ratification 2026-12-08, #1043 7504326887 §2: "the
 * average fee renders '—' when there's no closed deal").
 *
 *  - "Avg fee / deal" over zero closed deals is not $0 — the server sends
 *    null and the hero renders "—" with a reason.
 *  - "Gross margin" over nothing sold is not 0.0% — same rule.
 *  - A section the server could not read (assignmentFees / projects null) is
 *    an error with a retry, never a row of zeros; a whole summary that failed
 *    is an error, never an endless skeleton.
 *
 * Rendered for real (jsdom + react-query), so the assertions read what a
 * customer would see, not what the source mentions. The server half is in
 * financeSummaryIsTheRealBook.test.ts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const P = vi.hoisted(() => ({ persona: "wholesaler" as string, rent: null as unknown }));
vi.mock("@/hooks/use-persona", () => ({
  usePersona: () => P.persona,
  useTerm: (k: string) => (k === "entity.property.plural" ? "Properties" : k),
  useVocabulary: () => (k: string) =>
    ({ "entity.deal": "Deal", "entity.deal.plural": "Deals", "pipeline.stage.closed": "Closed" })[k] ?? k,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { PersonaFinanceHero } from "../../client/src/components/finance/PersonaFinanceHero";

let root: Root | null = null;
let host: HTMLDivElement | null = null;
afterEach(() => {
  P.rent = null;
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const KEY = ["/api/finance/portfolio-summary"];
const BASE = { totalNotes: 0, activeNotes: 0, totalPortfolioValue: 0, totalMonthlyPayment: 0, monthlyCashFlow: [] };

async function render(persona: string, summary: unknown | "fail", key: string[] = KEY): Promise<HTMLDivElement> {
  P.persona = persona;
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async ({ queryKey }) => {
          if (queryKey[0] === "/api/landlord/dashboard") {
            if (P.rent === "fail") throw new Error("500: boom");
            return P.rent;
          }
          if (summary === "fail") throw new Error("500: boom");
          return summary;
        },
      },
    },
  });
  // A served summary is seeded as the cached answer (what the hero renders once
  // the request resolves); "fail" runs the failing queryFn for real.
  if (summary !== "fail") qc.setQueryData(key, summary);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <PersonaFinanceHero />
      </QueryClientProvider>,
    );
  });
  // Let a failing query settle into its error state.
  // Bounded by time, not tries, so a loaded machine cannot turn it into a flake.
  const deadline = Date.now() + 5_000;
  while (summary === "fail" && Date.now() < deadline && qc.getQueryState(KEY)?.status !== "error") {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
  }
  // react-query notifies observers on a macrotask; flush it inside act.
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  return host;
}

const byTestId = (h: HTMLElement, id: string) => h.querySelector(`[data-testid="${id}"]`);

describe("wholesaler hero — the average fee", () => {
  it("no closed deal: the average is '—' with its reason, never $0", async () => {
    const h = await render("wholesaler", {
      ...BASE,
      assignmentFees: { mtdClosedFees: 0, pendingCount: 1, pendingFees: 4000, avgFeePerClose: null, closedCount: 0 },
    });
    const avg = byTestId(h, "text-assignment-avg");
    expect(avg, "avg tile renders").toBeTruthy();
    expect(avg!.textContent).toContain("—");
    expect(avg!.textContent).not.toMatch(/\$0/);
    expect(byTestId(h, "text-assignment-avg-empty")?.textContent).toBe("No closed deal yet");
    // The pending figure is real and still shows.
    expect(byTestId(h, "text-assignment-pending")?.textContent).toContain("$4,000");
  });

  it("a closed deal: the average is the real figure", async () => {
    const h = await render("wholesaler", {
      ...BASE,
      assignmentFees: { mtdClosedFees: 5000, pendingCount: 0, pendingFees: 0, avgFeePerClose: 5000, closedCount: 1 },
    });
    expect(byTestId(h, "text-assignment-avg")?.textContent).toBe("$5,000");
    expect(byTestId(h, "text-assignment-avg-empty")).toBeNull();
  });

  it("fees the server could not read: an error with retry, not zeros", async () => {
    const h = await render("wholesaler", { ...BASE, assignmentFees: null });
    expect(byTestId(h, "assignment-fees-error"), "error state renders").toBeTruthy();
    expect(byTestId(h, "text-assignment-mtd")).toBeNull();
    expect(byTestId(h, "text-assignment-avg")).toBeNull();
  });
});

describe("projects hero — the margin", () => {
  it("nothing sold: the margin is '—' with its reason, never 0.0%", async () => {
    const h = await render("fix_flipper", {
      ...BASE,
      projects: { netMtd: 0, grossMarginPct: null, top: [] },
    });
    const m = byTestId(h, "text-projects-margin");
    expect(m, "margin tile renders").toBeTruthy();
    expect(m!.textContent).toContain("—");
    expect(m!.textContent).not.toContain("%");
    expect(byTestId(h, "text-projects-margin-empty")?.textContent).toBe("Nothing sold yet");
  });

  it("something sold: the real margin", async () => {
    const h = await render("fix_flipper", {
      ...BASE,
      projects: { netMtd: 1000, grossMarginPct: 33.3, top: [] },
    });
    expect(byTestId(h, "text-projects-margin")?.textContent).toBe("33.3%");
  });

  it("sales with no purchase price are named, and nothing is called unsold or $0", async () => {
    const h = await render("fix_flipper", { ...BASE, projects: { netMtd: null, grossMarginPct: null, salesWithoutPurchasePrice: 1, top: [] } });
    expect(byTestId(h, "text-projects-uncosted")?.textContent).toContain("1 sale has no purchase price recorded, so it is left out");
    expect(byTestId(h, "text-projects-net-mtd")?.textContent).toBe("—Not known");
    expect(h.textContent).not.toContain("Nothing sold yet");
  });

  it("two such sales beside a costed one: both figures and the count show", async () => {
    const h = await render("fix_flipper", { ...BASE, projects: { netMtd: 1000, grossMarginPct: 33.3, salesWithoutPurchasePrice: 2, top: [] } });
    expect(byTestId(h, "text-projects-uncosted")?.textContent).toContain("2 sales have no purchase price recorded");
    expect(byTestId(h, "text-projects-net-mtd")?.textContent).toBe("$1,000");
  });

  it("project P&L the server could not read: an error with retry, not zeros", async () => {
    const h = await render("landlord", { ...BASE, projects: null });
    expect(byTestId(h, "projects-pnl-error")).toBeTruthy();
    expect(byTestId(h, "text-projects-net-mtd")).toBeNull();
  });
});

describe("landlord hero — this month's rent", () => {
  const RENT = { activeLeases: 3, sampleLeases: 0, collectedCents: 240_000, billedCents: 360_000, lateCents: 125_050, lateLeases: 1 };
  const SOLD_NOTHING = { ...BASE, projects: { netMtd: null, grossMarginPct: null, top: [] } };
  const hero = async (rent: unknown, summary: unknown = SOLD_NOTHING) => {
    P.rent = rent;
    const h = await render("landlord", summary);
    for (let i = 0; i < 200 && h.querySelector("[aria-busy]"); i++) await act(async () => { await new Promise((r) => setTimeout(r, 10)); });
    return h;
  };

  it("rent in, rent charged and what is late, with the rent roll one tap away", async () => {
    const h = await hero({ hasData: true, rent: RENT });
    expect(byTestId(h, "text-rent-collected")?.textContent).toBe("$2,400");
    expect(byTestId(h, "text-rent-billed")?.textContent).toBe("$3,600");
    expect(byTestId(h, "text-rent-late")?.textContent).toBe("$1,250.50");
    expect(h.textContent).toContain("On 1 lease, from any month");
    expect(byTestId(h, "link-finance-rent-roll")?.getAttribute("href")).toBe("/rent-roll");
    expect(byTestId(h, "text-projects-margin"), "no project card for a landlord who sells nothing").toBeNull();
  });

  it("a landlord who has sold still gets the project figures, under the rent", async () => {
    const h = await hero({ hasData: true, rent: RENT }, { ...BASE, projects: { netMtd: 1000, grossMarginPct: 33.3, top: [] } });
    expect(byTestId(h, "text-projects-margin")?.textContent).toBe("33.3%");
    expect(h.textContent!.indexOf("Collected this month")).toBeLessThan(h.textContent!.indexOf("33.3%"));
  });

  it("no lease, and only the sample one: said so, never three zeros", async () => {
    expect(byTestId(await hero({ hasData: false }), "text-rent-empty")).toBeTruthy();
    act(() => root?.unmount());
    const h = await hero({ hasData: true, rent: { activeLeases: 0, sampleLeases: 1, collectedCents: 0, billedCents: 0, lateCents: 0, lateLeases: 0 } });
    expect(byTestId(h, "text-rent-empty")).toBeTruthy();
    expect(byTestId(h, "text-rent-sample-excluded")?.textContent).toContain("1 sample lease");
  });

  it("rent still owed on ended leases is shown though no lease is active", async () => {
    const h = await hero({ hasData: true, rent: { ...RENT, activeLeases: 0 } });
    expect(byTestId(h, "text-rent-late")).toBeTruthy();
  });

  it("rent that could not be read: an error with retry, not zeros", async () => {
    const h = await hero("fail");
    expect(byTestId(h, "finance-rent-error")).toBeTruthy();
    expect(byTestId(h, "text-rent-collected")).toBeNull();
  });
});

describe("subdivider hero — lot sales", () => {
  const LOTS = {
    plansCount: 1, lotsAllocated: 10, basisAllocatedCents: 10_000_000, lotsSold: 3, lotsSoldWithoutPrice: 0, lotsSoldWithoutCost: 0,
    realizedSaleProceedsCents: 9_000_000, lotsWithGain: 3, realizedGainCents: 6_000_000, sampleExcluded: { properties: 0 },
  };
  const hero = (over: object) => render("subdivider", { ...LOTS, ...over }, ["/api/lots/economics-summary"]);

  it("three sold at $30,000: the count, the proceeds and the gain", async () => {
    const h = await hero({});
    expect(h.textContent).toContain("3 sold");
    expect(byTestId(h, "text-lots-proceeds")?.textContent).toBe("$90,000");
    expect(byTestId(h, "text-lots-gain")?.textContent).toBe("$60,000 realized over allocated basis across 3 sold lots.");
  });

  it("a lot sold with no price, and nothing else: not recorded, never $0", async () => {
    const h = await hero({ lotsSold: 1, lotsSoldWithoutPrice: 1, realizedSaleProceedsCents: 0, lotsWithGain: 0, realizedGainCents: null });
    expect(byTestId(h, "text-lots-proceeds")?.textContent).toBe("Not recorded");
    expect(byTestId(h, "text-lots-gain")?.textContent).toBe("Gain not known yet. Sold price not recorded on 1 lot.");
    expect(h.textContent).not.toContain("$0");
  });

  it("lots sold with no plan and no split cost still show, with no gain claimed", async () => {
    const h = await hero({ plansCount: 0, lotsAllocated: 0, basisAllocatedCents: 0, lotsSoldWithoutCost: 3, lotsWithGain: 0, realizedGainCents: null });
    expect(byTestId(h, "lots-hero-empty")).toBeNull();
    expect(byTestId(h, "text-lots-proceeds")?.textContent).toBe("$90,000");
    expect(byTestId(h, "text-lots-gain")?.textContent).toBe("Gain not known yet. No basis allocated to 3 lots sold.");
  });

  it("nothing sold: it names what the property form offers, and the sample lots left out", async () => {
    const h = await hero({ lotsSold: 0, realizedSaleProceedsCents: 0, lotsWithGain: 0, realizedGainCents: null, sampleExcluded: { properties: 2 } });
    expect(byTestId(h, "text-lots-proceeds")?.textContent).toBe("No sales yet");
    expect(h.textContent).toContain("Open a lot, edit it, set its status to Sold and enter the sold price.");
    expect(h.textContent).not.toContain("COGS");
    expect(byTestId(h, "text-sample-excluded")?.textContent).toContain("2 sample properties");
  });
});

describe("the whole summary failing", () => {
  it("is an error with retry, not an endless skeleton", async () => {
    const h = await render("wholesaler", "fail");
    expect(byTestId(h, "finance-summary-error"), "error state renders").toBeTruthy();
    expect(h.querySelector('[aria-busy="true"]')).toBeNull();
  });
});
