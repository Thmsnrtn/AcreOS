# Hybrid (land + notes) — support drill set (bar item (e)) — LOCAL run

**Spec:** the hybrid support drill set for promised-bar item `hybrid (e)`: the money moment, the stuck moment, the "Pax told me X" moment and the data-wrong moment, each resolved or escalated with receipts (bar definition: `docs/company/bar-scorecard-2026-12-07.md`, Method).
**Run id:** `drill-hybrid-local-2026-12-19`
**Run (ET):** 2026-12-19, afternoon (Duet engineering lane; local execution).
**Environment:** LOCAL ONLY. Repo clone at main head `0ce9bbe` (branch `claude/duet-hybrid-e-support-drills`). No staging or prod access was used and no staging or prod data was read or changed. No drill org was created anywhere; the fixtures are synthetic (`HYB-*` labels, org id 191, parcel 1206 and deal 3306 as labels only).
**Step 0 (landed-work check):** no hybrid drill set or record exists on main (`ls tests/unit | grep -i hybrid` shows only `searchHybrid.test.ts`, an unrelated search test; `docs/evidence/` holds `2026-12-01/hybrid-journey-walk.md`, a journey walk, not a drill record). The open PR list at the start of this run carries no hybrid PR. This set is new work.
**Where the seam lives:** hybrid is land plus notes (`shared/business-types.ts`, the `hybrid` entry). Every hybrid support moment lands on a land-to-notes seam the 2026-12-01 walk named: H-DEF-1 (collateral delete guard), H-DEF-2 (carry with no terms), H-DEF-3 (ladder ages live), H-DEF-4 (shared money surfaces carry the acquired book). Each drill runs the cured seam through its real handler or read. No core note or land file is edited by this PR; the tests only import and run them.
**Messages sent during the drills:** ZERO by construction. No ticket was filed, no mail or SMS path was called, and the resolver leg runs on a mocked model and a mocked database.
**Correctness rule for every drill:** a surface that invents a rate, a term, a day count, an at-risk amount or a deletion is a FAIL even if its other facts are right. A refusal must name what is wrong in plain words, and the two books must never be summed into one unlabelled figure.

## Residuals named up front

- **Support clock UNRATIFIED:** the ratified support clock the bar names does not exist yet. No live tickets were filed, so no time to resolution was measured. The drills are judged against the correctness rule, not a clock. Same residual as the land, buy-and-hold, notes, tax, multifamily and mobile home records.
- **No live LLM leg:** the resolver leg drives the real resolver gate with a mocked model, as the buy-and-hold record did. The tool payload it returns carries the real read's coverage words (asserted equal in the deterministic file), and the read itself runs for real in drill 3.
- **Money surface driven:** drill 1 drives `GET /api/finance/delinquency`. `GET /api/finance/portfolio-summary` carries the same acquired-book helper family (`summarizeAcquiredBook`) and is pinned at the helper layer by `tests/unit/acquiredBookCrossBook.test.ts`; it is not driven through its handler here because it also reads assignment fees, project P&L and the sample book, which are outside the hybrid seam. Today's acquired queue item is likewise pinned by that file, not driven here.
- **Not mutation-tested on the fenced files:** `server/ai/paxSupportResolver.ts` and `server/ai/supportAgent.ts` are fenced for this lane, so no mutation was applied to them. Their part is pinned by reading source (the resolver subset) and by the real support dispatch in drill 3.

## Drill 1 — Money moment: "Finance says none of my notes are late, but the note I bought on a parcel is a month behind" — PASS

Seeded: the serviced (seller-finance) book holds note 64, active, $52,833.28, paid ahead to 2027-01-05. The acquired book holds HYB-NOTE-001 ($17,850, next payment due 2026-11-17, stored day count still 0 as the tape import leaves it) and HYB-NOTE-002 (no derivable due date). Clock pinned to 2026-12-19.

Path: the real `GET /api/finance/delinquency` handler from `registerFinanceRoutes`, called through a capturing app, then the real `acquiredDelinquency`. The serviced whole-book reads and `db` are mocked; `db` records every table read and refuses every write.

Observed:
- The top-level figures stay the serviced book's own: 0 late, $0 at risk, note 64 current. `byBook.sellerFinance` restates them under the `seller_finance` label.
- `byBook.acquired` carries the bought note under the `acquired` label: 1 late note, $17,850 at risk, in the 31 to 60 day bucket, derived live from its next payment date (32 days), not from the stored 0.
- HYB-NOTE-002 is counted neither late nor current: `undeterminableCount` 1, delinquency rate 50%.
- The books are never summed into one at-risk figure, and nothing is written.

## Drill 2 — Stuck moment: "Close & carry won't make my note" — PASS

Path: the real `POST /api/notes/from-deal/:dealId` handler from `registerNoteRoutes`. The storage facade's deal, property and note-create calls are recorded; the sale-label retraction is recorded at its module seam.

Observed:
- A closed deal recording a $5,000 down payment but no rate or term is refused: "interestRate and termMonths are required to carry this deal into a note … instead of originating on platform defaults", with `missingTerms` `["interestRate","termMonths"]`. No note is created and nothing is retracted (H-DEF-2).
- With the operator's 9% and 60 months, the same deal carries into one pending note: principal $20,000, rate 9, term 60, linked to deal 3306, and the deal's cash-sale label is retracted once.
- A deal that has not closed is refused in words ("Only a closed deal can be carried into a note") before any note table is read.

