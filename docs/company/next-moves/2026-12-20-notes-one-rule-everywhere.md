## 2026-12-20 — Notes: one delinquency rule on every listed surface, and sample notes labelled in the list (founder rulings 2026-12-20 #5 and #6, follow-up to #1548)

**The rulings.** #5: `classifyNote` wins everywhere and Today reads it. #6: Finance tiles count the real book only, and sample notes stay in lists "where they are labeled". #1548 fixed the Finance tiles and the Today note widgets, and its hand-off listed what still disagreed. This entry closes that list, except one item that is a different concept on purpose (see below).

**The rule** (`shared/notes/noteBook.ts`):
- The population is open notes: stored status `active` or `delinquent`.
- A note is late if `classifyNote` gives it standing `late`: stored `delinquent`, or one or more calendar days past due (`daysPastDue`).
- A note with no due date is "unknown", not current.

**What changed.**
- New `shared/notes/noteBookReports.ts`. These are pure functions that each call `classifyNote` or `summarizeNoteBook`: `openNotes`, `lateNotes`, `portfolioDelinquency`, `agingReport` and `noteRiskFromBook`. `noteBook.ts` now exports `OPEN_NOTE_STATUSES`, so SQL can narrow to the same statuses before classifying.
- **Today cash panel** (`server/routes-today.ts`):
  - `lateCount = summarizeNoteBook(realNotes, now).lateCount`.
  - The open notes behind projected income are `openNotes(realNotes, now)`.
  - The sample-parcel test now uses `onSampleParcel`.
- **`/api/finance/portfolio-summary`:**
  - `activeNotes`, value, monthly, average rate, `delinquentCount` and `delinquencyRate` are all over open notes.
  - It stays real-only, as before.
  - `statusBreakdown` gains a `delinquent` slice by stored status. Before, a stored-`delinquent` note had no slice.
- **`/api/finance/delinquency`** (the aging report):
  - Uses `agingReport` over open real notes.
  - Every late note sits in a late bucket. A note late only by its stored status goes in the first one, 1–30 days.
  - New additive `agingBuckets.unknown` for notes with no due date. Before, those counted as "current". The Portfolio page shows a "No due date: N" badge when N > 0.
- **`servicerBookMetrics`** (servicer hero): the serviced count, UPB and fee income are over open notes. Escrow is unchanged.
- **`GET /api/notes/delinquent`** now returns `lateNotes(readAllNotes(org))`, oldest due date first, with `isSample` on each row.
  - It no longer calls `storage.getDelinquentNotes`.
  - The response is not real-only, as before. It is a list, so samples stay in it, labelled.
- **`noteRiskFigures`** (the high-churn-risk alert, `server/storage/bookAggregates.ts`):
  - SQL selects open notes, and TS classifies each one. The stored `delinquency_status` ladder is no longer read.
  - "At serious risk" means late and at least 16 days past due by the due date. 16 is the ladder's own `seriouslyDelinquent.min` threshold, now measured live. A test pins the two equal.
- **Today servicer widget:** with 0 late and N open notes lacking a due date, the tile says "N no due date", Finance's wording, instead of "all current". `dashboardNoteFigures` gained `unknownCount` to support this.
- **Sample label (ruling 6):**
  - `GET /api/notes` returns each row with `isSample`. It is set by `withSampleFlag` in `server/services/onboarding/sampleFilters.ts`, which uses the existing `samplePropertyIds` and a new `onSampleParcel`, the JS form of `realNote`.
  - The Finance notes list renders a "Sample" badge (shadcn `Badge`, outline, muted, `data-testid="badge-note-sample-<id>"`) on the desktop row and on the phone card.
  - `shared/routes.ts` types the list as `Note & { isSample: boolean }`.

**Not changed on purpose: `storage.getDelinquentNotes`.** This is the borrower dunning ladder's work-set, not the delinquency rule. Its only production caller is `financeAgent.processOrganizationNotes` (`server/services/financeAgent.ts:891`), which the `finance_agent` tick drives.
- The ladder acts only on stored `active` notes. `ensureLadderRung` returns "note is not active" for any other status (`financeAgent.ts:340`).
- The ladder has a "due" rung at offset 0 (`BORROWER_LADDER`, `financeAgent.ts:150`) and never backfills a skipped rung (`financeAgent.ts:145`). Dropping due-today notes from the work-set could therefore skip the due-day notice.
- Adding stored-`delinquent` notes would only make the tick rewrite their `days_delinquent` / `delinquency_status` columns (`detectDelinquency`) without preparing any reminder.
- The function now carries a comment saying this, and a test pins that the route no longer reads it.

