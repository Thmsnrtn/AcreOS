## 2026-12-19 — retrying failed jobs reads BullMQ's own failed set (draft PR, Duet lane)

**Why.** `jobQueueService.retryFailedJobs` is what the support agent's `retry_failed_jobs` remedy calls. Under BullMQ it scanned only this process's in-memory job cache. A job that failed in another process (the worker machine runs the queue) or before a restart was invisible, so the remedy told the customer "No failed jobs found to retry" while their failed jobs sat in BullMQ's failed set. Its count was also a count of jobs found, not jobs re-queued: `bullQueue.add` was fired and forgotten.

**What changed** (`server/services/jobQueue.ts` only).
- `retryFailedJobs` now resolves to `Promise<number>` in both implementations. The one caller (`supportAgent.ts`, `retry_failed_jobs`) already awaited it, so it was not edited.
- BullMQ mode reads the failed set with `getFailed`, paged 200 at a time (guard at 10,000), and keeps only jobs whose `payload.organizationId` equals the org asked for, and the wanted type. Without a positive org id it reads nothing: the set holds every tenant's jobs.
- Each match is retried in place with `job.retry("failed", { resetAttemptsMade, resetAttemptsStarted })`, so a support retry gets a fresh attempt budget and keeps its BullMQ id.
- Failed jobs this process knows about that are NOT in the set (trimmed by `removeOnFail`) are still re-added, as before. A job in both is retried once, through its BullMQ twin.
- The count is jobs actually handed back to BullMQ: a rejected `retry` or `add` is logged, not counted, and the cached job stays failed. An unreadable failed set is logged and falls back to the cache; it never throws.

**Proof.**
- New: `tests/unit/retryFailedJobsReadsBullFailedSet.test.ts`, 10 cases. It drives the real BullMQ-mode service against a fake BullMQ whose failed set is shared state, with jobs placed there without passing through this process's cache.
- On main's `jobQueue.ts`: 9 of 10 red. The one green on main is "does not read the shared failed set without a named org", which main satisfies by never reading the set at all.
- Mutations, each red: drop the org filter (2 red: other-org isolation, past-first-page); skip the BullMQ read (7 red); count a refused retry (1 red); no dedupe between cache and set (1 red); drop `resetAttemptsMade` (1 red).
- Neighbouring suites (job queue import probe, attached contracts, job outputs, webhook SSRF, offer batch, self-healing scope, Pax pause support gate): 49/49.

**Not done.**
- The `background_jobs` row of a job retried from the BullMQ set is not touched here; a BullMQ job carries no db id in its data, so the worker cannot sync a reconstructed job's row. Carrying `_dbId` in the job data at enqueue would fix that.
- The support agent still lists `["email", "webhook", "payment_sync", "notification"]` for `job_type: "all"`, so `process-offer-batch` and `lead-score-decay` failures are never retried from there. `supportAgent.ts` was off-limits to this slice; passing `"all"` straight through would cover every type.
- No test drives `executeSupportTool`'s `retry_failed_jobs` case end to end.
