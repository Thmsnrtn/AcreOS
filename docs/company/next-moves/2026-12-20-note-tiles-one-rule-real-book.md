## 2026-12-20 — Note tiles: one delinquency rule, real book only (founder rulings 2026-12-20 #5 and #6)

**The rulings.** #5: `classifyNote` wins everywhere, so Today's note widgets use the same definition of delinquent as Finance. #6: Finance's tiles count the real book only. "Try with sample data" notes are left out of the tiles and stay in the lists.

**What changed.**
- `shared/notes/dashboardNoteFigures.ts` (the Today note widgets' figures) now classifies with `classifyNote`.
  - Population: open notes (`standing !== "excluded"`, i.e. stored status `active` or `delinquent`).
  - `delinquentCount`: notes with standing `late`, exactly `summarizeNoteBook(...).lateCount`.
  - `activeCount` keeps its name and now means open notes (performing + late + unknown), Finance's `openCount`.
  - The module's own `new Date()` day arithmetic and its `delinquencyStatus` ladder branch are gone, and `delinquencyStatus` was dropped from its input type. The other sums keep their arithmetic over the open population.
- `GET /api/notes/finance-figures` (Finance tiles and note heroes) and `GET /api/notes/book-summary` (Today note widgets) both read `readAllNotes(org.id, { realOnly: true })`. Both add `sampleNotesExcluded` (`countSampleBook(org.id).notes`). This follows the `/api/finance/portfolio-summary` precedent. The response types are `FinanceBookFiguresResponse` and `DashboardNoteFiguresResponse`.
- **Deliberate extension:** real-only applies to Today's widgets too, not just the Finance tiles. Without it, Today's late count would include sample notes that Finance leaves out, and there would be two answers again.
- Client:
  - The Finance tiles (`text-finance-tiles-sample-excluded`) and all three Today note widgets (`text-today-notes-sample-excluded`) show a muted "Demonstration data is not counted: N sample notes left out of these figures." line. The Today line also shows on the empty state, which a sample-only workspace now lands on.
  - That copy moved out of `PersonaFinanceHero` into `client/src/components/finance/SampleExcludedNote.tsx`, now shared by three surfaces.
  - Today copy changed from "N active notes" / "active notes serviced" to "open note(s)" / "open notes serviced".

**Figures that change for customers.**
- Today counts a note stored as `delinquent` in every note figure: outstanding, count, income, rates and late. Before, it vanished from all of them.
- Today no longer counts a note late on its ladder label alone (`delinquencyStatus` ≠ `current` with a future due date).
- Due dates are counted by calendar day (`daysPastDue`), not by 24-hour periods.
- A workspace that only has sample notes now sees zeros or the empty state on the Finance tiles, the note heroes and the Today note widgets, with the caption saying why. The note heroes read `finance-figures`, so they are real-only too.

**Proof.** `npm run check` exit 0 on this tree (run by the cloud lane after the build, redirected to a file). `npm run build` and the full `npm test` were not run locally; CI verifies them.
- New `tests/unit/todayAndFinanceOneDelinquencyRule.test.ts`, 11 tests.
  - Behavioural: a 7 statuses × 9 due dates × 7 ladder values matrix, checked note by note and book-wide, plus 300 random books, plus the two divergent cases pinned by name.
  - Source checks (comments stripped): the module adopts `classifyNote` and has no `new Date(` / `.getTime(` / `delinquencyStatus` / `.status ===`. Both routes pass `realOnly: true` and report `sampleNotesExcluded`.
- Real-DB tests now include an org C: a stored-`delinquent` note, two `30_days`-ladder notes and two sample notes on a `SAMPLE-` parcel. Run against `acreos_drill`, 12/12 pass.
  - `noteWidgetsReadTheWholeBook.realdb`: Today equals Finance on org C. Samples count nowhere and are reported.
  - `financeFiguresReadTheWholeBook.realdb`: samples count in no tile and no hero.
- Rewritten to the new truth: `noteWidgetsRenderTheWholeBook` (caption per persona, including the empty state; open-notes copy; the arithmetic block now pins `classifyNote`), `failedIsNotEmptyPages` (Finance caption present or absent), `noteBookOneRule` (the random books also check Today), `financeHeroesReadTheWholeBook` (fixture shaped as the route response).
- `dealsFinanceSpeakPersonaVocabulary` classifies the new `SampleExcludedNote.tsx` (floor 2, as measured).
- Neighbour set: 63 files, every test file that names a changed module. 1184 passed, 1 skipped, 0 failed.
- Repo-walking gates: 246 files, 238 passed and 8 skipped (real-DB, no URL). 3725 tests passed.
- Mutations (a script mutates the product code and restores it): **12/12 RED**.
  - Today population back to `status === "active"`.
  - The ladder branch back, and separately the whole old rule.
  - `realOnly` dropped from each route.
  - The caption dropped on Finance, on Today, and on the servicer widget alone.
  - `sampleNotesExcluded` omitted from each route.
  - The wrong sample count (deals instead of notes).
  - The old "active notes serviced" copy.

**Where the rules still differ** (not fixed here, listed for the next session):
- `server/routes-today.ts` (~L1427–1430): the Today cash panel's `lateCount` is `status === "late" || "delinquent"` only, with no due-date check. That is a second late count on the same door.
- `server/routes-finance.ts`:
  - `/api/finance/portfolio-summary` (~L1044, L1097): `activeNotes` is `status === "active"`, and its `delinquentCount`/`delinquencyRate` use `daysPastDue` but drop stored-`delinquent` notes. That rate feeds the servicer hero's "Delinquency" tile.
  - The aging/delinquency report (~L1293–1330) uses the same `active`-only population.
- `shared/notes/personaFinanceMetrics.ts` `servicerBookMetrics`: the serviced book count, UPB and fees use `status === "active"`. Today's servicer "Serviced book" now counts open notes, so the two can differ by stored-`delinquent` notes.
- `server/storage/paymentRemindersRepo.ts` `getDelinquentNotes` (`/api/notes/delinquent`): `status = active AND next_payment_date <= now`. It includes notes due today and excludes stored-`delinquent` ones.
- `server/storage/bookAggregates.ts` `noteRiskFigures` (alerting): reads the `delinquencyStatus` ladder.
- The Today servicer widget says "all current" when the late count is 0, even when some open notes have no due date. Finance says "no due date" for those.

**Not done.**
- Sample notes are not labelled as samples anywhere in the notes list on Finance. Nothing in `client/src` marks a `SAMPLE-` row. Ruling #6 says samples stay in lists "where they are labeled"; adding that label is the obvious next step.
- No local build was run (`npm run check`, which typechecks, passed). The new response types are additive, and every consumer was found by grep: the two hooks, `finance.tsx`, `type-specific-widgets.tsx` and `PersonaFinanceHero.tsx`.
