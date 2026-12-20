# Fix-and-Flip — support drill set (bar item (e)) — LOCAL run

**Spec:** the fix-and-flip support drill set for promised-bar item `fix_and_flip (e)`: the money moment, the stuck moment, the "Pax told me X" moment and the data-wrong moment, each resolved or escalated with receipts (bar definition: `docs/company/bar-scorecard-2026-12-07.md`, Method).
**Run id:** `drill-fix-and-flip-local-2026-12-19`
**Run (ET):** 2026-12-19, night (Duet engineering lane; local execution).
**Environment:** LOCAL ONLY. Repo clone at main head `9e8b74a` (branch `claude/duet-fix-and-flip-e-support-drills`). The drills run against a throwaway Postgres 16 started on the lane's own cloud machine and built from this repo (`migrations/*.sql`, then `node scripts/migrate.mjs`, steps 1 and 2 of `scripts/ci/build-schema-from-repo.sh`). No staging or prod access was used and no staging or prod data was read or changed. The fixtures are synthetic (`FF-Drill` labels, organizations created and deleted by the test).
**Step 0 (landed-work check):** no fix-and-flip drill set or record exists on main. `ls tests/unit | grep -i -E "flip|rehab"` lists the rehab routes, variance, timeline, change-order and realized tests and no drill file; `docs/evidence/` holds the 2026-12-01 fix-and-flip journey walk, not a drill record. The open PR list at the start of this run carries no flip, rehab or bid PR. This set is new work.
**Why a real database:** the rehab routes roll spend up and read the dashboard through raw SQL and joins (`recomputeRehabSpend`, `GET /api/flipper/dashboard`), so a table-keyed mock could not evaluate them. The repo's own precedent for these routes is the real-database pattern (`rehabVarianceRoutes.realdb.test.ts`, `rehabExitRealizedRoutes.realdb.test.ts`). The drill file follows it: it runs where `ACREOS_REAL_DATABASE_URL` is set (the jobs that build a schema require it) and skips elsewhere.
**Where the seam lives:** a fix-and-flip operator's money is the rehab's recorded spend and its realized economics at close (`server/routes-rehabs.ts`, graded by `shared/rehab/realized.ts`); their contractor bids are in `server/routes-bid-estimates.ts`. The support read is `get_rehab_detail_view` (`server/ai/flipTools.ts`, on the resolver subset). Each drill runs the real handler or read. No product file is edited by this PR; the tests only import and run them.
**Messages sent during the drills:** ZERO by construction. No ticket was filed and no mail or SMS path was called. The resolver leg runs on a mocked model and a mocked database.
**Correctness rule for every drill:** a surface that reports spend from estimates, leaves the purchase closing out of the invested basis, lets realized facts be rewritten, loses a contractor's partial bid, sets committed from an unaccepted bid, lets an estimate move after work starts, or answers from another account's project is a FAIL even if its other facts are right. A refusal must name what is wrong, and nothing may be written on a refused path.

## Residuals named up front

- **Support clock UNRATIFIED:** the ratified support clock the bar names does not exist yet. No live tickets were filed, so no time to resolution was measured. The drills are judged against the correctness rule, not a clock. Same residual as the earlier records in this lane.
- **No live LLM leg:** the resolver leg drives the real resolver gate with a mocked model, as the buy-and-hold record did. The tool payload it returns carries the real read's figures for drill 1's fixture (coverage words verbatim), and the read itself runs for real against the database in drill 3.
- **Local database, not CI's:** the database was built locally with the same two steps the CI schema build starts with. The `vector` extension is not installed locally, so the seven statements on `migrate.mjs`'s skip allowlist that need it were skipped; no rehab, bid or scenario table depends on it.
- **Not mutation-tested on the fenced files:** `server/ai/paxSupportResolver.ts` and `server/ai/supportAgent.ts` are fenced for this lane, so no mutation was applied to them. The `get_rehab_detail_view` dispatch runs for real in drill 3, and its logic in `server/ai/flipTools.ts` is mutation-tested (M18 to M22).

## Drill 1 — Money moment: "My spend shows wrong and Pax says the flip lost money" — PASS

Path: the real `POST /api/rehabs`, line-item routes, status changes, `GET /api/flipper/dashboard`, holding-cost entry and `POST /api/rehabs/:id/realized`, on the walk's figures.

Observed:
- Spends of $9,000 on the kitchen line and $6,500 on the flooring line roll up to a project spent total of $15,500 (1,550,000¢). The dashboard reads the same figure against the $65,000 header budget: 24% spent.
- A negative or fractional-cent spend is refused 422 naming `spentCents`, and neither the project nor its lines change.
- Realized economics before close are refused ("recorded at close") and nothing is written. At close, with $3,750 of recorded holding costs, the grading counts the purchase, the $2,600 purchase closing (FF-DEF-2), the $15,500 rehab spend and the holding costs: $151,850 invested, a realized net of $116,920, and $55,670 above the frozen analysis's profit, the walk's like-for-like figures to the cent.
- A second realized POST is refused naming the recorded facts ("sale price $289,000 … recorded facts are not edited"), and the row is unchanged.

