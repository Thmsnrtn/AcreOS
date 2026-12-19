# Parked verticals, bar (b): the six owed desks measure DECIDED and gradeable, pinned by name

Date: 2026-12-19. Lane: Duet engineering lane (parked verticals). Branch `claude/duet-parked-b-desks-decided-gradeable`, from main `9e8b74a`.

Targets ledger items `multifamily (b)`, `commercial (b)`, `short_term_rental (b)`, `mobile_home (b)`, `creative_finance (b)` and `agent_investor (b)` (Code evidence at DECIDED, gradeable). Evidence only; no ledger status is claimed. The desk grades.

## What the bar asks

From `docs/company/bar-scorecard-2026-12-07.md`: "`verticalReadiness` measures `decided`: a production surface, reachable from a customer surface, records a gradeable `decision_snapshot` citing a scenario from an engine that declares the vertical. No reliance on `FD1_CORE_ON_SURFACED_EVIDENCE`."

## What was measured at main 9e8b74a

Using the same measurement `tests/unit/verticalReadiness.test.ts` uses (`measureVerticalEvidence()` in `tests/support/verticalEvidence.ts`), run on main before any change:

| Vertical | Readiness | Gradeable | Credited through (engine rule) | Desk page that calls it | Engine (declares the vertical, predicts profit or total cost) |
|---|---|---|---|---|---|
| multifamily | decided | yes | `server/routes-multifamily-underwriting.ts` | `client/src/pages/multifamily/underwrite.tsx` | `multifamily_noi` |
| commercial | decided | yes | `server/routes-commercial-underwriting.ts` | `client/src/pages/commercial/underwrite.tsx` | `commercial_underwrite` |
| short_term_rental | decided | yes | `server/routes-str-underwriting.ts` | `client/src/pages/rentals/underwrite-str.tsx` | `str_acquisition` |
| mobile_home | decided | yes | `server/routes-mobile-home-underwriting.ts` | `client/src/pages/mobile-home/underwrite.tsx` | `mobile_home_acquisition` |
| creative_finance | decided | yes | `server/routes-creative-finance-decision.ts` | `client/src/pages/creative-finance/terms.tsx` | `creative_finance_terms` |
| agent_investor | decided | yes | `server/routes-agent-own-book-decision.ts` | `client/src/pages/agent-investor/own-book.tsx` | `agent_own_book_valuation` |

`FD1_CORE_ON_SURFACED_EVIDENCE` is empty on main (`tests/unit/verticalReadiness.test.ts:189`), so none of the six relies on it. No vertical has an ungradeable deciding route.

The ledger rows for these six are a transcription of the 2026-12-04 scorecard (`bar-ledger.json` basis). The last desks were wired on 2026-12-07 (creative finance and agent investor, per the comments in `verticalReadiness.test.ts`), after that transcription. Whether that meets (b) is the desk's call.

## What this PR adds

`tests/unit/parkedVerticalsDecidedGradeable.test.ts` (32 tests): for each of the six, by name, the vertical measures `decided`; it is credited through its own desk route by the engine rule (`engineDecidedBy`, not the legacy owner map); the desk page calls the desk's endpoint; the vertical is gradeable with no ungradeable route; and the desk cites an engine that declares the vertical, under the vertical's own pack, and predicts profit or total cost. Plus vacuity guards on the measurement itself.

Honest note on overlap: `verticalReadiness.test.ts` already goes red, through its universal rules, when one of these desks loses its review date (2 tests failed when multifamily's review date was dropped) or its client caller (3 tests failed when multifamily's desk page was unhooked). Both were run on this branch to check. What this file adds is one place that answers "(b) for this vertical" per ledger item, fails naming the vertical, and pins the credit to the specific desk file and engine. It is evidence for the desk to grade, not a new guard on a gap.

## Mutation table

Each mutation edits the product code (the desk route or its client page, never the test), runs the new file, and is restored afterwards; the tracked tree was confirmed clean after the run. Result: **18 of 18 red.**

