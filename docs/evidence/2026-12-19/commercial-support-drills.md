# Commercial — support drill set (bar item (e)) — LOCAL run

**Spec:** the commercial support drill set for promised-bar item `commercial (e)`: the money moment, the stuck moment, the "Pax told me X" moment and the data-wrong moment, each resolved or escalated with receipts (bar definition: `docs/company/bar-scorecard-2026-12-07.md`, Method).
**Run id:** `drill-commercial-local-2026-12-19`
**Run (ET):** 2026-12-19, afternoon (Duet engineering lane; local execution).
**Environment:** LOCAL ONLY. Repo clone at main head `0ce9bbe` (branch `claude/duet-commercial-e-support-drills`). No staging or prod access was used and no staging or prod data was read or changed. No drill org was created anywhere; the fixtures are synthetic (`COM-*` labels, org id 193, property 1401, one CAM pool and two leases as labels only).
**Step 0 (landed-work check):** no commercial drill set or record exists on main. `ls tests/unit | grep -i commerc` lists feature and route tests (core foundation, engine, late fee and its gate, light-up routes, underwriting, desk wiring, panel, the Pax lease tools) and no drill file; `docs/evidence/` holds the 2026-12-01 journey walk, not a drill record. The open PR list at the start of this run carries no commercial PR. This set is new work.
**Where the seam lives:** a commercial operator's money runs through the CAM reconciliation (`POST /api/cam-pools/:poolId/reconciliations/generate` in `server/routes-rent-ledger.ts`, engine `shared/rental/camReconciliation.ts`) and the contractual late fee (`POST /api/rent-charges/:id/commercial-late-fee`, engine `shared/rental/commercialLateFee.ts`), and its support reads through `server/ai/commercialLeaseTools.ts` (`get_lease_cam_status_view`, on the resolver subset). Each drill runs the real handler or read. No product file is edited by this PR; the tests only import and run them. The rent ledger routes are shared rental code that the core buy-and-hold lane also uses; this PR only imports them.
**Messages sent during the drills:** ZERO by construction. No ticket was filed, no mail or SMS path was called, and the resolver leg runs on a mocked model and a mocked database.
**Correctness rule for every drill:** a surface that invents a share, a recoverable cost, a billed figure, a late fee or a settled balance is a FAIL even if its other facts are right. A refusal must name what is wrong in plain words, and nothing may be written on a refused path.

## Residuals named up front

- **Support clock UNRATIFIED:** the ratified support clock the bar names does not exist yet. No live tickets were filed, so no time to resolution was measured. The drills are judged against the correctness rule, not a clock. Same residual as the land, buy-and-hold, notes, tax, multifamily, mobile home, hybrid and subdivider records.
- **No live LLM leg:** the resolver leg drives the real resolver gate with a mocked model, as the buy-and-hold record did. The tool payload it returns carries the real read's coverage and thin-coverage words (asserted equal in the deterministic file), and the read itself runs for real in drill 3.
- **First-run context (COM-DEF-1):** the 2026-12-01 journey walk found that the commercial sample seed creates no lease and no CAM pool, so a new commercial operator has nothing to reconcile until they enter a lease. The drills build their own fixtures and do not touch the seed. That finding is a bar-(d) item, out of this lane's scope.
- **Not mutation-tested on the fenced files:** `server/ai/paxSupportResolver.ts` and `server/ai/supportAgent.ts` are fenced for this lane, so no mutation was applied to them. Their part is pinned by reading source (the resolver subset) and by the real support dispatch in drill 3.

## Drill 1 — Money moment: "My tenant says the CAM true-up overbills them for the mortgage" — PASS

Path: the real `POST /api/cam-pools/:poolId/reconciliations/generate` handler from `registerRentLedgerRoutes`, called through a capturing app. `db` is mocked by table name and records every write. Clock pinned to 2026-12-19.

The pool covers calendar 2026, lists taxes, insurance, utilities and mortgage interest as recoverable, and has 40,000 rentable sqft. Recorded expenses: taxes $48,000 (January), insurance $12,000 (February), utilities $6,000 (March), mortgage interest $9,000 marked not operating, and landscaping $2,500, operating but not a category the pool lists.

Observed:
- A lease with a fixed 25% share and a stated billed total of $15,000.00 gets one statement row: pool actual $66,000.00 (6,600,000¢), share $16,500.00, delta $1,500.00, billed basis `operator_stated`, coverage 3 of 12 months. The by-category totals are taxes, insurance and utilities only. Neither the mortgage interest nor the landscaping is recovered. That is the answer to the ticket: the mortgage is not in the true-up.
- The statement reads "Balance due: $1,500.00" and says "Based on recorded expenses for 3 of 12 months in this period. This is a PARTIAL reconciliation". The response carries `coverage: { months: 3, periodMonths: 12, complete: false }`.
- A lease with no fixed share and 5,000 rentable sqft gets 1,250 basis points from the pool's 40,000 sqft: share $8,250.00, delta $2,250.00, and the statement shows "12.50% (5000 of 40000 rentable sqft)".

## Drill 2 — Stuck moment: "The late-fee screen won't give me a fee for my commercial tenant" — PASS

Path: the real `GET /api/rent-charges/:id/late-fee-proposal` (statutory) and `POST /api/rent-charges/:id/commercial-late-fee` (contractual) handlers.

