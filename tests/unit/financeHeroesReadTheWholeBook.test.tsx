// @vitest-environment jsdom
/**
 * DEFECT-0171 — the Finance door's note heroes render the server's whole-book
 * figures (`GET /api/notes/finance-figures`), not arithmetic over the page's
 * capped note list. The hero takes no note rows at all now, so it cannot sum
 * them; these tests pin what a customer sees for each note persona, and that a
 * failed figures read is an error with a retry, never zeros and never an
 * endless skeleton. The server half is financeFiguresReadTheWholeBook.realdb.test.ts.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { financeBookFigures } from "../../shared/notes/personaFinanceMetrics";

const P = vi.hoisted(() => ({ persona: "note_investor" as string }));
vi.mock("@/hooks/use-persona", () => ({
  usePersona: () => P.persona,
  useTerm: (k: string) => k,
  useVocabulary: () => (k: string) => k,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { PersonaFinanceHero } from "../../client/src/components/finance/PersonaFinanceHero";

const SUMMARY = {
  totalNotes: 0, activeNotes: 0, totalPortfolioValue: 0, totalMonthlyPayment: 0, monthlyCashFlow: [],
  monthlyBreakdownByType: [{ month: "2026-12", principal: 100, interest: 50, lateFees: 0, total: 150 }],
  delinquencyRate: 0.06,
};

/**
 * 5,003 notes: the three oldest are the only late, fee-bearing, escrowed ones.
 * Shaped as the route answers (real book only, sample notes counted out).
 */
const FIGURES = {
  sampleNotesExcluded: 0,
  ...financeBookFigures(
  [
    ...Array.from({ length: 3 }, () => ({
      status: "active", nextPaymentDate: "2000-01-01", currentBalance: "50000", monthlyPayment: "500",
      originalPrincipal: "60000", interestRate: "5", termMonths: 360, createdAt: "2020-01-01",
      serviceFee: "25", taxEscrowEnabled: true, taxEscrowBalance: "1200",
    })),
    ...Array.from({ length: 5000 }, () => ({
      status: "active", nextPaymentDate: "2999-01-01", currentBalance: "1000", monthlyPayment: "10",
      originalPrincipal: "2000", interestRate: "10", termMonths: 120, createdAt: new Date().toISOString(),
      serviceFee: "0", taxEscrowEnabled: false, taxEscrowBalance: "0",
    })),
  ],
  new Date(),
  ),
};

let root: Root | null = null;
let host: HTMLDivElement | null = null;
let calls: string[] = [];
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.unstubAllGlobals();
});

async function render(persona: string, figures: unknown | "fail"): Promise<HTMLDivElement> {
  P.persona = persona;
  calls = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    calls.push(url);
    if (url === "/api/notes/finance-figures" && figures !== "fail") {
      return new Response(JSON.stringify(figures), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response(JSON.stringify({ error: "boom" }), { status: 500, headers: { "Content-Type": "application/json" } });
  });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, queryFn: async () => SUMMARY } } });
  qc.setQueryData(["/api/finance/portfolio-summary"], SUMMARY);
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
  const deadline = Date.now() + 5_000;
  const key = ["/api/notes", "finance-figures"];
  while (Date.now() < deadline && !["success", "error"].includes(String(qc.getQueryState(key)?.status))) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 5));
    });
  }
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  return host;
}

const byTestId = (h: HTMLElement, id: string) => h.querySelector(`[data-testid="${id}"]`);

describe("note heroes render the server's whole-book figures", () => {
  it("note_investor: outstanding principal, performing and inflow are the whole book's", async () => {
    const h = await render("note_investor", FIGURES);
    expect(calls).toContain("/api/notes/finance-figures");
    expect(byTestId(h, "text-inv-upb")?.textContent).toBe("$5,150,000");
    expect(byTestId(h, "text-inv-upb-scope")?.textContent).toContain("5003 open notes");
    expect(byTestId(h, "text-inv-upb-scope")?.textContent).toContain("$150,000 of it late");
    expect(byTestId(h, "text-inv-performing")?.textContent).toBe("5000/ 5003");
    expect(byTestId(h, "text-inv-inflow")?.textContent).toBe("$50,000");
  });

  it("note_originator: capital deployed and notes written include the oldest notes", async () => {
    const h = await render("note_originator", FIGURES);
    expect(byTestId(h, "text-orig-capital")?.textContent).toBe("$10,180,000");
    expect(byTestId(h, "text-orig-count")?.textContent).toBe("5003");
  });

  it("note_servicer: fee income and escrow, which live only on the oldest notes, are counted", async () => {
    const h = await render("note_servicer", FIGURES);
    expect(byTestId(h, "text-svc-fee-income")?.textContent).toBe("$75");
    expect(byTestId(h, "text-svc-escrow")?.textContent).toBe("$3,600");
    expect(byTestId(h, "text-svc-book")?.textContent).toBe("$5,150,000");
    // The payment-derived half still comes from the portfolio summary.
    expect(byTestId(h, "text-svc-delinquency")?.textContent).toBe("0.1%");
  });

  for (const persona of ["note_investor", "note_originator", "note_servicer"]) {
    it(`${persona}: a failed figures read is an error with a retry, never zeros`, async () => {
      const h = await render(persona, "fail");
      expect(byTestId(h, "finance-figures-error"), "error state renders").toBeTruthy();
      expect(h.querySelector('[data-testid="finance-figures-error"] [data-testid$="-retry-button"]')).toBeTruthy();
      for (const id of ["text-inv-upb", "text-orig-capital", "text-svc-book"]) expect(byTestId(h, id)).toBeNull();
      expect(h.textContent).not.toMatch(/\$0\b/);
    });
  }

  it("a non-note persona never asks for the note figures", async () => {
    await render("wholesaler", FIGURES);
    expect(calls).not.toContain("/api/notes/finance-figures");
  });
});
