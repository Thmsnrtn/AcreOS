## 2026-12-21 — The support remediation map says what the code already does about paid-lookup refunds and dead mailboxes

**Session:** cloud lane. **Branch:** `claude/remediation-map-refunds-mailbox-*`. Docs only. This was queued behind #1525, which edited the same file and landed as `4cd208679`.

## What was wrong

`docs/support/autonomous-remediation-map.md` is the human-readable map of what support fixes by itself. Its **gap** rows are the build queue. Two rows were out of date against `main`:

1. **Connected account disconnected.** The row said a mailbox token failure "is never recorded as `status: error` (that status has no writer yet)". #1528 wrote that writer: `server/services/mailbox/mailboxHealth.ts`, called from `routes-mailbox.ts`. It records `error` with a reason when the provider refuses a mailbox or its link is gone, and `connected` once it works again. The 2026-12-20 mailbox-health entry asked for this line to be struck once #1525 landed.
2. **Paid data lookup failed.** The row was marked **gap**: "confirm the refund path is automatic". It is. I checked it on `main` before writing anything:
   - `provider-registry.ts` debits the credit pool only after a paid lookup succeeds (`debitPaidLookup` sits after `provider.lookup` returns). A failed lookup is never charged.
   - Lookups that are paid for before the vendor call refund through `refundPoolDebit` when they come back empty or fail. That covers `routes-avm.ts`, `routes-skip-tracing.ts`, `residentialComps.ts` and `countyLandSales.ts`. The AVM, comps and county-sales paths also refund when the lookup throws.
   - A refund that cannot be written after two tries is raised as a finding. `owedRefundRetry` re-runs it daily inside the domain-audit job until it is written (#1567). The 2026-12-21 owed-refunds entry asked for this to be added to the row.

## What changed

Two table rows, nothing else. The mailbox row keeps its two real gaps: retrying what queued behind the connection, and listing channels not being read. The paid-lookup row now reads "already automatic", the same form as the opt-out row. It names the files and the three tests that pin the behaviour (`poolRefundFailureIsRaised`, `owedRefundRetryIsWired`, `owedRefundsRetriedUntilWritten.realdb`).

No test reads this page (checked with `git grep`), so no pin changes. `shared/support/remedyCatalog.ts` is untouched: the paid-lookup refund is a money-path behaviour, not a support remedy, so it gets no catalog entry.

## Proof

- Every claim above was read on `origin/main` at `4cd208679`, not taken from an earlier entry.
- The pre-commit hook passed.

## Left open

- The other **gap** rows are unchanged: CSV/tape import fixes, stale-figure cache refresh, and the data-quality fix.