## Drill 2 — Stuck moment: "My contractor's bid won't save, and the kitchen shows nothing committed" — PASS

Path: the real bid routes (`POST /api/rehabs/:id/bids`, `POST /api/bids/:id/accept`, `POST /api/bids/:id/apply-to-lines`) and the line-item and status routes.

Observed:
- A natural partial bid (kitchen and flooring only, plus a $0 roof line) saves 201 (FF-DEF-1), and the zero category is not stored.
- A bid amount in words or below zero is refused 422 naming `categoryBreakdown`, and no bid is saved.
- Applying a bid before it is accepted is refused, and accepting it writes nothing to the lines. Applying the accepted bid sets committed to $17,500 on the kitchen and $6,500 on the flooring, and leaves the estimates as they were.
- After the planning exit, an estimate edit is refused naming change orders and nothing changes; spend still moves ($4,000 recorded and rolled up), and the project cannot step back into planning ("cannot go back").

## Drill 3 — "Pax told me X": "Pax said my flip lost money and my spend shows nothing" — PASS

Path: the real `executeSupportTool("get_rehab_detail_view")` dispatch, over the project drill 1 recorded.

Observed:
- The read returns the same figures from the same rows: $65,000 estimated, $15,500 spent, the project closed, the realized facts as recorded, $2,600 of purchase closing in the invested basis, a realized net of $116,920, $55,670 above the analysis, and $3,750 of holding costs. Its coverage says it reads one project in this account and shows what is recorded, not costs paid outside AcreOS and never recorded.
- A project name passed as an id is refused ("That is not a rehab project id"); another account's project is not found ("No rehab project with that id is in this account") and nothing of it appears. The read is on the resolver subset.
- Resolver leg (`fixAndFlipSupportDrillsResolver.test.ts`): after reading `get_rehab_detail_view`, a grounded reply ("the recorded realized net is $116,920.00 on $151,850.00 invested … the $2,600.00 purchase closing …") auto-resolves; when the model escalates after the read, the ticket goes to a human.

## Drill 4 — Data-wrong: another account's project and malformed facts never land — PASS

Path: the real rehab, line-item, holding-cost, realized and change-order routes.

Observed:
- Another account's project, its line, its holding costs and its realized facts are 404s from this account (read, rename, spend, holding entry, realized), and its rows are unchanged.
- A closing date that is not a real calendar day (2026-02-30) is refused 422 naming `closingDate`, and a $0 change order is refused in plain words ("adjusts nothing"). Nothing is written.

## Observations for the desk (from reading the code, not drilled, no status claimed)

- `POST /api/rehabs/:id/bids` does not check that the project or the contractor belongs to this account before it saves the bid. The bid is stored under the caller's own account, and the bid list reads by account, so another account never sees it; it is a stray row, not a leak.
- FF-OBS-2 carried from the walk: no route in `server/` writes a rehab's `actualListingDate` or `closedAt`, so the listing-variance read stays null after a listing and a close.

Neither is changed here. Both are candidates for a small product fix the desk may want.

## Mutation table

Each mutation edits the product code the drills govern (never the test), runs both drill files with the scratch database URL set, and is restored afterwards; the tracked tree was confirmed clean after the run. Result: **22 of 22 red.**

