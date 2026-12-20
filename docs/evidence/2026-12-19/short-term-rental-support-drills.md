# Short-term rental — support drill set (bar item (e)) — LOCAL run

**Spec:** the short-term rental support drill set for promised-bar item `short_term_rental (e)`: the money moment, the stuck moment, the "Pax told me X" moment and the data-wrong moment, each resolved or escalated with receipts (bar definition: `docs/company/bar-scorecard-2026-12-07.md`, Method).
**Run id:** `drill-short-term-rental-local-2026-12-19`
**Run (ET):** 2026-12-19, evening (Duet engineering lane; local execution).
**Environment:** LOCAL ONLY. Repo clone at main head `0ce9bbe` (branch `claude/duet-short-term-rental-e-support-drills`). No staging or prod access was used and no staging or prod data was read or changed. No drill org was created anywhere; the fixtures are synthetic (`STR-*` labels, org id 194, property 1501 and one unit as labels only).
**Step 0 (landed-work check):** no short-term rental drill set or record exists on main. `ls tests/unit | grep -i "str\|stay"` lists feature, route and Pax tool tests (bookings routes and panel, metrics, stay P&L, CSV import, events, the Pax STR tools) and no drill file; `docs/evidence/` holds the 2026-12-01 journey walk and its desk-arrival re-walk, not a drill record. The open PR list at the start of this run carries no short-term rental PR. This set is new work.
**Where the seam lives:** a short-term rental operator's money runs through the per-stay P&L (`GET /api/reservations/:id/pnl`, engine `shared/rental/stayPnl.ts`) and the metrics read (`GET /api/properties/:propertyId/str-metrics`, read `server/services/rental/strMetricsRead.ts`, engine `shared/rental/strMetrics.ts`); stays come in through the hand writer and the CSV importer (`POST /api/properties/:propertyId/reservations` and `.../reservations/import`), all in `server/routes-rent-ledger.ts`. Its support reads are `get_str_stays_view` and `get_str_performance_view` (`server/ai/strTools.ts`, on the resolver subset). Each drill runs the real handler or read. No product file is edited by this PR; the tests only import and run them. The rent ledger routes are shared rental code; this PR only imports them.
**Messages sent during the drills:** ZERO by construction. No ticket was filed, no mail or SMS path was called, and the resolver leg runs on a mocked model and a mocked database.
**Correctness rule for every drill:** a surface that invents a fee, an operating cost, a night, a unit, an occupancy denominator or a guest's name is a FAIL even if its other facts are right. A refusal must name what is wrong in plain words, and nothing may be written on a refused path.

## Residuals named up front

- **Support clock UNRATIFIED:** the ratified support clock the bar names does not exist yet. No live tickets were filed, so no time to resolution was measured. The drills are judged against the correctness rule, not a clock. Same residual as the land, buy-and-hold, notes, tax, multifamily, mobile home, hybrid, subdivider and commercial records.
- **No live LLM leg:** the resolver leg drives the real resolver gate with a mocked model, as the buy-and-hold record did. The tool payload it returns carries the real read's coverage words (asserted in the deterministic file), and the read itself runs for real in drill 3.
- **The status writer is not driven here:** `PATCH /api/reservations/:id/status` (which fires the checkout turnover) writes through an update, and this harness refuses updates. The checkout event is pinned by `tests/unit/strEvents.test.ts`; the walk's STR-DEF-4 (the checkout workflow is not installed for a fresh org) is a bar-(d) item outside this lane.
- **First-run context (STR-DEF-2):** the 2026-12-01 walk found that the sample seed records no stays. The drills build their own fixtures and do not touch the seed.
- **Not mutation-tested on the fenced files:** `server/ai/paxSupportResolver.ts` and `server/ai/supportAgent.ts` are fenced for this lane, so no mutation was applied to them. Their part is pinned by reading source (the resolver subset) and by the real support dispatch in drill 3.

## Drill 1 — Money moment: "Airbnb paid me $520 for a $600 stay, so why does AcreOS say I made $330?" — PASS

Path: the real `GET /api/reservations/:id/pnl` and `GET /api/properties/:propertyId/str-metrics` handlers from `registerRentLedgerRoutes`, called through a capturing app. `db` is mocked by table name and records every write. Clock pinned to 2026-12-19.