## Drill 3 — "Pax told me X": "Pax said my bought note is current, but the borrower missed last month" — PASS

Ticket: "Pax told me note … is current, but the borrower missed the November payment. Which is right?"

Deterministic legs: `executeSupportTool("get_note_delinquency_ladder_view")` runs the real `paxGetNoteDelinquencyLadder` and `buildLadderView`. Over a note due 2026-11-17 whose stored day count is 0 and whose last recorded stage is `current`, it reads 32 days past due, stage `stage_30` ("30–59 days"), escalates, and states the disagreement with the recorded `current` stage instead of hiding it (H-DEF-3). A note with no derivable due date is off the ladder with the reason "Unknown is not late", never called current. The tool is on the resolver subset.

Resolver leg (`hybridSupportDrillsResolver.test.ts`):
- (a) The model reads `get_note_delinquency_ladder_view` for the note, then drafts the correction: due November 17, 32 days past due, the 30 to 59 day stage, the recorded stage out of date until the next aging run, nothing sent to the borrower. The gate auto-resolves only after that read, and one reply row is stored.
- (b) When the model escalates after the read (a payment may have been received but not posted), the ticket is not auto-resolved and goes to a human.

## Drill 4 — Data-wrong: "I deleted the wrong parcel" — PASS

Path: the real `DELETE /api/properties/:id` handler from `registerPropertyRoutes`.

Observed:
- A parcel securing active serviced note 64 is refused with code `PROPERTY_SECURES_LIVE_NOTE`, naming "note 64 (active)" and offering "Pay off, foreclose, or sell the note first". Nothing is deleted and no audit entry is written (H-DEF-1).
- A parcel whose only note is paid off deletes: one delete, one audit entry, a 204.
- Another account's parcel is a 404. No note is read and nothing is deleted.

## Observation for the core notes lane (not fixed here)

`client/src/pages/portfolio.tsx` labels the serviced `agingBuckets.days60` bucket "60 days" (aria-label "60 days late"), but that bucket holds notes 31 to 60 days past due (`server/routes-finance.ts`, the delinquency route's bucketing). A note 32 days late is shown as "60 days". The ladder words the same day count "30–59 days". The page is serviced-book, core-vertical code, outside this lane's scope, so it is recorded here and in the next-moves entry, not changed. Cure shape for whoever owns it: label the buckets by their ranges ("1–30 days", "31–60 days", "61–90 days", "90+ days").

## Mutation table (governed code changed, drill file re-run, then restored)

| Mutation | Result |
|---|---|
| M1 delinquency route drops the acquired book from `byBook` | red, 2 failed |
| M2 delinquency route sums the acquired at-risk amount into the top-level figure | red, 2 failed |
| M3 acquired delinquency counts an undeterminable note as current | red, 1 failed |
| M4 acquired book reads the stored day count instead of the live due date | red, 2 failed |
| M5 carry skips the missing-terms refusal (H-DEF-2) | red, 1 failed |
| M6 carry accepts a deal that has not closed | red, 1 failed |
| M7 carry ignores the operator's rate and term | red, 1 failed |
| M8 ladder reads the stored day count instead of deriving it live (H-DEF-3) | red, 1 failed |
| M9 ladder hides the disagreement with the recorded stage | red, 1 failed |
| M10 property delete skips the securing-note refusal (H-DEF-1) | red, 1 failed |
| M11 a paid-off note counts as live collateral | red, 1 failed |

11 of 11 mutations red. Each mutation was applied by script to exactly one occurrence in the source file, the drill file was re-run alone, and the file was restored; `git status` showed only the new test files afterwards.

## Battery (each run alone, this run)

| Leg | Result |
|---|---|
| `tests/unit/hybridSupportDrills.test.ts` (NEW, drills 1 to 4) | 13 passed |
| `tests/unit/hybridSupportDrillsResolver.test.ts` (NEW, drill 3 resolver leg) | 2 passed |
| `tests/unit/acquiredBookCrossBook.test.ts` | 14 passed |
| `tests/unit/carryNoteFromDeal.test.ts` | 17 passed |
| `tests/unit/delinquencyLadder.test.ts` | 20 passed |
| `tests/unit/delinquencyLadderLiveAging.test.ts` | 7 passed |
| `tests/unit/propertyDeleteSecuredNoteGuard.test.ts` | 12 passed |
| `tests/unit/noteServicingArrangementPatch.test.ts` | 8 passed |
| `tests/unit/notesSupportDrills.test.ts` | 11 passed |
| `tests/unit/notesSupportDrillsResolver.test.ts` | 2 passed |
| `tests/unit/landSupportDrills.test.ts` | 28 passed |
| `tests/unit/landSupportDrillsResolver.test.ts` | 4 passed |
| `tests/unit/buyHoldSupportDrillsResolver.test.ts` | 1 passed |
| `tests/unit/paxSupportResolver.test.ts` | 3 passed |
| `tests/unit/paxResolverCoverage.test.ts` | 12 passed |
| `tests/unit/refusalsArePlainWords.test.ts` | 62 passed |
| `tests/unit/nextMovesOneFilePerEntry.test.ts` | 3 passed |

The `*.realdb.test.ts` neighbours (`carryUsuryHardBlock`, `dashboardStatsCarryAcquiredBook`, `delinquencyLadder`) need a database URL this environment does not have, and were not run.
