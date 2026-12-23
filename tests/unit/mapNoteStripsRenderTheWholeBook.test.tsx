// @vitest-environment jsdom
/**
 * DEFECT-0171 — the Map door's note strips render the server's whole-book
 * figures.
 *
 * The note-investor, note-originator and note-servicer strips above the map
 * (client/src/components/maps/PersonaMapStrip.tsx) fetched `GET /api/notes`,
 * the capped, newest-first table read, and summed it in the browser: the note
 * count, the outstanding balance, the weighted yield, the principal financed
 * and the most delinquent note. Past 5,000 notes each was short, and the notes
 * dropped were the OLDEST, the ones most likely to be the most delinquent. A
 * failed read defaulted to an empty list, so an outage told someone with a
 * full book to "Import your note portfolio".
 *
 * They now render `GET /api/notes/book-summary` through the same hook as the
 * Today widgets (useNoteBookFigures); the server side, including `mostLate`,
 * is pinned against a real database in noteWidgetsReadTheWholeBook.realdb.
 *
 * This renders the REAL PersonaMapStrip per note persona against a scripted
 * fetch whose figures could never be derived from a list. Pinned, per persona:
 *   - the only notes read is /api/notes/book-summary, never the capped list;
 *   - the strip shows the server's figures;
 *   - zero open notes is the empty state, and a failed read is the error
 *     state, never the empty one;
 *   - sample notes left out are said on the empty state.
 * And for the servicer: the most delinquent note is the server's `mostLate`,
 * a note late by status alone says so instead of inventing a day count, and
 * with none late, notes lacking a due date are not called "All current".
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const P = vi.hoisted(() => ({ persona: "note_investor" as string }));
vi.mock("@/hooks/use-persona", () => ({
  usePersona: () => P.persona,
  useTerm: () => "Collateral",
}));

import { PersonaMapStrip } from "../../client/src/components/maps/PersonaMapStrip";
import type { DashboardNoteFiguresResponse } from "../../shared/notes/dashboardNoteFigures";

const FIGURES: DashboardNoteFiguresResponse = {
  activeCount: 5003,
  outstanding: 5150000,
  monthlyIncome: 51530,
  weightedRate: 8.25,
  financed: 10180000,
  averageTermMonths: 120,
  averageRate: 9.5,
  delinquentCount: 3,
  unknownCount: 0,
  monthlyServiceFees: 75,
  escrowCount: 3,
  sampleNotesExcluded: 0,
  mostLate: { noteId: 41, borrowerId: 77, daysPastDue: 412 },
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let requested: string[] = [];
let figures: () => Response;
let root: Root | null = null;
let host: HTMLDivElement;

beforeEach(() => {
  requested = [];
  figures = () => json(FIGURES);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    requested.push(url);
    if (url === "/api/notes/book-summary") return figures();
    if (url === "/api/leads/77") return json({ id: 77, firstName: "Ada", lastName: "Oldest" });
    return json({ error: "not scripted" }, 404);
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
        <PersonaMapStrip properties={[]} hasAnyProperties />
      </QueryClientProvider>,
    );
  });
  for (let i = 0; i < 20; i++) {
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  }
  return host.textContent ?? "";
}

const testIds = () => Array.from(host.querySelectorAll("[data-testid]")).map((e) => e.getAttribute("data-testid"));
const NOTE_PERSONAS = ["note_investor", "note_originator", "note_servicer"] as const;

describe("the Map door's note strips render the server's whole-book figures", () => {
  it.each(NOTE_PERSONAS)("%s reads /api/notes/book-summary, never the capped list", async (persona) => {
    await render(persona);
    const notesReads = requested.filter((u) => u.startsWith("/api/notes"));
    expect(notesReads).toEqual(["/api/notes/book-summary"]);
  });

  it("note_investor shows the server's count, outstanding balance and weighted yield", async () => {
    const text = await render("note_investor");
    expect(text).toContain("5003 notes");
    expect(text).toContain("$5,150,000");
    expect(text).toContain("8.25%");
  });

  it("note_originator shows the server's open count and principal financed", async () => {
    const text = await render("note_originator");
    expect(text).toContain("5003 originated");
    expect(text).toContain("$10,180,000");
  });

  it("note_servicer names the server's most delinquent note, with its days past due", async () => {
    const text = await render("note_servicer");
    expect(text).toContain("5003 collateral serviced");
    expect(text).toContain("Most delinquent:");
    expect(text).toContain("Ada Oldest");
    expect(text).toContain("412d");
    expect(requested).toContain("/api/leads/77");
  });

  it("note_servicer: a note late by its stored status alone says so, with no invented day count", async () => {
    figures = () => json({ ...FIGURES, mostLate: { noteId: 9, borrowerId: null, daysPastDue: null } });
    const text = await render("note_servicer");
    expect(text).toContain("Note #9");
    expect(text).toContain("marked delinquent");
    expect(text).not.toMatch(/\d+d\b/);
  });

  it("note_servicer with none late but notes lacking a due date says 'no due date', not 'All current'", async () => {
    figures = () => json({ ...FIGURES, delinquentCount: 0, unknownCount: 2, mostLate: null });
    const text = await render("note_servicer");
    expect(text).toContain("2 no due date");
    expect(text).not.toContain("All current");
    expect(testIds()).toContain("persona-map-servicing-unknown");
  });

  it("note_servicer with none late and every note dated says 'All current'", async () => {
    figures = () => json({ ...FIGURES, delinquentCount: 0, unknownCount: 0, mostLate: null });
    const text = await render("note_servicer");
    expect(text).toContain("All current");
  });
});

describe("failure is not an empty book; an empty book says what it left out", () => {
  const EMPTY_CTA: Record<(typeof NOTE_PERSONAS)[number], string> = {
    note_investor: "persona-map-import-notes",
    note_originator: "persona-map-start-origination",
    note_servicer: "persona-map-import-serviced",
  };

  it.each(NOTE_PERSONAS)("%s: a failed read is the error state, never the empty state", async (persona) => {
    figures = () => json({ error: "boom" }, 500);
    const text = await render(persona);
    expect(testIds()).toContain("persona-map-notes-error");
    expect(testIds()).not.toContain(EMPTY_CTA[persona]);
    expect(text).toContain("Couldn't load your notes");
  });

  it.each(NOTE_PERSONAS)("%s: zero open notes is the empty state", async (persona) => {
    figures = () => json({ ...FIGURES, activeCount: 0, outstanding: 0, financed: 0, weightedRate: null, delinquentCount: 0, mostLate: null });
    await render(persona);
    expect(testIds()).toContain(EMPTY_CTA[persona]);
    expect(testIds()).not.toContain("persona-map-notes-error");
    expect(testIds()).not.toContain("persona-map-notes-sample-excluded");
  });

  // Fees and escrow are held by each note (import column, note page). The link
  // opened the tax settings, which hold neither (fixed 2026-12-21).
  it("note_servicer: the fee and escrow link opens the notes, not tax settings", async () => {
    figures = () => json({ ...FIGURES, activeCount: 0, delinquentCount: 0, mostLate: null });
    await render("note_servicer");
    expect(host.querySelector('[data-testid="persona-map-fee-escrow"]')?.closest("a")?.getAttribute("href")).toBe("/notes");
  });

  it.each(NOTE_PERSONAS)("%s: a sample-only workspace's empty state says the sample notes were left out", async (persona) => {
    figures = () => json({ ...FIGURES, activeCount: 0, outstanding: 0, financed: 0, weightedRate: null, delinquentCount: 0, mostLate: null, sampleNotesExcluded: 4 });
    const text = await render(persona);
    expect(testIds()).toContain(EMPTY_CTA[persona]);
    expect(testIds()).toContain("persona-map-notes-sample-excluded");
    expect(text).toContain("4 sample notes left out");
  });
});
