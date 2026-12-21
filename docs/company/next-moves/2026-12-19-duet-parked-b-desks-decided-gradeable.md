## 2026-12-19 — Parked verticals bar (b): six desks pinned as DECIDED and gradeable; (a) blocked on staging walks (Duet engineering lane)

**Done (draft PR, branch `claude/duet-parked-b-desks-decided-gradeable`):**
- Targets `multifamily (b)`, `commercial (b)`, `short_term_rental (b)`, `mobile_home (b)`, `creative_finance (b)` and `agent_investor (b)`. Evidence only; no status change is claimed. The desk grades.
- `tests/unit/parkedVerticalsDecidedGradeable.test.ts` pins each of the six by name, through the `verticalReadiness` measurement: `decided`, credited through its own desk route by the engine rule, reachable from its desk page, gradeable, citing an engine that declares it. 18 of 18 product-code mutations red.
- Record: `docs/evidence/2026-12-19/parked-b-desks-decided-gradeable.md`, with the measurement at main `9e8b74a` and an honest note that `verticalReadiness.test.ts` already catches these regressions through its universal rules.
- No product code changed. No fenced file, core-vertical file or ledger file was edited.

**BLOCKED, bar (a) Journey proof, all four parked verticals still owed:**
- `multifamily (a)`: BLOCKED: needs a staging re-walk of Leg 5 (the desk, landed 2026-12-02) and Leg 8 (outcome, after its review date) on org 160, per `bar-scorecard-2026-12-07.md`. This lane has no staging access. / Unblocked by an operator staging walk with the harness CLI, then the calendar for Leg 8.
- `mobile_home (a)`: BLOCKED: needs a staging re-walk of Legs 11 and 13 (and 1 and 6) on org 190. / Same unblock.
- `creative_finance (a)`: BLOCKED: needs the desk, outcome and near-balloon legs walked on staging on an existing org. The code half the scorecard asked for (desk wiring) is on main since 2026-12-07. / Same unblock.
- `hybrid (a)`: BLOCKED: needs a green staging re-walk on an existing hybrid org (fresh registry-only orgs are refused). The one code blocker the 2026-12-01 re-walk named, H-DEF-4's Finance half, is already cured on main: `server/routes-finance.ts` adds the acquired book to `/api/finance/portfolio-summary` and `/api/finance/delinquency` (lines 1188 to 1219 and 1310 to 1334). / Same unblock.
- None of the four parked verticals has a walk spec in `tests/journey/specs/` (only the core five do), so the walks have to be operator walks like the 2026-12-01 ones.

**Next:** the (c) and (e) queues are exhausted or blocked (every (e) set is open or merged; new Pax tools are blocked on the fenced files), (a) is blocked and (b) is in this PR. The lane moves to the fallback: ratchet reductions and the built-but-unwired hunt inside parked-vertical code.
