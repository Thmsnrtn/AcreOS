// @vitest-environment jsdom
/**
 * DEFECT-0171 — the Today note widgets render the server's whole-book figures.
 *
 * The note-investor, note-originator and note-servicer widgets fetched
 * `GET /api/notes` (the capped, newest-first table read) and summed it in the
 * browser. They now render `GET /api/notes/book-summary`, which the server
 * computes over every live note (noteWidgetsReadTheWholeBook.realdb.test.ts).
 *
 * This renders the REAL widget dispatcher for each note persona against a
 * scripted fetch. The figures it returns could never be derived from any list:
 * if a widget still sums rows, there are no rows to sum and it renders nothing
 * of them. Pinned, per persona:
 *   - the only notes read is /api/notes/book-summary, never the capped list;
 *   - each tile shows the server's figure;
 *   - zero active notes is the empty state, and a failed read is the error
 *     state, never the empty one (the servicer widget used to have no error
 *     branch, so an outage told a servicer to import their book from zero).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const P = vi.hoisted(() => ({ persona: "note_investor" as string }));
vi.mock("@/hooks/use-persona", () => ({ usePersona: () => P.persona }));

import { TypeSpecificWidgets } from "../../client/src/components/dashboard/type-specific-widgets";
import type { DashboardNoteFigures } from "../../shared/notes/dashboardNoteFigures";

const FIGURES: DashboardNoteFigures = {
  activeCount: 7,
  outstanding: 123456,
  monthlyIncome: 7890,
  weightedRate: 8.25,
  financed: 222000,
  averageTermMonths: 84,
  averageRate: 9.5,
  delinquentCount: 2,
  monthlyServiceFees: 150,
  escrowCount: 3,
};

let requested: string[] = [];
let respond: (url: string) => Response;
let root: Root | null = null;
let host: HTMLDivElement;

beforeEach(() => {
  requested = [];
  respond = () => new Response(JSON.stringify(FIGURES), { status: 200, headers: { "Content-Type": "application/json" } });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    requested.push(url);
    return respond(url);
  }));
  host = document.createElement("div");
  document.body.appendChild(host);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  host.remove();
  vi.unstubAllGlobals();
});

async function render(persona: string): Promise<string> {
  P.persona = persona;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root = createRoot(host);
    root.render(
      <QueryClientProvider client={client}>
        <TypeSpecificWidgets businessType="land" organizationId={1} />
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 20; i++) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
  return host.textContent ?? "";
}

const testIds = () => Array.from(host.querySelectorAll("[data-testid]")).map((e) => e.getAttribute("data-testid"));

describe("the Today note widgets render the server's whole-book figures", () => {
  it.each(["note_investor", "note_originator", "note_servicer"])("%s reads only /api/notes/book-summary, never the capped list", async (persona) => {
    await render(persona);
    expect(requested).toEqual(["/api/notes/book-summary"]);
  });

  it("note_investor shows the server's outstanding, monthly income, count and weighted yield", async () => {
    const text = await render("note_investor");
    expect(text).toContain("$123,456");
    expect(text).toContain("$7,890");
    expect(text).toContain("7 active notes");
    expect(text).toContain("8.25%");
  });

  it("note_originator shows the server's count, amount financed, average rate and term", async () => {
    const text = await render("note_originator");
    expect(text).toContain("$222,000 financed");
    expect(text).toContain("9.50%");
    expect(text).toContain("84 mo");
  });

  it("note_servicer shows the server's book, delinquent count, fees and escrow", async () => {
    const text = await render("note_servicer");
    expect(text).toContain("past due — needs outreach");
    expect(text).toContain("$150");
    expect(text).toContain("3/7");
  });

  it.each([
    ["note_investor", "note-invest-import"],
    ["note_originator", "note-orig-start"],
    ["note_servicer", "note-serv-import"],
  ])("%s with no active notes shows its empty state", async (persona, emptyId) => {
    respond = () => new Response(JSON.stringify({ ...FIGURES, activeCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
    await render(persona);
    expect(testIds()).toContain(emptyId);
  });

  it.each([
    ["note_investor", "note-invest-error", "note-invest-import"],
    ["note_originator", "note-orig-error", "note-orig-start"],
    ["note_servicer", "note-serv-error", "note-serv-import"],
  ])("%s on a failed read shows the error state, not the empty state", async (persona, errorId, emptyId) => {
    respond = () => new Response(JSON.stringify({ error: "x" }), { status: 500, headers: { "Content-Type": "application/json" } });
    await render(persona);
    const ids = testIds();
    expect(ids).toContain(errorId);
    expect(ids).not.toContain(emptyId);
  });
});

describe("dashboardNoteFigures — the widgets' own arithmetic, unchanged", () => {
  const asOf = new Date("2026-12-20T12:00:00Z");
  const base = { status: "active", currentBalance: "1000", monthlyPayment: "10", originalPrincipal: "2000", interestRate: "0", termMonths: 0 };

  it("a note is delinquent on a non-current ladder status, or a full day past its next payment — not less", async () => {
    const { dashboardNoteFigures } = await import("../../shared/notes/dashboardNoteFigures");
    const f = dashboardNoteFigures([
      { ...base, delinquencyStatus: "early_delinquent" },
      { ...base, delinquencyStatus: "current", nextPaymentDate: new Date(asOf.getTime() - 25 * 3600_000) },
      { ...base, delinquencyStatus: "current", nextPaymentDate: new Date(asOf.getTime() - 23 * 3600_000) },
      { ...base, delinquencyStatus: null, nextPaymentDate: null },
    ], asOf);
    expect(f.delinquentCount).toBe(2);
  });

  it("averages and the weighted rate are null, not zero, when no note carries the field; non-active notes count nowhere", async () => {
    const { dashboardNoteFigures } = await import("../../shared/notes/dashboardNoteFigures");
    const f = dashboardNoteFigures([base, { ...base, status: "paid_off", interestRate: "9", termMonths: 60, currentBalance: "5000" }], asOf);
    expect(f.activeCount).toBe(1);
    expect(f.outstanding).toBe(1000);
    expect(f.weightedRate).toBeNull();
    expect(f.averageRate).toBeNull();
    expect(f.averageTermMonths).toBeNull();
  });

  it("financed falls back to the balance only when no principal is stored", async () => {
    const { dashboardNoteFigures } = await import("../../shared/notes/dashboardNoteFigures");
    const f = dashboardNoteFigures([base, { ...base, originalPrincipal: null, currentBalance: "700" }], asOf);
    expect(f.financed).toBe(2700);
  });
});