**Figures that change for customers.**
- **Today cash panel "late" count, and the morning brief's late-notes line built from it:** an `active` note one or more calendar days past due is now late. Before, only a stored `delinquent` or `late` status counted. A legacy stored `late` status, which no code writes, no longer counts as open.
- **Portfolio analytics** (Total portfolio value, Monthly cash flow, Avg interest rate, Active notes, status pie) and the **servicer hero "Delinquency" tile:** these now include notes stored as `delinquent`.
- **Aging report:** includes stored-`delinquent` notes. Notes with no due date move from "Current" to "No due date". Days are counted by calendar day, not by 24-hour periods.
- **Servicer hero** "Serviced book" count, UPB and "Fee income / mo": these include stored-`delinquent` notes. They now match Today's servicer widget.
- **High-churn-risk alert:**
  - The denominator is open notes. Before, it was stored `active` only.
  - At risk means 16+ days past due by date, not the stored ladder label. A paid-off note with a stale label no longer counts. A note 20+ days past due that the ladder still labels `current` now counts.
- **Finance notes list:** sample notes carry a "Sample" badge.
- **`GET /api/notes/delinquent`** has no client caller, but its set changes: stored-`delinquent` notes are in, due-today notes are out.

**Proof.** Every command below wrote its output to a file and its exit code was echoed. The building agent did not run the heavy gates. The cloud lane then ran `npm run check` on the final tree: exit 0. On the same tree it ran the 26 tests-scanning ratchets, `requestSchemasNeverCarryServerFields`, and the new and changed note tests with the real-DB suites live: 35 files, 852 passed, 0 skipped. `node scripts/ratchet.mjs` passed. `npm run build` and the full `npm test` were not run locally; CI runs them.
- New `tests/unit/noteRuleEverywhere.test.ts`:
  - It enumerates the seven sites (`SITES`), each with a vacuity floor.
  - Comment-stripped source checks: each site adopts the rule and drops the old one.
  - A 8 statuses × 16 due dates × 7 ladder values matrix is fed through every pure function and checked note by note against `classifyNote`, plus 300 random books.
  - The split shapes are pinned by name.
  - The serious-risk threshold is measured from behaviour and pinned to the ladder's `seriouslyDelinquent.min`.
  - `OPEN_NOTE_STATUSES` is pinned to `classifyNote`.
  - `onSampleParcel` and `withSampleFlag` are tested with behaviour checks.
- Real DB (`acreos_drill`):
  - `noteWidgetsReadTheWholeBook.realdb` gains org D, with one note per split shape plus a sample note. It checks `/api/notes/delinquent` (exact set, order and `isSample`), the ladder work-set as a deliberately different set, the `/api/notes` labels, portfolio-summary (equal to `finance-figures`), the aging buckets and `noteRiskFigures`. 11/11 pass.
  - `todayWithholdsMoneyWithoutTheBook.realdb` checks that the Today `cash.lateCount` is 2 on a book where the old rule gave 1, and that it equals `summarizeNoteBook` over the real rows. 3/3 pass.
- Rewritten to the new truth (dated "2026-12-20, ruling 5"): `todayCashIsTheRealBook` (the pin on `lateCount` / `activeNotes`).
- Added cases:
  - `noteWidgetsRenderTheWholeBook`: "2 no due date" versus "all current".
  - `failedIsNotEmptyPages`: the SAMPLE ROWS case, where the badge appears on the sample row and card only and both rows stay listed.
- The simulation `lifecycle-90-days.ts` now compares `/api/notes/delinquent` to the classifyNote count.
- Mutations: a scratch script (not committed) reverts each site's product code to the old rule. **25/25 RED.** That includes real-DB-only variants for the Today count, portfolio-summary, aging, `/delinquent`, the alert SQL and `/api/notes`, so each is caught by behaviour, not only by a source scan.
- Lints run one by one, all exit 0: `lint:org-fetch`, `lint:browser-safe-shared`, `lint:ratchets`, `lint:no-fabrication`, `lint:clock-reads`, `lint:status-vocabulary`, `lint:ghost-fields`, `lint:contract-adoption`, `lint:reachability`, `lint:route-order`, `lint:route-shadowing`, `lint:boundaries`, `lint:page-hex`, `lint:semantic-contrast`, `lint:date-format`.
  - `lint:reachability` first failed: internal-only shared exports measured 400 against a baseline of 399, because of the new exported threshold constant.
  - I made the constant module-private rather than raise the baseline. It now measures 399 against 399.

**Not done / still divergent** (outside the seven listed sites; found by grep, not changed). These still use a stored-`active`-only note population:
- **Figures:**
  - `/api/finance/projections` in `routes-finance.ts`
  - `bookAggregates.activeNoteTotals` (Pax cash-flow)
  - `bookAggregates.activeNotesPastDue` (agent delinquency check)
  - `paxBookContext.ts`
  - `workspaceActivityRepo.ts`
  - `vaBriefingFigures.ts`
  - `portfolioHealth.ts`
  - `financeEnhancements.ts`
  - `cashFlowForecaster.ts`
  - `portfolioPnl.ts`
  - `bookkeeping.ts:722`
  - `noteRepo.ts:445/451`
- **Action paths** that may be `active`-only on purpose, like the ladder: `notePaymentDueDetector`, `achAutopay`, `periodicStatements`, `servicingWindDown`.

Each needs the same check before changing it: is it a figure (conform it) or an action that must only touch `active` notes (document why)? Also, the aging report's `days90Plus` bucket holds notes 61+ days late under a "90+ Days" label. That predates this change and was left as is.