Observed:
- On a commercial lease the statutory lane refuses (409, `LATE_FEE_NOT_APPLICABLE_COMMERCIAL`) and names `POST /api/rent-charges/:id/commercial-late-fee`. Only the charge and lease tables are read; no statutory rule is read.
- The contractual lane proposes the lease's own flat $500 at 48 days late, under the lease's $1,000 cap, with `withinGrace: false`, `cappedByMax: false` and no refusal. Nothing is written: the route is a proposal only.
- As of 2026-11-04, 3 days late and inside the lease's 5-day grace, the proposal is $0 and marked within grace.
- A lease with no commercial terms is sent back (409, `LATE_FEE_USE_STATUTORY_RESIDENTIAL`). A residential lease is never given a free-form fee.

## Drill 3 — "Pax told me X": "Pax said my tenant's $1,500 CAM balance is settled" — PASS

Ticket: "Pax told me my tenant on this lease owes a settled $1,500 CAM true-up. The tenant disputes it. Is it final?"

Deterministic legs: `executeSupportTool("get_lease_cam_status_view")` runs the real `paxGetLeaseCamStatus`. Over a statement built on 3 months, the read returns it with the disclosure "Thin coverage: the latest CAM statement for this lease rests on recorded expenses for 3 months of its period — not the whole period. State that whenever the statement's figures are quoted; a true-up built on partial months can move when the missing months are entered." and a coverage text that says "the lease itself governs any dispute about it, and AcreOS does not settle one." With no statement generated, the read says "No CAM statement has been generated for this lease in this account — what is shown is the recorded terms and pool definitions only, not a true-up. Say exactly that; do not quote a CAM balance." Another account's lease is refused and no pool or statement is read. The tool is on the resolver subset.

Resolver leg (`commercialSupportDrillsResolver.test.ts`):
- (a) The model reads `get_lease_cam_status_view` for the lease, then drafts the correction: the $1,500.00 balance comes from a statement built on only 3 months of the period, so it is provisional and can move as the missing months are entered; the billed figure is the operator's own; the lease governs any dispute. The gate auto-resolves only after that read, and one reply row is stored.
- (b) When the model escalates after the read (the tenant disputes which expenses belong in the pool under the lease), the ticket is not auto-resolved and goes to a human.

## Drill 4 — Data-wrong: "The reconciliation won't run" / "the fee won't compute" — PASS

Observed:
- A lease with no recorded type is refused (400): "This lease's type (NNN, modified gross or gross) is not recorded." It is never assumed to be net.
- An NNN lease with no fixed share and no rentable area is refused with "Refusing to bill a fabricated share."
- A ledger that records $12,000.00 of CAM charges for the period, against a stated billed total of $15,000.00, is refused: "The ledger records $12,000.00 of CAM charges for this period, but the billed total entered is $15,000.00." Neither figure silently wins.
- A lease on another property is refused (400, "This lease is not on the pool's property") after only the pool and lease are read; no expense is read.
- Another account's pool is a 404; only the pool lookup is read.
- A commercial lease with no late-fee term is refused (400): "This lease has no contractual late-fee term set." A fee is never invented.

Nothing is written on any refused path.

## Mutation table

Each mutation was made to the product code (not the tests), the two drill files were run, and the file was restored.

| # | Mutation | File | Result |
|---|---|---|---|
| M1 | mortgage interest (not operating) counted in the pool | shared/rental/camReconciliation.ts | red (2 failed) |
| M2 | categories the pool does not list counted | shared/rental/camReconciliation.ts | red (2) |
| M3 | partial coverage read as complete | shared/rental/camReconciliation.ts | red (1) |
| M4 | missing lease type not refused | shared/rental/camReconciliation.ts | red (1) |
| M5 | sqft share computed wrong | shared/rental/camReconciliation.ts | red (1) |
| M6 | true-up delta sign flipped | shared/rental/camReconciliation.ts | red (2) |
| M7 | ledger and stated billed conflict ignored | shared/rental/camReconciliation.ts | red (1) |
| M8 | partial-reconciliation note dropped from the statement | shared/rental/camReconciliation.ts | red (1) |
| M9 | statutory late-fee fence off for commercial leases | server/routes-rent-ledger.ts | red (1) |
| M10 | contractual late-fee fence off for residential leases | server/routes-rent-ledger.ts | red (1) |
| M11 | no contractual term, fee not refused | shared/rental/commercialLateFee.ts | red (1) |
| M12 | grace period ignored | shared/rental/commercialLateFee.ts | red (1) |
| M13 | thin-coverage disclosure hidden from Pax | server/ai/commercialLeaseTools.ts | red (1) |
| M14 | lease on another property not refused | server/routes-rent-ledger.ts | red (1) |
| M15 | another account's pool not refused | server/routes-rent-ledger.ts | red (1) |
| M16 | billed basis label dropped | server/routes-rent-ledger.ts | red (1) |

16 of 16 red. M2 first survived on a fixture where every operating row sat in a listed category; the landscaping row was added to the fixture so the category filter is exercised, and the whole table was rerun on the final fixture.

## Battery (each run alone, all exit 0)

`commercialSupportDrills` 16, `commercialSupportDrillsResolver` 2, `camReconciliation` 41, `commercialCoreFoundation` 21, `commercialLateFee` 10, `commercialLateFeeGate` 16, `commercialLightUpRoutes` 9, `paxCommercialLeaseTools` 28, `rentLedgerLateFeeLeaseKind` 16, `rentLedgerLateFeeNoStacking` 16, `noiOpexBasisIsDisclosed` 6, `impossibleDatesAreRefused` 14, `verticalRidersAreDraftAndTrue` 18, `buyHoldSupportDrills` 34, `paxSupportResolver` 3, `paxResolverCoverage` 12, `refusalsArePlainWords` 62, `nextMovesOneFilePerEntry` 3. Realdb tests were not run (no database in this lane).
