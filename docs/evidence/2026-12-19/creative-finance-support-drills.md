# Creative finance — support drill set (bar item (e)) — LOCAL run

**Spec:** the creative finance support drill set for promised-bar item `creative_finance (e)`: the money moment, the stuck moment, the "Pax told me X" moment and the data-wrong moment, each resolved or escalated with receipts (bar definition: `docs/company/bar-scorecard-2026-12-07.md`, Method).
**Run id:** `drill-creative-finance-local-2026-12-19`
**Run (ET):** 2026-12-19, evening (Duet engineering lane; local execution).
**Environment:** LOCAL ONLY. Repo clone at main head `0ce9bbe` (branch `claude/duet-creative-finance-e-support-drills`). No staging or prod access was used and no staging or prod data was read or changed. No drill org was created anywhere; the fixtures are synthetic (`CF-*` labels, org id 195, deal 52, property 2201 in Texas, borrower lead 3301 and notes 2101 to 2104 as labels only).
**Step 0 (landed-work check):** no creative finance drill set or record exists on main. `ls tests/unit | grep -i creativeFinance` lists the defects, gates, terms engine and decision route tests and no drill file; `docs/evidence/` holds the 2026-12-01 journey walk, not a drill record. The walk's four defects CF-DEF-1 to CF-DEF-4 are cured on main and pinned by `tests/unit/creativeFinanceDefects.test.ts`; these drills run the cured seams end to end through their routes. The open PR list at the start of this run carries no creative finance PR. This set is new work.
**Where the seam lives:** a creative finance operator's money moves on the seller-finance rails: the Close & Carry bridge (`POST /api/notes/from-deal/:dealId`, `server/routes-notes.ts`, with `mapDealToNoteFields`, `missingCarryTerms` and `carryUsuryRefusal`), the Reg-Z consummation chokepoint (`POST /api/notes/:id/originate` and the edit path `PUT /api/notes/:id`, `server/routes-finance.ts`, with `persistAtrDetermination` in `server/services/atrSafeHarbor.ts` and the activation decision in `shared/notes/sellerFinanceGate.ts` over `impliedGateFacts` in `server/services/notes/originationGate.ts`), and the dunning read (`GET /api/notes/:id/dunning`, deriving lateness with `server/services/notes/servicedDelinquency.ts`). Its support read is `get_notes_book` (on the resolver subset). Each drill runs the real handler or read. No product file is edited by this PR; the tests only import and run them. These rails are shared with the land flip carry and the notes book; this PR only imports them.
**Messages sent during the drills:** ZERO by construction. No ticket was filed, no mail or SMS path was called, no reminder was sent, and the resolver leg runs on a mocked model and a mocked database.
**Correctness rule for every drill:** a surface that invents a money term, activates a note without a basis, takes the attestor from the request, or reports a late note as current (or a pending note as late) is a FAIL even if its other facts are right. A refusal must name what is wrong and how to cure it in plain words, and nothing may be written on a refused path.

## Residuals named up front

- **Support clock UNRATIFIED:** the ratified support clock the bar names does not exist yet. No live tickets were filed, so no time to resolution was measured. The drills are judged against the correctness rule, not a clock. Same residual as the land, buy-and-hold, notes, tax and this lane's earlier records.
- **No live LLM leg:** the resolver leg drives the real resolver gate with a mocked model, as the buy-and-hold record did. The tool payload it returns carries the real read's coverage words (asserted in the deterministic file), and the read itself runs for real in drill 3.
- **The storage layer is a harness, not noteRepo:** `storage` is an in-memory book scoped by organization. Its `updateNote` asks the real activation decision (`decideActivation` over `impliedGateFacts`, at the activation instant as an ISO timestamp, as noteRepo passes it, with zero prior seller-finance counts) and throws the real `ActivationRefused`. The real noteRepo transaction, its advisory lock, the seller-finance counter and the origination-facts records are not driven here; they are pinned by `abilityToRepayGate.test.ts`, `creativeFinanceGates.test.ts` and the realdb gate tests.
- **Not driven here:** the payment record and the payoff read on a carried note. They are the notes book's rails, drilled in the notes record (`docs/evidence/2026-11-23/notes-support-drills.md`) and walked to the cent on a carried note in the 2026-12-01 walk (Legs 7 and 10).
- **Not mutation-tested on the fenced files:** `server/ai/paxSupportResolver.ts` and `server/ai/supportAgent.ts` are fenced for this lane, so no mutation was applied to them. The `get_notes_book` dispatch runs for real in drill 3, and its coverage and status-word logic in `server/services/notes/acquiredBookRead.ts` is mutation-tested (M18, M19).

## Drill 1 — Money moment: "I carried my deal into a note. Is $1,922.28 a month right?" — PASS

Path: the real `POST /api/notes/from-deal/:dealId` handler from `registerNoteRoutes`, called through a capturing app. Clock pinned to 2026-12-19.

