## 2026-12-21 — An owed credit refund is retried until it is written, and never ages out as stale

**Lane:** cloud lane. **Branch:** `claude/owed-refunds-retried-*`. **Draft PR**, never undrafted by me.

This closes the follow-up named in `2026-12-20-refund-failure-is-raised.md`: *"Nothing re-runs a raised refund automatically… A reconciliation job that re-tries open `credit_pool_refund_failed` findings would close the loop with no person involved."*

## What was wrong

`refundPoolDebit` tries a refund twice. If both fail, it raises the refund through the alert spine, which records a domain-audit finding with the refund's keys. Nothing ever re-ran that refund.

Worse, the daily domain-audit job ends with `staleFindings(7)`. That sweep moves every `open` finding not seen for seven days to `stale`, and `stale` is outside `ACTIVE_FINDING_STATUSES`. So a refund lost to a transient database error stayed charged to the customer, and a week later it dropped out of every "needs attention" view.

## What changed

**New `server/services/owedRefundRetry.ts` (`retryOwedRefunds`).** It reads up to 200 owed-refund findings, oldest first, with status open, acknowledged or stale. It re-runs each refund through `refundPoolDebit` with the same keys. The refund is idempotent (its own refundKey, on-conflict-do-nothing, capped by an advisory-locked sum), so a re-run writes it at most once.

| Outcome | What happens to the finding |
|---|---|
| `refunded` | Resolved. |
| `failed` | `refundPoolDebit` has already re-raised it. That re-opens the finding and bumps its last-seen time, so the stale sweep never ages out money that is still owed. |
| `nothing_to_refund` | Acknowledged, not resolved. The ledger says nothing more is owed: either the original is already covered or the original no longer exists. Telling those two apart is a person's call. Acknowledged findings stay in the founder's active list, and the stale sweep never touches them. |
| Metadata that is not a refund | Counted and left exactly as it is. Nothing is guessed. |

**Wiring.** The retry runs inside `processDomainAudits` in `server/jobs/runScheduledJobs.ts`, the existing daily job with the `domain_audit` lock. It runs before `staleFindings(7)`, in its own try, so a failure there costs neither the audit nor the sweep. The job's log line now reports the owed-refund counts.

**Shared constant.** `REFUND_FAILED_SOURCE` is now exported from `creditPool.ts`. The alert and the retry's query both read it, so the two cannot drift apart.

## Proof

- **New `tests/unit/owedRefundsRetriedUntilWritten.realdb.test.ts`** (5 tests, on a real database, driven through the real `refundPoolDebit`, alert spine and `staleFindings`). The one seam is that `withTransaction` can be made to fail the way a dropped connection does. The cases:
  - an open owed refund is written once and resolved, and a second pass writes nothing;
  - a staled finding is still retried and written;
  - a refund that keeps failing is re-raised, the stale sweep then leaves it open, and the next pass writes it;
  - a nothing-owed finding is acknowledged and never resolved;
  - metadata with no refund key is left alone.
- **New `tests/unit/owedRefundRetryIsWired.test.ts`** (4 tests, source with comments stripped). It pins that `processDomainAudits` imports and calls the retry before `staleFindings`, that it is what the daily job runs, that the job is started, and that both sides read the shared constant.
- **Mutations: 7 of 7 red.**
  - M1: resolve on `failed` too.
  - M2: drop `stale` from the statuses read.
  - M3: resolve on nothing-owed.
  - M4: accept a finding with no refund key.
  - M5: run the retry after the sweep.
  - M6: raise the alert under a different literal source.
  - M7: remove the call from the job.
  
  Each file was restored and confirmed with `cmp`.

- **Population snapshot.** `monolithSplitPopulation.snapshot.json` was regenerated on purpose. Its diff is exactly one added line, `retryOwedRefunds`, under the scheduler's calls out to services: the new starter this PR wires. Neighbours: 78 files, 1,001 tests. The only failure was that snapshot, before regeneration; it passes after.

- **The job moved out of the monolith.** The retry's 12 lines inside `processDomainAudits` tripped the down-only `run-scheduled-jobs-linecount` ratchet (4655 > 4643). Rather than raise it, `processDomainAudits` and `startDomainAuditJob` moved verbatim into `server/jobs/domainAuditJob.ts`: same `domain_audit` lock and 23h TTL, same cadence, same log lane. `runScheduledJobs.ts` keeps one import and the unchanged start call. Baseline lowered 4643 → 4578 by measurement (`node scripts/ratchet.mjs --measure`). The wiring test reads the new module and also pins the monolith's import, its start call, and that no second copy of either function stays in the monolith. Two extra mutations against the moved code, both red: the retry call stubbed out in `domainAuditJob.ts` (2 failures), and the start call commented out in the monolith (1 failure).

## Not done

- `docs/support/autonomous-remediation-map.md`, row "Paid data lookup failed", is left alone. #1525 still edits that file. Once it lands, the row can add: "a refund that cannot be written is retried daily until it is (`owedRefundRetry`)".
- The retry runs once a day. A refund owed because of a short outage is therefore written within about a day, not within minutes. That matches how rarely this should fire. A faster cadence would need a separate job.

## Gates

- **`npm run check`** (read from a redirected file, not a pipe): the first full run on this tree exited 1 on one leg only. `lint-reachability` internal-only-exports was 1194 > 1193: `processDomainAudits` was exported but used only inside `domainAuditJob.ts`. The export was dropped. Then `npm run lint:reachability` exited 0, and the wiring and population tests passed 16/16. Every other leg of that full run had passed, and the fix touches one keyword, so the full check was not re-run. The commit hook ran its gates on the final tree.
- Run-scheduled-jobs line count: 4578, baseline lowered to 4578 by measurement.
