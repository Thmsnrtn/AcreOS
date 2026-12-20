# Agent-Investor — support drill set (bar item (e)) — LOCAL run

**Spec:** the agent-investor support drill set for promised-bar item `agent_investor (e)`: the money moment, the stuck moment, the "Pax told me X" moment and the data-wrong moment, each resolved or escalated with receipts (bar definition: `docs/company/bar-scorecard-2026-12-07.md`, Method).
**Run id:** `drill-agent-investor-local-2026-12-19`
**Run (ET):** 2026-12-19, night (Duet engineering lane; local execution).
**Environment:** LOCAL ONLY. Repo clone at main head `9e8b74a` (branch `claude/duet-agent-investor-e-support-drills`). No staging or prod access was used and no staging or prod data was read or changed. No drill org was created anywhere; the fixtures are synthetic (`AI-*` labels, org id 198, team members 1411 to 1413 and deal 1601 as labels only).
**Step 0 (landed-work check):** no agent-investor drill set or record exists on main. `ls tests/unit | grep -i agentInvestor` lists the commission routes, scope and wedge tests and no drill file; `docs/evidence/` holds the 2026-12-01 agent-investor journey walk, not a drill record. The open PR list at the start of this run carries no agent-investor, commission or deal-close PR. This set is new work.
**Where the seam lives:** an agent-investor operator's money is the commission the deal-close seam records (`maybeRecordDealCommissionOnClose` in `server/routes-deals.ts`, shared by the PUT, Kanban stage and swipe advance paths since AI-DEF-1), priced by the real commission service (`server/services/commissionService.ts`, sealed store in `organization_integrations`) under the org's own saved rates and split (`PUT /api/commissions/config`, `PUT /api/commissions/split/config`), paid against through `POST /api/commissions/:id/pay` and read back through `GET /api/commissions/summaries` (all in `server/routes-organization.ts`). Its support read is `get_commission_summary_view` (`server/ai/commissionTools.ts`, on the resolver subset). Each drill runs the real handler, service or read. No product file is edited by this PR; the tests only import and run them.
**Messages sent during the drills:** ZERO by construction. No ticket was filed, no mail or SMS path was called, the close tail's webhook, telemetry and referral effects are stubbed, and the resolver leg runs on a mocked model and a mocked database.
**Correctness rule for every drill:** a surface that records a commission the operator never set rates for, records one on an own-book deal, prices it off anything but the accepted amount and the saved rate, invents an agent net with no saved split, loses a payment, or tells the operator commissions are not tracked is a FAIL even if its other facts are right. A refusal must name what is wrong, and nothing may be written on a refused path.

## Residuals named up front

- **Support clock UNRATIFIED:** the ratified support clock the bar names does not exist yet. No live tickets were filed, so no time to resolution was measured. The drills are judged against the correctness rule, not a clock. Same residual as the earlier records in this lane.
- **No live LLM leg:** the resolver leg drives the real resolver gate with a mocked model, as the buy-and-hold record did. The tool payload it returns is the real read's output for drill 3's fixture (coverage words verbatim), and the read itself runs for real in drill 3.
- **The store is a mock that keeps rows by provider:** the commission service seals and reads its blobs for real; the mocked `db` keeps the `organization_integrations` row per provider, so what the close seam writes is what the summary and the Pax read decode. The real row-level SQL is not evaluated.
- **The close seam is fire-and-forget by design:** the drills let its async body settle before asserting (the `dealStageCloseCommission.test.ts` pattern). A commission failure never fails the close.
- **Not mutation-tested on the fenced files:** `server/ai/paxSupportResolver.ts` and `server/ai/supportAgent.ts` are fenced for this lane, so no mutation was applied to them. The `get_commission_summary_view` dispatch runs for real in drill 3, and its logic in `server/ai/commissionTools.ts` is mutation-tested (M17 to M21).

## Drill 1 — Money moment: "My deal closed on the board and no commission shows" — PASS

Path: the real `PUT /api/commissions/config` and `PUT /api/commissions/split/config`, the real `PATCH /api/deals/:id/stage` and `POST /api/deals/:id/advance-stage`, the real commission service and `GET /api/commissions/summaries`. Clock pinned to 2026-12-19.

