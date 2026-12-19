# Developer — support drill set (bar item (e)) — LOCAL run

**Spec:** the developer support drill set for promised-bar item `developer (e)`: the money moment, the stuck moment, the "Pax told me X" moment and the data-wrong moment, each resolved or escalated with receipts (bar definition: `docs/company/bar-scorecard-2026-12-07.md`, Method).
**Run id:** `drill-developer-local-2026-12-19`
**Run (ET):** 2026-12-19, night (Duet engineering lane; local execution).
**Environment:** LOCAL ONLY. Repo clone at main head `ed23a21` (branch `claude/duet-developer-e-support-drills`). No staging or prod access was used and no staging or prod data was read or changed. No drill org was created anywhere; the fixtures are synthetic (`DV-*` labels, org id 197, parent parcel 1401 in Williamson County, Tennessee, and child lot 1402 as labels only).
**Step 0 (landed-work check):** no developer drill set or record exists on main. `ls tests/unit | grep -i developer` lists the developer pack, readiness and seed tests and no drill file; `docs/evidence/` holds the 2026-12-01 developer journey walk, not a drill record. The open PR list at the start of this run carries no developer PR; the only related one is this lane's subdivider drill set (#1509), which drills the basis, realize-COGS and lot-pricing lock routes on a subdivider org and touches no file this PR touches. This set is new work.
**Where the seam lives:** a developer operator's work is the entitlement-and-lots workspace shared with the subdivider persona: the permit tracker (`server/routes-permit-tracker.ts`: template instantiation, gate updates, the checklist read with its completed and stalled counts, and the stalled read), the decision desk (`POST /api/subdivision/decide`, `server/routes-subdivision-decision.ts`) and the lot-pricing lock (`server/routes-lot-pricing.ts`). Its support reads are `get_permit_gates_view`, `get_subdivision_decision_view` and `get_lot_pricing_view` (`server/ai/subdivisionTools.ts`, all three on the resolver subset). Each drill runs the real handler or read. No product file is edited by this PR; the tests only import and run them.
**Messages sent during the drills:** ZERO by construction. No ticket was filed, no mail or SMS path was called, the subdivision milestone event is stubbed, and the resolver leg runs on a mocked model and a mocked database.
**Correctness rule for every drill:** a surface that invents a county figure (a fee or an expected-return date), reports a gate as stalled without the operator's own date, presents an operator's record as a county confirmation, shapes a county contact's details for Pax, or credits a developer's decision to another pack is a FAIL even if its other facts are right. A refusal must name what is wrong, and nothing may be written on a refused path.

## Residuals named up front

- **Support clock UNRATIFIED:** the ratified support clock the bar names does not exist yet. No live tickets were filed, so no time to resolution was measured. The drills are judged against the correctness rule, not a clock. Same residual as the earlier records in this lane.
- **No live LLM leg:** the resolver leg drives the real resolver gate with a mocked model, as the buy-and-hold record did. The tool payload it returns carries the real read's note and coverage words (asserted in the deterministic file), and the read itself runs for real in drill 3.
- **The decision kit and stores are captured, not run:** drill 4 captures what the desk route hands `recordUnderwrittenDecision` and what the lock route hands `recordDecision`. The kit's own recompute and the stores are pinned by `subdivisionDecisionRoute.test.ts`, `subdivisionDeveloperPackEvidence.test.ts` and `lotPricingLockRoute.test.ts`.
- **The stalled read's date filter is SQL:** `GET /api/permits/stalled` filters by status and date in its query, which a table-keyed database mock does not evaluate. Drill 2 asserts the read's shape and its as-of date; the stalled rule itself is drilled through the checklist read's `stalledCount`, which applies the same rule in code.
- **Not mutation-tested on the fenced files:** `server/ai/paxSupportResolver.ts` and `server/ai/supportAgent.ts` are fenced for this lane, so no mutation was applied to them. The `get_permit_gates_view` dispatch runs for real in drill 3, and its logic in `server/ai/subdivisionTools.ts` is mutation-tested (M15 to M20).

## Drill 1 — Money moment: "Pax says my plat fee is on file, but I never entered one" — PASS

Path: the real `POST /api/parcels/:id/permits` and `PATCH /api/permit-gates/:gateId` handlers from `registerPermitTrackerRoutes`, called through a capturing app. Clock pinned to 2026-12-19.

Observed:
- Instantiating the Williamson County template creates one checklist with 14 gates in sequence 1 to 14, every one `not_started`, with no fee and no expected-return date. The template carries gate labels only (S-F1), so no platform fee or county lead time reaches a gate.
- The fee the operator enters is recorded to the cent: $1,250.00 is written and returned as 125000¢.
- A negative fee and a fractional cent are each refused 422 naming `feeCents`, and nothing is written.