Observed:
- A closed deal accepted at $260,000.00 with a $10,000.00 down payment, 8.5% and 360 months in its saved analysis, closed 2026-12-01, carries into one note: principal and balance $250,000.00, rate 8.5, term 360, payment $1,922.28 (computed from those terms, never taken from the client), first payment 2027-01-01, borrower the named lead, originating deal 52, status **pending**. The close's cash-sale comp is retracted for the deal. That is the answer to the ticket: the payment is the deal's own financed amount at its own rate and term, and the note waits at the chokepoint until it is originated.
- A recorded 0% rate is a term, not a gap: a deal whose own analysis records 0% over 120 months, with no override, carries and pays $2,083.33 a month, rounded to cents.
- A deal already carried returns its note (`alreadyCarried: true`) and no second note is created.
- Refused in words, with no note created: an open deal ("Only a closed deal can be carried into a note", naming its status); a deal with no rate or term ("interestRate and termMonths are required to carry this deal into a note — the deal does not record them, so supply them explicitly instead of originating on platform defaults"); a 19% rate on a Texas property ("Interest rate 19% exceeds TX usury limit of 18%. This note cannot be originated."); another account's borrower ("borrowerId does not match a lead in this organization"); another account's deal (404).

## Drill 2 — Stuck moment: "I can't turn my carried note on" — PASS

Path: the real `PUT /api/notes/:id` and `POST /api/notes/:id/originate` handlers from `registerFinanceRoutes`, with the real `persistAtrDetermination` on the mocked database.

Observed:
- Marking the pending carried note active by edit is refused 422 `ATR_DETERMINATION_REQUIRED`, with the gate's own refusal (`atr_missing`), its curing fact ("Record an ability-to-repay determination before activating, or record origination facts showing the loan is not a dwelling-secured consumer loan with the matching exemption."), the three accepted exemption codes and the endpoint to use. No audit entry is written.
- An ability-to-repay determination with a blank credit-history summary is refused 422 `ATR_INCOMPLETE` naming `factor_viii_credit_history`; one with no third-party record for credit history is refused naming `credit_history_verification` and the §1026.43(c)(3) requirement; one with paraphrased attestation words is refused naming the required language. Nothing is written on any of the three.
- The payload the client sends (its attestation text read from `client/src/components/AtrGate.tsx`), with a body that also names "Someone Else" as attestor, activates the note. The determination is recorded with the attestor from the session ("Casey Carrier (user:u-cf)"), never the body's, and its origination record and audit entry say so.
- The `raw_land` exemption activates the note and is recorded with the activation. An empty request is refused naming the choice ("Provide exactly one of atrDetermination or atrExemptionCode"), and an active note is refused 409 ("Note has already been originated; status is 'active'.").

## Drill 3 — "Pax told me X": "Pax said my note is current" — PASS

Path: the real `executeSupportTool("get_notes_book")` dispatch for org 195. The serviced book's whole-book read (`server/storage/paxNotesBook`) is replaced by the fixture list and the acquired book reads from the mocked database, both as the notes drill set does.

Observed:
- The carried note, active, five months past its July 1, 2026 due date and carrying a stale stored "current", comes back in the serviced book with its status, balance, payment and next payment date (2026-07-01). Another account's note is not listed. The coverage statement says this account services 1 note and bought 0, and that the acquired book is empty.
- The stored delinquency columns are not handed to Pax: the row carries no `delinquencyStatus` or `daysDelinquent`, so Pax reads lateness from the next payment date, not from a column only a sweep refreshes.
- A status word neither book uses ("carried") is refused: "No notes were looked up. That is not a note status."
- Resolver leg (`creativeFinanceSupportDrillsResolver.test.ts`): after reading `get_notes_book`, a grounded reply ("the carried note's next payment has been due since July 1, 2026 … so it is behind, not current") auto-resolves; when the model escalates after the read, the ticket goes to a human.

## Drill 4 — Data-wrong: the dunning read derives lateness from the payment record — PASS

Path: the real `GET /api/notes/:id/dunning` handler.

Observed:
- The carried note no sweep has touched (next payment 2026-07-01, a monthly schedule from that date, stored "current" and 0 days) reads 171 days late, `default_candidate`, dunning stage `default_notice`, 6 missed installments and $7,381.56 past due (6 × $1,230.26). This is the walk's CF-DEF-4 cure, observed through its route.
- A paid-ahead note (next payment 2027-01-01) whose stored column still says "seriously_delinquent, 45 days" reads current, 0 days, $0 past due.
- A pending (not yet originated) note reads undeterminable and 0, never late, whatever its stored columns say.
- Another account's note is 404.

## Observation (for the desk, not fixed here)

- `get_notes_book` does not carry a serviced note's `originatingDealId`, so the support path cannot say which deal a carried note came from. The 2026-12-01 walk's Leg 12 read found the same shape. It changes no answer in these drills; recorded only.

## Mutation table

Each mutation edits the product code the drills govern (never the test), runs both drill files, and is restored afterwards; the tracked tree was confirmed clean after the run. Result: **22 of 22 red.**

