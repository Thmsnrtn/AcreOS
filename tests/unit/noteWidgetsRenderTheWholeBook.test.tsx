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
 *   - zero open notes is the empty state, and a failed read is the error
 *     state, never the empty one (the servicer widget used to have no error
 *     branch, so an outage told a servicer to import their book from zero);
 *   - the figures are the REAL book (founder ruling 2026-12-20, item 6): when
 *     the server reports sample notes left out, every widget says so — on the
 *     figures and on the empty state a sample-only workspace now lands on —
 *     and says nothing when none were.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const P = vi.hoisted(() => ({ persona: "note_investor" as string }));
vi.mock("@/hooks/use-persona", () => ({ usePersona: () => P.persona }));

import { TypeSpecificWidgets } from "../../client/src/components/dashboard/type-specific-widgets";
import type { DashboardNoteFiguresResponse } from "../../shared/notes/dashboardNoteFigures";

const FIGURES: DashboardNoteFiguresResponse = {
  activeCount: 7,
  outstanding: 123456,
  monthlyIncome: 7890,
  weightedRate: 8.25,
  financed: 222000,
  averageTermMonths: 84,
  averageRate: 9.5,
  delinquentCount: 2,
  unknownCount: 0,
  monthlyServiceFees: 150,
  escrowCount: 3,
  sampleNotesExcluded: 0,
  mostLate: null,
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
    expect(text).toContain("7 open notes");
    expect(text).not.toContain("active note");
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
    expect(text).toContain("open notes serviced");
    expect(text).not.toContain("active notes serviced");
    expect(text).toContain("past due — needs outreach");
    expect(text).toContain("$150");
    expect(text).toContain("3/7");
  });

  // (2026-12-20, ruling 5) A note with no due date is "unknown", not current:
  // with none late, the Delinquent tile names those notes the way Finance does
  // ("N no due date", describeNoteBookScope) instead of saying "all current".
  it("note_servicer with none late but notes lacking a due date says 'no due date', not 'all current'", async () => {
    respond = () => new Response(JSON.stringify({ ...FIGURES, delinquentCount: 0, unknownCount: 2 }), { status: 200, headers: { "Content-Type": "application/json" } });
    const text = await render("note_servicer");
    expect(text).toContain("2 no due date");
    expect(text).not.toContain("all current");
    expect(text).not.toContain("past due — needs outreach");
  });

  it("note_servicer with none late and every open note dated still says 'all current'", async () => {
    respond = () => new Response(JSON.stringify({ ...FIGURES, delinquentCount: 0, unknownCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
    const text = await render("note_servicer");
    expect(text).toContain("all current");
    expect(text).not.toContain("no due date");
  });

  it.each([
    ["note_investor", "note-invest-import"],
    ["note_originator", "note-orig-start"],
    ["note_servicer", "note-serv-import"],
  ])("%s with no open notes shows its empty state", async (persona, emptyId) => {
    respond = () => new Response(JSON.stringify({ ...FIGURES, activeCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
    await render(persona);
    expect(testIds()).toContain(emptyId);
  });

  // Fees and escrow are held by each note; the link opened tax settings (fixed 2026-12-21).
  it("note_servicer's fee and escrow link opens the notes", async () => {
    respond = () => new Response(JSON.stringify({ ...FIGURES, activeCount: 0 }), { status: 200, headers: { "Content-Type": "application/json" } });
    await render("note_servicer");
    expect(document.querySelector('[data-testid="note-serv-config"]')?.closest("a")?.getAttribute("href")).toBe("/notes");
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

  const PERSONAS = ["note_investor", "note_originator", "note_servicer"];
  const CAPTION = "text-today-notes-sample-excluded";
  const withSamples = (over: Partial<DashboardNoteFiguresResponse>) => () =>
    new Response(JSON.stringify({ ...FIGURES, ...over }), { status: 200, headers: { "Content-Type": "application/json" } });

  it.each(PERSONAS)("%s says how many sample notes its figures leave out", async (persona) => {
    respond = withSamples({ sampleNotesExcluded: 3 });
    await render(persona);
    const caption = host.querySelector(`[data-testid="${CAPTION}"]`);
    expect(caption, "sample caption").not.toBeNull();
    expect(caption!.textContent).toContain("3 sample notes left out of these figures");
  });

  it.each(PERSONAS)("%s on a sample-only workspace shows the empty state AND why it is empty", async (persona) => {
    respond = withSamples({ activeCount: 0, sampleNotesExcluded: 1 });
    await render(persona);
    const caption = host.querySelector(`[data-testid="${CAPTION}"]`);
    expect(caption, "sample caption").not.toBeNull();
    expect(caption!.textContent).toContain("1 sample note left out");
  });

  it.each(PERSONAS)("%s with no sample notes left out says nothing about samples", async (persona) => {
    await render(persona);
    expect(testIds()).not.toContain(CAPTION);
    expect(host.textContent).not.toMatch(/sample/i);
  });
});

describe("dashboardNoteFigures — Finance's rule, the widgets' own sums (ruling 2026-12-20 #5)", () => {
  const asOf = new Date("2026-12-20T12:00:00Z");
  const base = { status: "active", currentBalance: "1000", monthlyPayment: "10", originalPrincipal: "2000", interestRate: "0", termMonths: 0, nextPaymentDate: "2026-12-30" };

  it("a note is delinquent exactly when classifyNote calls it late — stored 'delinquent', or a calendar day past due; the ladder column is not read", async () => {
    const { dashboardNoteFigures } = await import("../../shared/notes/dashboardNoteFigures");
    const { summarizeNoteBook } = await import("../../shared/notes/noteBook");
    const notes = [
      { ...base, status: "delinquent" },                        // late: stored status, future due date
      { ...base, status: "delinquent", nextPaymentDate: null }, // late: stored status, no due date at all
      { ...base, nextPaymentDate: "2026-12-19" },               // late: one calendar day past due
      { ...base, nextPaymentDate: "2026-12-20" },               // due today: not late
      { ...base, nextPaymentDate: null },                       // no due date: open, not claimed late
      { ...base, delinquencyStatus: "early_delinquent" },       // a ladder label alone is not late
      { ...base, status: "paid_off", nextPaymentDate: "2020-01-01" }, // not open: counts nowhere
    ];
    const f = dashboardNoteFigures(notes, asOf);
    expect(f.delinquentCount).toBe(3);
    expect(f.delinquentCount).toBe(summarizeNoteBook(notes, asOf).lateCount);
    expect(f.activeCount).toBe(6);
  });

  it("a note stored as 'delinquent' is in every figure — it is still owed", async () => {
    const { dashboardNoteFigures } = await import("../../shared/notes/dashboardNoteFigures");
    const f = dashboardNoteFigures([base, { ...base, status: "delinquent", currentBalance: "4000", interestRate: "6", termMonths: 60 }], asOf);
    expect(f.activeCount).toBe(2);
    expect(f.outstanding).toBe(5000);
    expect(f.averageRate).toBe(6);
    expect(f.averageTermMonths).toBe(60);
  });

  it("averages and the weighted rate are null, not zero, when no note carries the field; excluded notes count nowhere", async () => {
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