## Drill 2 — Stuck moment: "My preliminary plat has been at the county for weeks" — PASS

Path: the real checklist read (`GET /api/parcels/:id/permits`), gate update and stalled read (`GET /api/permits/stalled`).

Observed:
- Of six gates, only the one in review past the operator's own expected-return date (2026-11-15) counts as stalled. A submitted gate with no expected-return date is not stalled (the read withholds rather than assumes), nor is a gate in review due 2027-01-15, nor an approved gate whose old date has passed. Approved and skipped gates are the three counted as completed.
- Marking a gate submitted records the status and submission date and sets no expected-return date by itself.
- The stalled read answers as of 2026-12-19 with the count it lists.
- Refused, writing nothing: a gate status the tracker does not use (422 naming `status`); an unknown template ("Unknown template tx_travis_residential_subdivision_v1"); another account's parcel (404). Another account's gate is a 404 because the update matched nothing in this account.

## Drill 3 — "Pax told me X": "Pax said the county approved my plat" — PASS

Path: the real `executeSupportTool("get_permit_gates_view")` dispatch for org 197, over the mocked database.

Observed:
- Each gate comes back as recorded: an approved gate with its completion date, fee (125000¢) and reference number; a gate in review with its expected return (2026-11-15) and no fee. The read says "These are the operator's own records of each gate. AcreOS never files with a county; a gate marked submitted or approved reflects what the operator recorded, not a county confirmation." and states its coverage, which excludes anything filed with or held by the county.
- The county contact's name, email and phone are never shaped, even when recorded on the gate.
- A parcel with no checklist says so ("No permit checklist is recorded for this parcel — say so; never describe a permit status that is not recorded.") and reads no gates.
- "Lot 4" is refused as not a parcel id before anything is read; another account's parcel is refused ("No parcel with that id is in this account") and its checklists are never read.
- The read is on the resolver subset.
- Resolver leg (`developerSupportDrillsResolver.test.ts`): after reading `get_permit_gates_view`, a grounded reply ("the preliminary plat gate is recorded as in review, with an expected return of November 15, 2026, not approved … AcreOS never files with the county") auto-resolves; when the model escalates after the read, the ticket goes to a human.

## Drill 4 — Data-wrong: a developer's decisions are credited to the developer pack (DEV-DEF-1) — PASS

Path: the real `POST /api/subdivision/decide` and `POST /api/parcels/:id/pricing-rules/lock` handlers, with the decision kit and decision store captured.

Observed:
- On a developer org, the desk decision records under the `developer` pack with authority `org_member:subdivision_decide_developer`, engine `subdivision_feasibility`, the operator's review date (2027-03-01), and, with no screen run on file, one assumption saying the parcel was not screened.
- On a developer org, the pricing lock records its price decision under `developer` with authority `org_member:lot_pricing_lock_developer`, citing the parcel's feasibility scenario. This is the walk's DEV-DEF-1 cure, observed through its route.
- On a subdivider org, both record under `subdivider` with the subdivider authorities.
- A decision on a child lot is refused naming the parent ("Subdivision decisions are recorded on the parent parcel, not a child lot — record this decision on the parent."), and another account's parcel is a 404; nothing is recorded on either.

## Finding for the desk (no status claimed)