Observed:
- A 3-night stay (October 10 to 13) recorded at $600.00 gross with a $90.00 channel fee, $80.00 cleaning and $70.00 taxes, on a property whose October operating spend is $310.00 of utilities, is allocated $30.00 of that cost (31,000¢ over October's 31 nights, times 3). The net is $330.00. A September mortgage-interest row of $500.00 is not allocated, and its month does not stretch the allocation window, which stays at 31 nights. The P&L lists gross as income and the four deductions in order. That is the answer to the ticket: the payout is gross less the channel fee; the net also takes out the pass-through cleaning and taxes and the stay's share of running the property.
- October measured from the recorded stays, with one active unit: 31 available nights; the cancelled stay is left out; a stay from October 30 to November 2 counts its 2 October nights and 2 of 3 parts of its revenue; room revenue leaves out cleaning and taxes. Result: 5 booked nights, occupancy 16.13% (1,613 basis points), room revenue $650.00, ADR $130.00, RevPAR $20.97. Nothing is written.

## Drill 2 — Stuck moment: "I imported my Airbnb export and some stays are missing" / "it says the stay is already recorded" — PASS

Path: the real `POST /api/properties/:propertyId/reservations/import` and `POST /api/properties/:propertyId/reservations` handlers.

Observed:
- An export of 4 rows reports 2 created, 1 duplicate and 1 skipped, which adds up to the 4 submitted. The skipped row carries `invalid_dates` and "check-out is not after check-in, so no stay was recorded for this row." The row whose listing label matches the unit is recorded on that unit; the row whose label matches nothing is recorded with no unit, never an invented one, and its unrecorded cleaning fee and taxes stay null. That is the answer to the ticket: every row is accounted for, and the report says which ones were already there and which could not be recorded.
- A stay already recorded with the same dates, channel and guest is refused (400): "This stay is already recorded on this property (same dates, channel and guest). To correct it, mark it cancelled and record it again." Nothing is written.
- The guard's where-clause, rendered through drizzle's Postgres dialect, matches only booked, checked-in and checked-out stays and not cancelled ones, so the correction it names works: with the earlier stay cancelled, the same stay records (3 nights, booked).

## Drill 3 — "Pax told me X": "Pax said I have no stays recorded, but I imported my export" — PASS

Ticket: "Pax told me no stays are recorded on property 1501, but I imported my Airbnb export last week. Did the import fail?"

This is the walk's STR-DEF-3 symptom (Pax denied the bookings ledger). Main now carries the STR read family on both the chat and support paths; this drill exercises the support reads.

Deterministic legs: `executeSupportTool("get_str_stays_view")` runs the real `paxGetStrStays`. Over two recorded stays it returns both, newest first, with an unrecorded channel fee and payout as null and a recorded $0 cleaning fee as 0, and no guest name anywhere in the payload. The coverage says "An amount shown as null was not recorded — it is not zero. Guest names are not included." and "AcreOS has no live channel sync and suggests no market rate." With nothing recorded the read says "No stays are recorded on this property in this account. Say exactly that — it does not mean the property has had no guests, only that none were recorded here. Never suggest creating a lease per booking; stays are recorded on the Bookings tab of Rentals." `get_str_performance_view` quotes the same October measurement as the Bookings tab, and when a stay in the window has no gross recorded it says ADR, RevPAR and room revenue "read LOW by those stays". Another account's property is refused ("No property with that number is in this account") and no stay is read. All three STR views are on the resolver subset.

Resolver leg (`strSupportDrillsResolver.test.ts`):
- (a) The model reads `get_str_stays_view` for the property, then drafts the correction: two Airbnb stays are recorded (November 6 to 9 and 12 to 14), the second has no cleaning fee, taxes or payout recorded, so those are missing, not zero, and AcreOS only knows what was entered or imported. The gate auto-resolves only after that read, and one reply row is stored.
- (b) When the model escalates after the read (the operator says the export had six stays), the ticket is not auto-resolved and goes to a human.

## Drill 4 — Data-wrong: a figure that would rest on a guess — PASS

Observed:
- A stay with no cleaning fee recorded shows that line as unavailable (amount null, not $0), lists `cleaning_fee` as unavailable, and refuses the net (null).
- A property with no operating expense recorded (only mortgage interest) allocates nothing (null, not a guessed ratio) and refuses the net.
- A property with no rentable unit on record refuses occupancy and RevPAR (null) while ADR still reads $130.00 from the booked nights; the Pax read says "This property has no rentable unit on record, so occupancy and RevPAR cannot be computed (they are null) — say that; the unit is added on the Units tab of Rentals."
- A unit that is not on this property is refused (400, "unitId does not belong to this property") after only the property and unit are read; no stay is checked and nothing is written.
- A check-out on the check-in day ("checkOut must be after checkIn") and a window that ends before it starts ("windowEnd must be after windowStart") are refused before any table is read.
- Another account's property is a 404 on the writer; only the property lookup is read.

## Mutation table

Each mutation was made to the product code (not the tests), the two drill files were run, and the file was restored.

| # | Mutation | File | Result |
|---|---|---|---|
| M1 | non-operating rows stretch the allocation window | shared/rental/stayPnl.ts | red (1 failed) |
| M2 | channel fee not subtracted from the net | shared/rental/stayPnl.ts | red (1) |
| M3 | net computed with an unrecorded fee read as zero | shared/rental/stayPnl.ts | red (2) |
| M4 | no measured operating cost allocates a $0 that reads as recorded | shared/rental/stayPnl.ts | red (1) |
| M5 | cancelled stays counted in the metrics | shared/rental/strMetrics.ts | red (3) |
| M6 | a stay crossing the window counted whole | shared/rental/strMetrics.ts | red (3) |
| M7 | room revenue keeps the pass-through cleaning and taxes | shared/rental/strMetrics.ts | red (3) |
| M8 | no units on record: occupancy denominator fabricated | server/services/rental/strMetricsRead.ts | red (1) |
| M9 | importer drops a bad row from its report | server/routes-rent-ledger.ts | red (1) |
| M10 | importer gives an unmatched listing label an invented unit | server/routes-rent-ledger.ts | red (1) |
| M11 | importer does not detect a duplicate | server/routes-rent-ledger.ts | red (1) |
| M12 | same-stay guard removed from the writer | server/routes-rent-ledger.ts | red (1) |
| M13 | a cancelled stay blocks recording it again | server/routes-rent-ledger.ts | red (1) |
| M14 | a unit on another property accepted | server/routes-rent-ledger.ts | red (1) |
| M15 | Pax stays read selects and returns guest names | server/ai/strTools.ts | red (1) |
| M16 | Pax empty-stays statement dropped | server/ai/strTools.ts | red (1) |
| M17 | Pax low-revenue caveat dropped | server/ai/strTools.ts | red (1) |
| M18 | Pax read on another account's property | server/ai/strTools.ts | red (1) |
| M19 | writer accepts a check-out on the check-in day | server/routes-rent-ledger.ts | red (1) |

19 of 19 red. Three first shapes are recorded honestly: M1 first survived because the fixture's mortgage row sat in the same month as the operating row (moved to September); the first M4 (dropping the operating-row count check) is an equivalent mutant, because with no operating row the window is already null, so it was replaced by the $0 allocation above; the first M15 added the name to the select only, which the harness cannot see, so the mutation adds it to both the select and the returned stay. The whole table was rerun on the final fixture.

## Battery (each run alone, all exit 0)

`strSupportDrills` 16, `strSupportDrillsResolver` 2, `strBookingsRoutes` 9, `paxStrTools` 25, `stayCsvImport` 12, `strMetrics` 9, `stayPnl` 11, `strEvents` 3, `strCopyPromisesOnlyWhatShips` 11, `paxStaysAmbient` 14, `noiOpexBasisIsDisclosed` 6, `impossibleDatesAreRefused` 14, `verticalRidersAreDraftAndTrue` 18, `buyHoldSupportDrills` 34, `paxSupportResolver` 3, `paxResolverCoverage` 12, `refusalsArePlainWords` 62, `nextMovesOneFilePerEntry` 3. Realdb tests were not run (no database in this lane).