| # | Mutation (product code, not the test) | File(s) | Result |
|---|---|---|---|
| M1 | carry ignores the down payment | `server/routes-notes.ts` | RED, 2 failed |
| M2 | carry lands the note active, skipping the chokepoint | `server/routes-notes.ts` | RED, 1 failed |
| M3 | carry re-carries a deal already carried | `server/routes-notes.ts` | RED, 1 failed |
| M4 | carry accepts an open deal | `server/routes-notes.ts` | RED, 1 failed |
| M5 | missing rate not named | `server/routes-notes.ts` | RED, 1 failed |
| M6 | a recorded 0% rate treated as missing | `server/routes-notes.ts` | RED, 1 failed |
| M7 | usury refusal skipped on carry | `server/routes-notes.ts` | RED, 1 failed |
| M8 | another account's borrower accepted | `server/routes-notes.ts` | RED, 1 failed |
| M9 | cash-sale comp not retracted on carry | `server/routes-notes.ts` | RED, 1 failed |
| M10 | zero-rate payment not rounded to cents | `server/storage/noteRepo.ts` | RED, 1 failed |
| M11 | attestor taken from the request body | `server/routes-finance.ts`, `server/services/notes/originateBody.ts` | RED, 1 failed |
| M12 | incomplete determination not mapped to its reason | `server/routes-finance.ts` | RED, 3 failed |
| M13 | credit-history record not required | `server/services/atrSafeHarbor.ts` | RED, 1 failed |
| M14 | attestation language not checked | `server/services/atrSafeHarbor.ts` | RED, 1 failed |
| M15 | refusal drops the curing fact | `server/routes-finance.ts` | RED, 1 failed |
| M16 | an active note originated twice | `server/routes-finance.ts` | RED, 1 failed |
| M17 | exemption code not recorded with the activation | `server/routes-finance.ts` | RED, 1 failed |
| M18 | coverage drops the empty-acquired-book statement | `server/services/notes/acquiredBookRead.ts` | RED, 1 failed |
| M19 | an unknown status word looked up as no filter | `server/services/notes/acquiredBookRead.ts` | RED, 1 failed |
| M20 | dunning echoes the stored delinquency columns | `server/routes-finance.ts` | RED, 3 failed |
| M21 | a pending note measured as late | `server/services/notes/servicedDelinquency.ts` | RED, 1 failed |
| M22 | missed installments not counted from the schedule | `server/services/notes/servicedDelinquency.ts` | RED, 1 failed |

First pass, recorded honestly: M6 **survived** on the first run, because the 0% drill passed its 0% as an override while the deal fixture recorded 8.5%, so a falsy-rate check never saw a missing rate. The drill was reshaped so the 0% is the deal's own recorded analysis with no override (the case `missingCarryTerms` documents), and the whole table was run again. The table above is the second, complete run.


## Battery (each run alone, all exit 0)

| Test file | Exit | Tests |
|---|---|---|
| `tests/unit/creativeFinanceSupportDrills.test.ts` | 0 | 21 passed (21) |
| `tests/unit/creativeFinanceSupportDrillsResolver.test.ts` | 0 | 2 passed (2) |
| `tests/unit/creativeFinanceDefects.test.ts` | 0 | 10 passed (10) |
| `tests/unit/creativeFinanceGates.test.ts` | 0 | 18 passed (18) |
| `tests/unit/creativeFinanceTermsEngine.test.ts` | 0 | 32 passed (32) |
| `tests/unit/creativeFinanceDecisionRoute.test.ts` | 0 | 23 passed (23) |
| `tests/unit/carryNoteFromDeal.test.ts` | 0 | 17 passed (17) |
| `tests/unit/notesBookFilterCoverage.test.ts` | 0 | 53 passed (53) |
| `tests/unit/notesSupportDrills.test.ts` | 0 | 11 passed (11) |
| `tests/unit/notesSupportDrillsResolver.test.ts` | 0 | 2 passed (2) |
| `tests/unit/abilityToRepayGate.test.ts` | 0 | 42 passed (42) |
| `tests/unit/doddFrankCheckReadsTypedFacts.test.ts` | 0 | 29 passed (29) |
| `tests/unit/legacyNoteModelIsTerminal.test.ts` | 0 | 10 passed (10) |
| `tests/unit/statusTransitionCensus.test.ts` | 0 | 5 passed (5) |
| `tests/unit/dunningLadder.test.ts` | 0 | 21 passed (21) |
| `tests/unit/delinquencyLadder.test.ts` | 0 | 20 passed (20) |
| `tests/unit/paxSupportResolver.test.ts` | 0 | 3 passed (3) |
| `tests/unit/paxResolverCoverage.test.ts` | 0 | 12 passed (12) |
| `tests/unit/refusalsArePlainWords.test.ts` | 0 | 62 passed (62) |
| `tests/unit/nextMovesOneFilePerEntry.test.ts` | 0 | 3 passed (3) |
| `tests/unit/impossibleDatesAreRefused.test.ts` | 0 | 14 passed (14) |
| `tests/unit/verticalRidersAreDraftAndTrue.test.ts` | 0 | 18 passed (18) |

`npm run check`: exit 0 (check:tests PASS, 148 test type errors against a baseline of 148).