Observed:
- With the org's own rates (3%) and split (70% agent, 6% franchise, $495 transaction fee) saved through the real routes, dragging the deal to Closed records one commission, and the summary reads back the walk's figures to the cent: sale 32,000,000¢ on the $320,000 accepted amount, gross 960000¢, franchise 57600¢, transaction fee 49500¢, agent net 582180¢, status owed, closed 2026-12-19.
- Swiping the deal forward from escrow records the same commission. With no split saved, no net is recorded.
- A rate above 100% (422 naming `commissionRate`) and an agent split above 100% (422 naming `agentSplitBps`) are refused, and nothing is saved.

## Drill 2 — Stuck moment: "I paid Avery, but it still says owed" — PASS

Path: the real `POST /api/commissions/:id/pay`, the summary and the statement.

Observed:
- A $3,000 payment marks the record partial; what is outstanding drops to 660000¢. Paying the remaining $6,600 marks it paid with nothing outstanding.
- A zero, negative or fractional payment is refused 422 naming `paidCents`, and the stored records are unchanged.
- With no rates saved, the close still succeeds and nothing is recorded: no record, no tier, and the statement says the rates are not configured.

## Drill 3 — "Pax told me X": "Pax said commissions aren't tracked" (AI-DEF-3) — PASS

Path: the real `executeSupportTool("get_commission_summary_view")` dispatch for org 198, over the commission the real close seam recorded.

Observed:
- The read returns the recorded commission in exact dollars and cents ($9,600.00 owed, $0.00 paid, $9,600.00 outstanding, $5,821.80 agent net, on $320,000.00) with the deal, the agent and the close date, and its coverage says a commission is a record of what is owed under the saved rates and that AcreOS holds and moves no money.
- With rates saved and no split, it reports no agent net rather than a guess.
- With no rates saved, it says so and reports no figure; with rates saved and nothing closed, it says nothing is recorded for 2026.
- A year it cannot read is refused in plain words. The read is on the resolver subset.
- Resolver leg (`agentInvestorSupportDrillsResolver.test.ts`): after reading `get_commission_summary_view`, a grounded reply ("Avery's commission is recorded as $9,600.00 owed … AcreOS moves no money") auto-resolves; when the model escalates after the read, the ticket goes to a human.

## Drill 4 — Data-wrong: an own-book or mis-tagged deal never becomes a commission — PASS

Path: the real close paths, `PUT /api/deals/:id/assignment` and `PUT /api/deals/:id`.

