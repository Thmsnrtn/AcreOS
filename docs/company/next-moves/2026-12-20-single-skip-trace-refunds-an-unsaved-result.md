## 2026-12-20 — A single skip trace whose result cannot be saved is refunded

**Lane:** cloud. **Branch:** `claude/skip-trace-refund-on-save-fail-*`. **Draft PR**, never undrafted by me.

**What was wrong.** `POST /api/skip-tracing/trace/:leadId` debits one credit before the lookup. It refunds when the provider fails or throws. If `persistTraceResult` threw after a successful lookup, the route answered 500 without the contacts and **kept the charge**. The batch route already refunds a lead in exactly that case, because its persist sits inside the try that refunds. The two paths disagreed.

**What changed.** The single route wraps the persist step. On a throw it refunds the debit (`"Skip trace result could not be saved"`) and rethrows to the same 500.

**Proof.**
- `tests/unit/routes-skip-tracing.test.ts` gains two cases: a persist failure refunds exactly the 20¢ under this lookup's key; a saved result is never refunded. 28/28 pass.
- Mutations 3/3 red: drop the refund, restore the old unwrapped persist, refund on success.
- Neighbours: 28 files, 617 tests pass.

**Known edge, unchanged and shared with batch.** If the `skip_traces` row was written and the lead write-back then threw, the customer is refunded although the row exists. Refunding is the safer side.
