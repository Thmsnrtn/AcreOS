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

const P = vi.hoisted(() => ({ persona: "wholesaler" as string }));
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
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const KEY = ["/api/finance/portfolio-summary"];
const BASE = { totalNotes: 0, activeNotes: 0, totalPortfolioValue: 0, totalMonthlyPayment: 0, monthlyCashFlow: [] };

async function render(persona: string, summary: unknown | "fail"): Promise<HTMLDivElement> {
  P.persona = persona;
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async () => {
          if (summary === "fail") throw new Error("500: boom");
          return summary;
        },
      },
    },
  });
  // A served summary is seeded as the cached answer (what the hero renders once
  // the request resolves); "fail" runs the failing queryFn for real.
  if (summary !== "fail") qc.setQueryData(KEY, summary);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <QueryClientProvider client={qc}>
        <PersonaFinanceHero notes={[]} />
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
    const h = await render("landlord", {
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

  it("project P&L the server could not read: an error with retry, not zeros", async () => {
    const h = await render("landlord", { ...BASE, projects: null });
    expect(byTestId(h, "projects-pnl-error")).toBeTruthy();
    expect(byTestId(h, "text-projects-net-mtd")).toBeNull();
  });
});

describe("the whole summary failing", () => {
  it("is an error with retry, not an endless skeleton", async () => {
    const h = await render("wholesaler", "fail");
    expect(byTestId(h, "finance-summary-error"), "error state renders").toBeTruthy();
    expect(h.querySelector('[aria-busy="true"]')).toBeNull();
  });
});