Observed:
- An own-book close records no commission.
- A book tag the close seam does not understand is refused: the assignment route's schema refuses it naming `dealBook` (422), and the general deal edit refuses it in the seam's own words (400, "dealBook must be 'client', 'own_investment', or null …"). Nothing is written.
- An assignee from another account, or one no longer active, is refused ("assignedTo must be the id of an active team member of this organization"); an active member of this account is accepted.
- A deal closed on the Kanban path, dragged to Closed again (the stage rule allows closed to closed, so only the seam's own transition gate stands in the way) and then re-saved as closed on the form carries exactly one record: one write to the commission store, $9,600.00 owed once.

## Observations for the desk (from reading the code, not drilled, no status claimed)

- Paying a commission id that is not in this account's records reaches `recordCommissionPayment`, which throws, and the route answers through `Errors.internal` (an internal error) rather than a not-found.
- A payment larger than what is outstanding is accepted: the record is marked paid and the summary's outstanding goes below zero. The payment schema checks only that the amount is a positive whole number of cents.

Neither is changed here. Both are candidates for a small product fix the desk may want.

## Mutation table

Each mutation edits the product code the drills govern (never the test), runs both drill files, and is restored afterwards; the tracked tree was confirmed clean after the run. Result: **21 of 21 red.**

First pass, recorded honestly: M3 (the seam's transition gate removed) survived on the first run. The double-close drill re-closed the deal only through the deal form, which carries its own outer guard, so the seam's gate was never reached. The Kanban path allows closed to closed, so the drill now also drags the closed deal to Closed again. The whole table was run again; the table below is that second, complete run.

| # | Mutation (product code, not the test) | File(s) | Result |
|---|---|---|---|
| M1 | an own-book close records a commission | `server/routes-deals.ts` | RED, 1 failed |
| M2 | with no rates saved, a close records at a default rate | `server/routes-deals.ts`, `server/services/commissionService.ts` | RED, 1 failed |
| M3 | a deal already closed re-fires the close seam | `server/routes-deals.ts` | RED, 1 failed |
| M4 | the accepted amount priced as cents, not dollars | `server/routes-deals.ts` | RED, 7 failed |
| M5 | the swipe path (advance-stage) skips the close seam | `server/routes-deals.ts` | RED, 1 failed |
| M6 | the Kanban path (PATCH stage) skips the close seam | `server/routes-deals.ts` | RED, 7 failed |
| M7 | an assignee outside this account accepted | `server/routes-deals.ts` | RED, 1 failed |
| M8 | a book tag the close seam does not understand accepted | `server/routes-deals.ts` | RED, 1 failed |
| M9 | the tier rate applied off by a factor of ten | `server/services/commissionService.ts` | RED, 7 failed |
| M10 | the saved split not applied at close | `server/services/commissionService.ts` | RED, 2 failed |
| M11 | paying the full amount leaves the record partial | `server/services/commissionService.ts` | RED, 1 failed |
| M12 | a partial payment leaves the record owed | `server/services/commissionService.ts` | RED, 1 failed |
| M13 | what is outstanding ignores payments | `server/services/commissionService.ts` | RED, 2 failed |
| M14 | a zero or negative payment accepted | `server/routes-organization.ts` | RED, 1 failed |
| M15 | a rate above 100% accepted | `server/routes-organization.ts` | RED, 1 failed |
| M16 | an agent split above 100% accepted | `server/routes-organization.ts` | RED, 1 failed |
| M17 | the Pax read drops 'AcreOS holds and moves no money' | `server/ai/commissionTools.ts` | RED, 1 failed |
| M18 | the Pax read does not say when no rates are saved | `server/ai/commissionTools.ts` | RED, 1 failed |
| M19 | the Pax read reports an agent net with no split saved | `server/ai/commissionTools.ts` | RED, 1 failed |
| M20 | the Pax read accepts a year it cannot read | `server/ai/commissionTools.ts` | RED, 1 failed |
| M21 | the Pax read rounds to whole dollars | `server/ai/commissionTools.ts` | RED, 2 failed |

## Battery (each run alone, all exit 0)

Each file run alone with `npx vitest run`, one at a time:

| Test file | Exit | Tests |
|---|---|---|
| `tests/unit/agentInvestorSupportDrills.test.ts` | 0 | 18 passed (18) |
| `tests/unit/agentInvestorSupportDrillsResolver.test.ts` | 0 | 2 passed (2) |
| `tests/unit/agentInvestorCommissionRoutes.test.ts` | 0 | 8 passed (8) |
| `tests/unit/agentInvestorCommissionScope.test.ts` | 0 | 9 passed (9) |
| `tests/unit/agentInvestorCommissionWedge.test.ts` | 0 | 14 passed (14) |
| `tests/unit/agentOwnBookDecisionRoute.test.ts` | 0 | 14 passed (14) |
| `tests/unit/agentOwnBookValuationEngine.test.ts` | 0 | 23 passed (23) |
| `tests/unit/commissionForecast.test.ts` | 0 | 7 passed (7) |
| `tests/unit/commissionSampleClear.test.ts` | 0 | 4 passed (4) |
| `tests/unit/commissionService.test.ts` | 0 | 23 passed (23) |
| `tests/unit/commissionSplit.test.ts` | 0 | 10 passed (10) |
| `tests/unit/dealStageCloseCommission.test.ts` | 0 | 7 passed (7) |
| `tests/unit/paxCommissionSummary.test.ts` | 0 | 11 passed (11) |
| `tests/unit/paxSupportResolver.test.ts` | 0 | 3 passed (3) |
| `tests/unit/paxResolverCoverage.test.ts` | 0 | 12 passed (12) |
| `tests/unit/refusalsArePlainWords.test.ts` | 0 | 62 passed (62) |
| `tests/unit/nextMovesOneFilePerEntry.test.ts` | 0 | 3 passed (3) |
| `tests/unit/verticalReadiness.test.ts` | 0 | 66 passed (66) |

## `npm run check`

Exit 0 on this branch (check:tests PASS, 148 test type errors against a baseline of 148).
