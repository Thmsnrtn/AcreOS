## 2026-12-20 — The Finance page's tiles and note heroes read the whole book (DEFECT-0171, Finance slice)

**What was wrong.** The Finance door's four tiles were Active Notes, Portfolio value, Monthly income and Total originated. They and the three note-persona heroes (investor, originator and servicer) were computed in the browser from `GET /api/notes`. That route is the capped, newest-first table read, limited to 5,000 rows. On a book past the cap, every figure was short, and the notes it dropped were the oldest, which are the ones most likely to be late. The server ratchet had already accepted `/api/notes` as a deliberate UI list. This was the client half of the same defect.

**What changed.**
- **Shared arithmetic.** The persona arithmetic moved from `client/src/components/finance/personaFinanceMetrics.ts` to `shared/notes/personaFinanceMetrics.ts`. It is a git rename, the logic is unchanged, and the input is structural. It adds two functions:
  - `financeBookFigures(notes, asOf)`, which builds the tiles (via `summarizeNoteBook`, the same one rule as before) and all three heroes in one pass;
  - `servicerBookMetrics`, the half of the servicer figures that the note rows decide. The payment half still comes from the portfolio summary, joined by `servicerMetricsFrom`.
- **Server.** `GET /api/notes/finance-figures` (in `server/routes-finance.ts`, before `/:id`) runs it over `readAllNotes(org)`. That is the same live population as the list, without the cap.
- **Client.** `client/src/hooks/use-finance-book-figures.ts` reads the figures. Its key sits under `"/api/notes"`, so every note mutation that refreshes the list refreshes the figures too.
  - The Finance page tiles render from it. A failed read shows "—" and a retry card (`finance-figures-tiles-error`), never $0.
  - `PersonaFinanceHero` no longer takes note rows. The note heroes render from the figures, and a failed read is `finance-figures-error` with a retry.
  - Non-note personas never request the figures.
- **The row table, the ledger (`FinanceBook`) and the row health chip** still read the list. They are tables, not sums.

**Proof.**
- `financeFiguresReadTheWholeBook.realdb.test.ts` (6 tests) seeds 5,003 open notes. The three oldest are the only late, fee-bearing and escrowed rows. Around them sit a paid-off note, a soft-deleted note and another org's notes. The test asserts:
  - every tile and every hero figure exactly;
  - that the capped list really drops the oldest notes on this seed;
  - org isolation.
- `financeHeroesReadTheWholeBook.test.tsx` (7 tests) and two new cases in `failedIsNotEmptyPages.test.tsx` render the real page and hero in jsdom.
- **Mutations: 8 of 8 red.**
  1. The route reads the capped list.
  2. The hook fetches `/api/notes`.
  3. `totalPrincipal` counts excluded notes.
  4. The hero error branch is deleted.
  5. The tiles treat missing figures as known.
  6. Figures are read for every persona.
  7. The tiles' error card is deleted.
  8. Escrow is restricted wrongly.
- **Tests that pinned the old shape were rewritten to the new truth, not deleted:**
  - `noteBookOneRule` now asserts that the page reads `useFinanceBookFigures` and never `summarizeNoteBook(`, and that `financeBookFigures` is built on `summarizeNoteBook`.
  - In the `failedIsNotEmpty` door register, the exact query-use vacuity counts went from 3 to 4 (hero) and from 9 to 10 (page). Each new read consumes its error, so violations and blind reads are unchanged.

**Two things for the reader to know.**
1. **The originator's twelve-month volume strip now buckets months on the server clock** (as the portfolio summary already does), not the browser's local time. A note created late on the last evening of a month can land in the next month's bar.
2. **The population matches the list it replaces: every live note, sample notes included.** `/api/finance/portfolio-summary` counts the real book only and says so. That split predates this change. Making the note tiles real-only is a separate product call; I did not make it here.

**What is left of DEFECT-0171.** The registry line for this slice will follow when the Today-widgets PR lands, because both edit the same paragraph. I checked every client file that reads a capped list hook (`useNotes`, `useLeads`, `useDeals`, `useProperties`, `usePayments`) and aggregates its rows. These two slices are the only ones that sum figures. The Today page's lead and property reads are a `> 0` existence check, which a cap cannot change, and the campaign pages already carry the server `total`. Once both slices land, the registry entry can be re-checked for closure.
