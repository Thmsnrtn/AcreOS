## 2026-12-20 — Cloud lane: a credit refund that cannot be written is retried, then raised

**The defect.** `refundPoolDebit` (`server/services/creditPool.ts`) caught every error and only logged it. Its 19 call sites each wrapped it in `.catch(...)`. Those include residential comps, county land sales, the mail lane, SMS and skip tracing. None of those catches could ever fire, because the function never threw. So a refund lost to a transient database error left the customer charged for something that did not happen, and nobody was told. #1523 named this as a residual.

**The fix, in the function itself, so every caller gets it:**
- A refund is idempotent: its own `refundKey`, on-conflict-do-nothing, capped by an advisory-locked sum of earlier parts. So it is now **tried twice**.
- A refund that still fails is **raised through the alert spine**:
  - severity warning, domain finance;
  - dedupe key = the refund key;
  - org id, original event, refund key, amount and reason in the metadata.
  
  The founder's alerts surface therefore carries what is owed and exactly how to redo it safely.
- It **still never throws**, so the caller's original error stays primary. It now returns an outcome: `refunded`, `nothing_to_refund` or `failed`. The callers that ignore the outcome behave as before.
- `RefundFn` in `server/services/mail/suppressedRefundRepay.ts` is widened from `Promise<void>` to `Promise<unknown>`, a type-only change. That job already reads the ledger to see what was written.

**Pins.**
- New `poolRefundFailureIsRaised.test.ts` drives the real function with the database seam faked. It is red on main (5/5) and green here.
- 4/4 product mutations go red:
  - one attempt only;
  - no alert;
  - alert keyed on the wrong id;
  - a missing original reported as failed.
- `creditPoolFailClosed.test.ts`'s "NEVER throws" pin is rewritten to the new truth: it resolves `"failed"`. The no-throw invariant survives.
- Every non-realdb suite touching the credit pool passes: 39 files / 591 tests. `poolRefundCapHolds.realdb` and `repaySuppressedMailRefunds.realdb` pass on a local database (21/21).

**Not done.** Nothing re-runs a raised refund automatically. The alert carries the keys, and re-running is safe. A reconciliation job that re-tries open `credit_pool_refund_failed` findings would close the loop with no person involved. That is the natural next step if these ever fire.
