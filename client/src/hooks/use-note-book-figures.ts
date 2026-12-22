import { useQuery } from "@tanstack/react-query";
import { okOrThrow } from "@/lib/fetch-honesty";
import type { DashboardNoteFiguresResponse } from "@shared/notes/dashboardNoteFigures";

/**
 * The note book's figures over the WHOLE book, computed on the server
 * (`GET /api/notes/book-summary`, DEFECT-0171). The Today note widgets and the
 * Map door's note strips both read this one hook; each used to sum
 * `GET /api/notes`, the capped newest-first table read, so past 5,000 notes
 * every figure was short and the oldest notes were the ones dropped.
 *
 * Founder ruling 2026-12-20, items 5 and 6: the figures are Finance's own rule
 * (`classifyNote` decides open and late) over the REAL book, so every door
 * gives one answer. `sampleNotesExcluded` says what was left out. The key sits
 * under "/api/notes", so every invalidation of the notes list refreshes it too.
 */
export function useNoteBookFigures() {
  return useQuery<DashboardNoteFiguresResponse>({
    queryKey: ["/api/notes", "book-summary"],
    queryFn: async () => {
      const res = await okOrThrow(await fetch("/api/notes/book-summary", { credentials: "include" }));
      return (await res.json()) as DashboardNoteFiguresResponse;
    },
  });
}