The 2026-12-01 walk found no developer-relevant Pax surface ("Pax leg: NOT EXERCISED"). On main today the subdivision read family exists on both the chat and support paths, with dispositions in the register: `get_permit_gates_view`, `get_subdivision_decision_view` and `get_lot_pricing_view`. Drill 3 runs one of them. No write tool exists (for example, recording a gate's status through Pax). Whether the read family meets `developer (c)` is the desk's call.

## Mutation table

Each mutation edits the product code the drills govern (never the test), runs both drill files, and is restored afterwards; the tracked tree was confirmed clean after the run. Result: **25 of 25 red.** First pass, recorded honestly: the first `npm run check` failed check:tests by one, a type error in the drill file (the support read was called with a user id where the ticket id goes). The call was corrected to the shape the earlier drill sets use, and the whole table was run again with the same result; the table is that second run.

| # | Mutation (product code, not the test) | File(s) | Result |
|---|---|---|---|
| M1 | a template seeds a platform fee on every gate | `server/routes-permit-tracker.ts` | RED, 1 failed |
| M2 | a negative fee accepted | `server/routes-permit-tracker.ts` | RED, 1 failed |
| M3 | a fractional cent accepted | `server/routes-permit-tracker.ts` | RED, 1 failed |
| M4 | the operator's fee not written | `server/routes-permit-tracker.ts` | RED, 1 failed |
| M5 | marking a gate submitted invents an expected-return date | `server/routes-permit-tracker.ts` | RED, 1 failed |
| M6 | a gate with no expected-return date assumed stalled | `server/routes-permit-tracker.ts` | RED, 1 failed |
| M7 | a future expected-return date counted as stalled | `server/routes-permit-tracker.ts` | RED, 1 failed |
| M8 | an approved gate counted as stalled | `server/routes-permit-tracker.ts` | RED, 1 failed |
| M9 | a skipped gate not counted as completed | `server/routes-permit-tracker.ts` | RED, 1 failed |
| M10 | the stalled read not dated today | `server/routes-permit-tracker.ts` | RED, 1 failed |
| M11 | an unknown template not refused | `server/routes-permit-tracker.ts` | RED, 1 failed |
| M12 | another account's parcel not refused on checklist create | `server/routes-permit-tracker.ts` | RED, 1 failed |
| M13 | another account's gate not refused | `server/routes-permit-tracker.ts` | RED, 1 failed |
| M14 | any gate status word accepted | `server/routes-permit-tracker.ts` | RED, 1 failed |
| M15 | the permit read drops 'AcreOS never files with a county' | `server/ai/subdivisionTools.ts` | RED, 1 failed |
| M16 | the permit read drops its coverage statement | `server/ai/subdivisionTools.ts` | RED, 1 failed |
| M17 | the permit read shapes the county contact | `server/ai/subdivisionTools.ts` | RED, 1 failed |
| M18 | a parcel with no checklist not said to have none | `server/ai/subdivisionTools.ts` | RED, 1 failed |
| M19 | a non-numeric parcel id read as a parcel | `server/ai/subdivisionTools.ts` | RED, 1 failed |
| M20 | another account's parcel not refused by the permit read | `server/ai/subdivisionTools.ts` | RED, 1 failed |
| M21 | a developer org's desk decision credited to subdivider | `server/routes-subdivision-decision.ts` | RED, 1 failed |
| M22 | a developer org's pricing lock credited to subdivider | `server/routes-lot-pricing.ts` | RED, 1 failed |
| M23 | a decision on a child lot accepted | `server/routes-subdivision-decision.ts` | RED, 1 failed |
| M24 | another account's parcel not refused on the desk | `server/routes-subdivision-decision.ts` | RED, 1 failed |
| M25 | an unscreened decision not said to be unscreened | `server/routes-subdivision-decision.ts` | RED, 1 failed |

## Battery (each run alone, all exit 0)

| Test file | Exit | Tests |
|---|---|---|
| `tests/unit/developerSupportDrills.test.ts` | 0 | 22 passed (22) |
| `tests/unit/developerSupportDrillsResolver.test.ts` | 0 | 2 passed (2) |
| `tests/unit/developerTodayCluster.test.ts` | 0 | 4 passed (4) |
| `tests/unit/permitChecklistReadRoute.test.ts` | 0 | 5 passed (5) |
| `tests/unit/permitTemplateFiguresRemoval.test.ts` | 0 | 4 passed (4) |
| `tests/unit/subdivisionDecisionRoute.test.ts` | 0 | 23 passed (23) |
| `tests/unit/subdivisionDeveloperPackEvidence.test.ts` | 0 | 6 passed (6) |
| `tests/unit/subdivisionDeskReadRoute.test.ts` | 0 | 18 passed (18) |
| `tests/unit/subdivisionDecisionOutcomeLoop.test.ts` | 0 | 6 passed (6) |
| `tests/unit/subdivisionCriticalPath.test.ts` | 0 | 27 passed (27) |
| `tests/unit/subdivisionEvents.test.ts` | 0 | 10 passed (10) |
| `tests/unit/lotPricingLockRoute.test.ts` | 0 | 10 passed (10) |
| `tests/unit/lotPricingDecision.test.ts` | 0 | 23 passed (23) |
| `tests/unit/lotPricing.test.ts` | 0 | 12 passed (12) |
| `tests/unit/strategyPackIsRecorded.test.ts` | 0 | 8 passed (8) |
| `tests/unit/verticalReadiness.test.ts` | 0 | 66 passed (66) |
| `tests/unit/sampleSeeder.test.ts` | 0 | 102 passed (102) |
| `tests/unit/paxSupportResolver.test.ts` | 0 | 3 passed (3) |
| `tests/unit/paxResolverCoverage.test.ts` | 0 | 12 passed (12) |
| `tests/unit/refusalsArePlainWords.test.ts` | 0 | 62 passed (62) |
| `tests/unit/nextMovesOneFilePerEntry.test.ts` | 0 | 3 passed (3) |

`npm run check`: exit 0 (check:tests PASS, 148 test type errors against a baseline of 148).
