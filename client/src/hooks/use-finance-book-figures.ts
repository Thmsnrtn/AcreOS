import { useQuery } from "@tanstack/react-query";
import { okOrThrow } from "@/lib/fetch-honesty";
import type { FinanceBookFiguresResponse } from "@shared/notes/personaFinanceMetrics";

/**
 * The Finance page's note figures, computed by the server over the WHOLE
 * book (`GET /api/notes/finance-figures`, readAllNotes). The `/api/notes`
 * list is capped at 5,000 newest rows; a tile summed over it silently
 * dropped the oldest notes (DEFECT-0171). The key sits under "/api/notes",
 * so every note mutation that invalidates the list refreshes these too.
 *
 * Real book only (founder ruling 2026-12-20, item 6): `sampleNotesExcluded`
 * is how many "Try with sample data" notes the figures leave out.
 */
export function useFinanceBookFigures(enabled = true) {
  return useQuery<FinanceBookFiguresResponse>({
    queryKey: ["/api/notes", "finance-figures"],
    queryFn: async () => {
      const res = await okOrThrow(await fetch("/api/notes/finance-figures", { credentials: "include" }));
      return (await res.json()) as FinanceBookFiguresResponse;
    },
    enabled,
  });
}
