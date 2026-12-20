## 2026-12-20 — The Today note widgets read the whole book (DEFECT-0171, client half)

**What was wrong.** The note-investor, note-originator and note-servicer widgets on Today fetched `GET /api/notes`, the capped newest-first table read (at most 5,000 rows), and summed it in the browser. Past the cap every tile was short (outstanding, monthly income, weighted yield, amount financed, average rate and term, delinquent count, servicing fees, escrow), and the notes it dropped were the OLDEST. The server-side ratchet (`cappedListCallersRatchet.test.ts`) could not see this: the cap sat in a client sum, not a server call.

**What changed (draft PR, cloud lane).**
- `shared/notes/dashboardNoteFigures.ts`: the three widgets' own arithmetic, moved unchanged. Pure and browser-safe.
- `GET /api/notes/book-summary` (`server/routes-finance.ts`, registered before `/api/notes/:id`) runs it over `readAllNotes`: every live note, org-scoped, soft-deleted notes out.
- The widgets render the summary. Its query key sits under `"/api/notes"`, so every existing invalidation of the notes list refreshes it.
- The servicer widget gained the error branch the other two already had. A failed read used to fall through to "Import the book you service".

**Proof.**
- `noteWidgetsReadTheWholeBook.realdb.test.ts`, 3/3 on real Postgres. It seeds 5,003 active notes; the three oldest carry the only large balances, fees, escrow and late status. The route returns every figure over all 5,003. It also confirms the capped list really does stop at 5,000 on that book, and that another org sees only its own notes.
- `noteWidgetsRenderTheWholeBook.test.tsx`, 15/15. It renders the real widget dispatcher per persona: the only notes read is the summary, each tile shows the server's figure, zero active notes gives the empty state, and a failed read gives the error state, never the empty one. Plus pure edge cases (the one-full-day delinquency boundary, null averages, the financed fallback).
- Seven product mutations are red: the route reverted to the capped list; the active filter dropped; the widget fetching the list again; the servicer error branch deleted (and, separately, its test id renamed); the day boundary moved; the financed fallback dropped.
- 60 neighbouring test files (997 tests), route-order, route-shadowing, tenancy and reachability lints all pass.

**Not done here; next.**
- `client/src/components/finance/personaFinanceMetrics.ts` and `client/src/pages/finance.tsx` build the Finance page's persona heroes and tiles from the same capped list, through the canonical `summarizeNoteBook`. That changes the Finance page's data source, so it is its own slice.
- **Finding for the desk (not changed here):** the Today widgets and the Finance page answer "how many are late" by different rules. The widget counts a non-`current` `delinquencyStatus` or a next payment a full day past, over `status = "active"`. `classifyNote` (`shared/notes/noteBook.ts`) counts stored status `delinquent` or days past due over open notes, `active` plus `delinquent`. So the two surfaces can disagree on the same book. This PR kept the widgets' rule exactly, so it fixes the population without changing any figure's meaning. Moving Today onto `classifyNote` is a product call on which number the customer sees.