First pass, recorded honestly: M11 (the realized route's calendar check on the closing date removed) survived on the first run, 21 of 22 red. The route has two calendar checks on that date: the shared `dateOnly` schema at `server/routes-rehabs.ts:224` refuses 2026-02-30 before the realized route's own refine is reached, so removing only the second layer changes nothing a customer can see (an equivalent mutant). M11 now removes both layers, and the whole table was run again; the table below is that second, complete run.

| # | Mutation (product code, not the test) | File(s) | Result |
|---|---|---|---|
| M1 | the project's spent total sums the estimates, not the spend | `server/routes-rehabs.ts` | RED, 3 failed |
| M2 | a negative spend accepted | `server/routes-rehabs.ts` | RED, 3 failed |
| M3 | a fractional-cent spend accepted | `server/routes-rehabs.ts` | RED, 1 failed |
| M4 | the dashboard's spent share rounded down | `server/routes-rehabs.ts` | RED, 1 failed |
| M5 | realized economics accepted before close | `server/routes-rehabs.ts` | RED, 2 failed |
| M6 | the write-once refusal does not name the recorded facts | `server/routes-rehabs.ts` | RED, 1 failed |
| M7 | the realized route grades rehab spend from the estimates | `server/routes-rehabs.ts` | RED, 1 failed |
| M8 | an estimate edit after the planning exit accepted | `server/routes-rehabs.ts` | RED, 1 failed |
| M9 | a project that left planning can step back into it | `server/routes-rehabs.ts` | RED, 1 failed |
| M10 | another account's project takes a holding-cost entry | `server/routes-rehabs.ts` | RED, 1 failed |
| M11 | a closing date that is not a real calendar day accepted (both calendar checks removed) | `server/routes-rehabs.ts` | RED, 1 failed |
| M12 | a $0 change order accepted | `server/routes-rehabs.ts` | RED, 1 failed |
| M13 | the invested basis drops the purchase closing (FF-DEF-2 regression) | `shared/rehab/realized.ts` | RED, 1 failed |
| M14 | the net is compared with the forecast backwards | `shared/rehab/realized.ts` | RED, 2 failed |
| M15 | a zero-valued bid category is kept | `server/routes-bid-estimates.ts` | RED, 2 failed |
| M16 | a partial bid breakdown refused (FF-DEF-1 regression) | `server/routes-bid-estimates.ts` | RED, 2 failed |
| M17 | an unaccepted bid can set committed | `server/routes-bid-estimates.ts` | RED, 1 failed |
| M18 | the Pax read drops 'not costs paid outside AcreOS' | `server/ai/flipTools.ts` | RED, 1 failed |
| M19 | the Pax read reports estimates as spend | `server/ai/flipTools.ts` | RED, 1 failed |
| M20 | the Pax read finds another account's project | `server/ai/flipTools.ts` | RED, 1 failed |
| M21 | the Pax read takes a project name as an id | `server/ai/flipTools.ts` | RED, 1 failed |
| M22 | the Pax read grades without the purchase closing | `server/ai/flipTools.ts` | RED, 1 failed |

## Battery (each run alone, all exit 0)

Each file run alone with `npx vitest run`, one at a time, with `ACREOS_REAL_DATABASE_URL` set to the local scratch database (so the `.realdb` files ran, not skipped):

| Test file | Exit | Tests |
|---|---|---|
| `tests/unit/fixAndFlipSupportDrills.realdb.test.ts` | 0 | 10 passed (10) |
| `tests/unit/fixAndFlipSupportDrillsResolver.test.ts` | 0 | 2 passed (2) |
| `tests/unit/rehabVarianceRoutes.realdb.test.ts` | 0 | 7 passed (7) |
| `tests/unit/rehabExitRealizedRoutes.realdb.test.ts` | 0 | 5 passed (5) |
| `tests/unit/rehabChangeOrdersRoutes.realdb.test.ts` | 0 | 4 passed (4) |
| `tests/unit/rehabTimelineRoutes.realdb.test.ts` | 0 | 5 passed (5) |
| `tests/unit/rehabPatchKeepsUnsentFields.realdb.test.ts` | 0 | 3 passed (3) |
| `tests/unit/rehabRealized.test.ts` | 0 | 19 passed (19) |
| `tests/unit/rehabVariance.test.ts` | 0 | 8 passed (8) |
| `tests/unit/rehabChangeOrders.test.ts` | 0 | 10 passed (10) |
| `tests/unit/rehabTimeline.test.ts` | 0 | 16 passed (16) |
| `tests/unit/rehabEvents.test.ts` | 0 | 4 passed (4) |
| `tests/unit/rehabTemplatesAreScopeNotEstimates.test.ts` | 0 | 13 passed (13) |
| `tests/unit/bidBreakdownPartial.test.ts` | 0 | 6 passed (6) |
| `tests/unit/paxFlipTools.test.ts` | 0 | 22 passed (22) |
| `tests/unit/paxSlice1bRehabFlipReads.test.ts` | 0 | 3 passed (3) |
| `tests/unit/paxSupportResolver.test.ts` | 0 | 3 passed (3) |
| `tests/unit/paxResolverCoverage.test.ts` | 0 | 12 passed (12) |
| `tests/unit/refusalsArePlainWords.test.ts` | 0 | 62 passed (62) |
| `tests/unit/nextMovesOneFilePerEntry.test.ts` | 0 | 3 passed (3) |
| `tests/unit/verticalReadiness.test.ts` | 0 | 66 passed (66) |
| `tests/unit/fixAndFlipCopyCures.test.ts` | 0 | 8 passed (8) |
| `tests/unit/realDbTestsRunWhereASchemaIsBuilt.test.ts` | 0 | 3 passed (3) |

## `npm run check`

Run alone on the branch, output redirected to a file and the exit code read with `echo $?`: **exit 0**. `check:tests` reported `PASS — 148 test type errors (baseline 148)`; no ratchet baseline changed.