| # | Mutation (product code, not the test) | File | Result |
|---|---|---|---|
| M1 | multifamily: the desk page no longer calls the desk's endpoint (unreachable) | `client/src/pages/multifamily/underwrite.tsx` | RED, 4 failed |
| M2 | multifamily: the desk drops the operator's review date (ungradeable) | `server/routes-multifamily-underwriting.ts` | RED, 1 failed |
| M3 | multifamily: the desk cites another vertical's engine (commercial_underwrite) | `server/routes-multifamily-underwriting.ts` | RED, 4 failed |
| M4 | commercial: the desk page no longer calls the desk's endpoint (unreachable) | `client/src/pages/commercial/underwrite.tsx` | RED, 4 failed |
| M5 | commercial: the desk drops the operator's review date (ungradeable) | `server/routes-commercial-underwriting.ts` | RED, 1 failed |
| M6 | commercial: the desk cites another vertical's engine (multifamily_noi) | `server/routes-commercial-underwriting.ts` | RED, 4 failed |
| M7 | short_term_rental: the desk page no longer calls the desk's endpoint (unreachable) | `client/src/pages/rentals/underwrite-str.tsx` | RED, 4 failed |
| M8 | short_term_rental: the desk drops the operator's review date (ungradeable) | `server/routes-str-underwriting.ts` | RED, 1 failed |
| M9 | short_term_rental: the desk cites another vertical's engine (mobile_home_acquisition) | `server/routes-str-underwriting.ts` | RED, 4 failed |
| M10 | mobile_home: the desk page no longer calls the desk's endpoint (unreachable) | `client/src/pages/mobile-home/underwrite.tsx` | RED, 4 failed |
| M11 | mobile_home: the desk drops the operator's review date (ungradeable) | `server/routes-mobile-home-underwriting.ts` | RED, 1 failed |
| M12 | mobile_home: the desk cites another vertical's engine (str_acquisition) | `server/routes-mobile-home-underwriting.ts` | RED, 4 failed |
| M13 | creative_finance: the desk page no longer calls the desk's endpoint (unreachable) | `client/src/pages/creative-finance/terms.tsx` | RED, 4 failed |
| M14 | creative_finance: the desk drops the operator's review date (ungradeable) | `server/routes-creative-finance-decision.ts` | RED, 1 failed |
| M15 | creative_finance: the desk cites another vertical's engine (agent_own_book_valuation) | `server/routes-creative-finance-decision.ts` | RED, 4 failed |
| M16 | agent_investor: the desk page no longer calls the desk's endpoint (unreachable) | `client/src/pages/agent-investor/own-book.tsx` | RED, 4 failed |
| M17 | agent_investor: the desk drops the operator's review date (ungradeable) | `server/routes-agent-own-book-decision.ts` | RED, 1 failed |
| M18 | agent_investor: the desk cites another vertical's engine (creative_finance_terms) | `server/routes-agent-own-book-decision.ts` | RED, 4 failed |

## Battery (each run alone, all exit 0)

Each file run alone with `npx vitest run`, one at a time:

| Test file | Exit | Tests |
|---|---|---|
| `tests/unit/parkedVerticalsDecidedGradeable.test.ts` | 0 | 32 passed (32) |
| `tests/unit/verticalReadiness.test.ts` | 0 | 66 passed (66) |
| `tests/unit/evidenceLadder.test.ts` | 0 | 9 passed (9) |
| `tests/unit/repoSweepsDeclareTheirBudget.test.ts` | 0 | 7 passed (7) |
| `tests/unit/nextMovesOneFilePerEntry.test.ts` | 0 | 3 passed (3) |
| `tests/unit/multifamilyUnderwritingRoute.test.ts` | 0 | 22 passed (22) |
| `tests/unit/commercialUnderwritingRoute.test.ts` | 0 | 14 passed (14) |
| `tests/unit/strUnderwritingRoute.test.ts` | 0 | 22 passed (22) |
| `tests/unit/mobileHomeUnderwritingRoute.test.ts` | 0 | 31 passed (31) |
| `tests/unit/creativeFinanceDecisionRoute.test.ts` | 0 | 23 passed (23) |
| `tests/unit/agentOwnBookDecisionRoute.test.ts` | 0 | 14 passed (14) |
| `tests/unit/creativeFinanceTermsEngine.test.ts` | 0 | 32 passed (32) |
| `tests/unit/agentOwnBookValuationEngine.test.ts` | 0 | 23 passed (23) |

## `npm run check`

Run alone on the branch, output redirected to a file and the exit code read with `echo $?`: **exit 0**. `check:tests` reported `PASS — 148 test type errors (baseline 148)`; no ratchet baseline changed.
