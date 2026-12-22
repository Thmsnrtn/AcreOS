// @vitest-environment jsdom
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const h = vi.hoisted(() => ({ book: vi.fn(), fetch: vi.fn() }));
vi.mock("@/lib/queryClient", () => ({ fetchJsonArray: h.book }));
vi.mock("@/hooks/use-persona", () => ({ usePersona: () => "note_servicer", useTerm: () => "Collateral" }));
import { PersonaMapStrip } from "../../client/src/components/maps/PersonaMapStrip";
let root: Root; let container: HTMLDivElement; let qc: QueryClient;
const lead = { id: 9001, firstName: "Older", lastName: "Borrower" };
// 2026-12-20 (DEFECT-0171 client residue): the servicer strip no longer picks
// its most-late note from the capped `/api/notes` list it found in the cache.
// It reads the whole book's `mostLate` from `/api/notes/book-summary` through
// useNoteBookFigures, so this suite seeds that query instead. Every borrower
// identity assertion below is unchanged.
const BOOK_KEY = ["/api/notes", "book-summary"];
const figures = (over: Record<string, unknown> = {}) => ({
  activeCount: 1, outstanding: 50000, monthlyIncome: 500, weightedRate: 8, financed: 60000,
  averageTermMonths: 120, averageRate: 8, delinquentCount: 1, unknownCount: 0,
  monthlyServiceFees: 0, escrowCount: 0, sampleNotesExcluded: 0,
  mostLate: { noteId: 77, borrowerId: 9001, daysPastDue: 200 },
  ...over,
});
beforeEach(() => {
  vi.resetAllMocks(); vi.stubGlobal("fetch", h.fetch);
  qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(BOOK_KEY, figures());
  h.book.mockResolvedValue([{ id: 1, firstName: "First", lastName: "Page" }]);
  h.fetch.mockResolvedValue(new Response(JSON.stringify(lead), { headers: { "Content-Type": "application/json" } }));
  container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); qc.clear(); container.remove(); vi.unstubAllGlobals(); });
async function flush() { await act(async () => { await new Promise(resolve => setTimeout(resolve, 25)); }); }
async function mount() { await act(async () => root.render(<QueryClientProvider client={qc}><PersonaMapStrip properties={[]} hasAnyProperties={false} /></QueryClientProvider>)); await flush(); }
it("resolves the overdue borrower's exact ID beyond the first lead page", async () => {
  await mount(); expect(container.textContent).toContain("Older Borrower");
  expect(h.book).not.toHaveBeenCalled();
  expect(h.fetch).toHaveBeenCalledWith("/api/leads/9001", { credentials: "include" });
});
it("offers retry for a failed lookup and then shows the verified borrower", async () => {
  h.fetch.mockResolvedValue(new Response("unavailable", { status: 503 }));
  await mount(); expect(container.textContent).toContain("Borrower details unavailable");
  expect(container.textContent).not.toContain("Older Borrower");
  h.fetch.mockResolvedValue(new Response(JSON.stringify(lead)));
  const retry = container.querySelector('[data-testid="servicing-borrower-error"]')?.querySelector<HTMLButtonElement>("button");
  expect(retry).toBeDefined(); await act(async () => retry!.click()); await flush();
  expect(container.textContent).toContain("Older Borrower");
});
it("does not show a mismatched returned borrower identity", async () => {
  h.fetch.mockResolvedValue(new Response(JSON.stringify({ ...lead, id: 123 })));
  await mount(); expect(container.textContent).toContain("Borrower details unavailable");
  expect(container.textContent).not.toContain("Older Borrower");
  expect(container.textContent?.toLowerCase()).not.toContain("deleted");
});
it("does not fetch a lead book or borrower when all loaded notes are current", async () => {
  qc.setQueryData(BOOK_KEY, figures({ delinquentCount: 0, mostLate: null }));
  await mount(); expect(container.textContent).toContain("All current");
  expect(h.fetch).not.toHaveBeenCalled(); expect(h.book).not.toHaveBeenCalled();
});

it("keeps an inaccessible borrower unavailable without implying deletion", async () => {
  h.fetch.mockResolvedValue(new Response(JSON.stringify({ message: "Lead not found" }), { status: 404 }));
  await mount(); expect(container.textContent).toContain("Borrower details unavailable");
  expect(container.textContent).toContain("Note #77"); expect(container.textContent?.toLowerCase()).not.toContain("deleted");
});
it("stops displaying a cached borrower identity when a refetch fails", async () => {
  const key = ["/api/leads", "by-id", 9001]; qc.setQueryData(key, lead);
  await mount(); expect(container.textContent).toContain("Older Borrower");
  h.fetch.mockRejectedValue(new Error("503: unavailable"));
  await act(async () => { await qc.refetchQueries({ queryKey: key }); }); await flush();
  expect(qc.getQueryData(key)).toEqual(lead);
  expect(container.textContent).not.toContain("Older Borrower");
  expect(container.textContent).toContain("Borrower details unavailable");
});
