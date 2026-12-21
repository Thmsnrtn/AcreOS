## 2026-12-21 — Pax reads its lead-score calibration by key (RW-P2 M-1)

**Lane:** cloud lane. **Draft PR**, never undrafted by me. Desk GO 7901123722 on plan 7900867665.

**What was wrong (D1).** `outcomeAnalyzer.runScoringCalibration` stores each org's lead-score calibration nightly in `agent_memory`: the score buckets with their actual and expected conversion rates. Both Pax prompt builders in `executive.ts` found it through `loadCalibrationContext`, which read the org's newest **three** `agent_memory` rows of any agent and any type, then took the first one typed `calibration`. Two things defeated that:
- the response-quality scorer in `executive.ts` inserts a row after every Pax answer that scores ≥9 or <7, so three such answers after the nightly run pushed the calibration out of the window;
- `price_accuracy_by_county` is also typed `calibration` but carries no `buckets`. The nightly jobs run under `Promise.allSettled`, so when it was written last it won the `find`, and the block came back empty.

So Pax routinely answered without the calibration it had learned. Proved red on main: main's window logic fails 2 of the 6 tests below.

**What changed.**
- New `server/services/pax/calibrationContext.ts` holds `loadLeadScoreCalibrationContext(orgId)`. It reads the one row by `organizationId` + `agentType = "pax"` + `key = LEAD_SCORE_CALIBRATION_KEY`. It validates each bucket's fields before formatting, keeps the existing 5-outcome floor per bucket, never throws, and logs a failed read.
- `executive.ts` removes the windowed function, and both prompt builders call the canonical reader.
- `outcomeAnalyzer` writes under the same exported constant, so writer and reader cannot drift apart.
- No schema change, no migration, no data movement, no client surface. The prompt text is byte-identical when the calibration is found.

**Proof.** `tests/unit/paxCalibrationReadByKey.realdb.test.ts` (6 tests, on a real database). The crowding rows are inserted with explicit, later `createdAt` values. The cases:
- control: with nothing newer, the calibration reaches the prompt;
- four newer quality patterns plus a newer `price_accuracy_by_county` row do not displace it;
- a bucket with fewer than 5 outcomes is left out;
- another org's calibration never reaches this org's prompt;
- a calibration stored under another agent type is not Pax's;
- a comment-stripped source pin: the writer imports the key, no literal is left, both prompt builders call the reader, and the windowed function is gone.

**Mutations: 6 of 6 red.**
- M0: main's window logic (2 red).
- M1: drop the key predicate.
- M2: drop the org predicate.
- M3: drop the agent-type predicate.
- M4: drop the sample floor.
- M5: the writer goes back to the literal key.

Each file was restored and confirmed with `cmp`.

**Not in this slice.** M-2 (one preference reader across `pax_memory` and `agent_memory`) follows as its own PR. M-3 (`paxMemoryTriggers`) is held with Tom. D3 (`recall_user_memory` keyed on `org.ownerId`) sits with Duet, which owns `supportAgent.ts`.

## Gates
- Neighbours: 29 files / 437 tests green.
- `npm run check`: the first run went red on two **stale-high** ratchets. Deleting the windowed reader removed one `as any` and two `: any` annotations. Both baselines were lowered by measurement: `as-any` 887 → 886 and `colon-any` 1216 → 1214.
- The stages after the ratchet then flagged reachability at 1194 > 1193: `MIN_BUCKET_SAMPLE` was exported but only used inside its own module. It is now module-private, and reachability is back to 1193.
- Every remaining stage after that passed (`tail_rc=0`).
- The check ran as three segments over one finished tree, not as a single run. The pre-commit hook ran on the commit.
