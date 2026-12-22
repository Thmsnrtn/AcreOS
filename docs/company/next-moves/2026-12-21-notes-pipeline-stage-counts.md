## 2026-12-21 — The Note acquisition pipeline counts each stage over the whole book

Cloud lane. This is one item in DEFECT-0171's client population: a page tallying a capped list and presenting the tally as the book. It is the first item on the list in the #1573 survey (Note, a core vertical).

**The defect.** `GET /api/note-acquisitions` returns at most the 200 most recently updated acquisitions. `/notes/pipeline` grouped those cards by stage and printed each group's length as the stage's count. Once an org's book passed 200:

1. **Older stages read short.** A stage whose rows were mostly older than the 200th card showed a smaller count than it held, with no sign that anything was missing.
2. **Terminal stages vanished.** "On book" and "Passed" are hidden when empty. A passed acquisition older than the 200th card made "Passed" read empty, so the whole stage was hidden.
3. **The empty state could lie.** The page showed "No acquisitions in flight" when it held no cards. With a stage filter, or a book whose newest 200 rows all fell outside the view, that read as an empty book.

## What changed

- **`server/routes-note-acquisitions.ts`.** The list route still returns the newest `NOTE_ACQUISITION_LIST_CAP` (200) cards. Beside them it returns `stageCounts` and `total`, counted in SQL (`group by stage`) over the org's whole book. The counts ignore the list's `stage` filter, so they always describe the book.
- **`client/src/pages/notes-pipeline.tsx`.**
  - Each stage header prints the server's count (`stage-count-<stage>`).
  - Terminal stages are hidden only when the server counts zero.
  - The empty state is chosen by the server's `total`.
  - "None" shows only when the stage really holds none.
  - A stage that holds more than its cards says "Showing the N most recently updated of M." (`stage-shown-<stage>`).

## Proof

- **New `tests/unit/notesPipelineStageCountsReadTheBook.realdb.test.ts`** (3 tests, real database).
  - The book is 205 rows: 3 passed (oldest), 200 sourcing, 2 diligence (newest). Another org holds 4 more.
  - The cards hold 2 diligence and 198 sourcing. The counts hold 3 / 200 / 2 and a total of 205, with no row from the other org.
  - A stage-filtered list still returns the whole book's counts.
  - An empty org reads zero.
- **New `tests/unit/notesPipelinePagePrintsStageCounts.test.tsx`** (3 tests). It renders the real page against server counts that no 200-card list could produce. It reads the stage headers, the "Showing the N … of M." line, the terminal stage that holds only older rows, and the empty state.
- **Red on main:** 5 of 6. The one green is the empty-book state, which main already rendered correctly.
- **Mutations: 9 of 9 red.** Each file was restored and confirmed with `cmp`.
  - Server:
    - the org predicate dropped from the counts;
    - the old response shape;
    - `total` as the card count;
    - the cap dropped.
  - Client:
    - the header tallying the cards;
    - terminal stages hidden by the cards;
    - the empty state chosen by the cards;
    - no "Showing the N … of M." line;
    - "None" unconditional.

- **Neighbours.** The two new files plus `purposeLedgerCensus`, `repoSweepsDeclareTheirBudget`, `routeManifest`, the three `failedIsNotEmpty` suites and `errorResponsesUseTheContract`: 9 files / 139 tests.
- **`npm run check`** passes every step.

## Left open

- **The rest of DEFECT-0171's client population**, as surveyed in #1573: the Map's notes strips (should read `/api/notes/book-summary`), the map's status pips, team offer approvals' "Pending (N)" (cap 200), portfolio alerts (cap 50), lead dedupe clusters (cap 100) and the inbox bucket counts (cap 50, with the starred filter applied after the limit). The flipper rehab widget is not core. The investor directory is ladder-frozen.
- **No registry line.** DEFECT-0171's progress lines are being added by #1573. This entry records the item so the two PRs do not conflict on the registry.
