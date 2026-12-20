## 2026-12-20 — stuck background jobs: read the queue, then admit the read

**Lane:** cloud lane. **Stacked on** #1519 (`claude/support-remedy-admit-1797734027`), whose pin it rewrites.

## What changed

#1519 refused `unlock_stuck_jobs` because it read `getJobsByStatus("processing")`: under BullMQ that reads only this process's in-memory cache. A job the worker machine took, or one started before a restart, was invisible, so "no stuck jobs" could be a false all-clear. This PR removes that reason, then admits the tool as what it now is: a read.

- `jobQueueService.findStuckJobs(orgId, olderThanMs, jobType?)` is new on both implementations:
  - **BullMQ** pages `getActive` (200 per page, up to 10,000 jobs). It filters by the payload's `organizationId`, by type, and by `processedOn` older than the cutoff.
  - **In-memory** (no Redis, so one process) filters its own map.
  - Both return `{ jobs, source, readOk }`. A failed read, or an org id that is not positive, gives `readOk: false`, never an empty list.
- The `unlock_stuck_jobs` handler now calls `findStuckJobs`:
  - `readOk: false` returns a tool failure that says the queue could not be read.
  - Nothing found returns success with the source named.
  - A stuck job is still reported, with nothing restarted (unchanged since #1502).
- The tool is admitted as the sixth **diagnose read** of `background_work_failed`. It was removed from `notAdmitted` and added to `RESOLVER_TOOL_NAMES`.
- It was reclassified everywhere as a pause-safe read with no scope and no receipt, the same shape as `check_integration_health`:
  - `PAUSE_SAFE_SUPPORT_TOOLS`;
  - the `pax-controls` looks group;
  - `supportToolScopes`, where the `settings_write` entry was removed;
  - `pax-capabilities` and the regenerated inventory doc;
  - `resolver-dispositions.json` supportNative;
  - the pause gate test's GATED list.

## Pins rewritten (not deleted)

- `remedyNotAdmittedReasonsHold.test.ts`: the unlock block now pins the reverse. The tool must be a diagnose read, its handler must call `findStuckJobs(`, never `getJobsByStatus(`, and the BullMQ `findStuckJobs` must read `bullQueue.getActive(` and never `jobCache`. If it ever goes back to the cache, it fails here and must leave the catalog.
- `supportRemedyHonesty.test.ts`: the unlock cases now mock `findStuckJobs`, with a new case: a read with `readOk: false` must not say "no background jobs".
- Six resolver-subset drills list `unlock_stuck_jobs` after `get_billing_issues`. Their titles now say six diagnose reads.
- `supportResolverRunsOnlyItsScope.test.ts`: the vacuity floor for "in the catalog but not offered" drops 50 → 49. One tool moved from not-offered to offered; measured 49.

## New tests

- `stuckJobsReadsBullActiveSet.test.ts` drives the real BullMQ-mode service against a fake BullMQ active set, covering:
  - a job seen in another process is found;
  - tenant isolation;
  - the time cutoff and a missing start time;
  - the type filter, including `sync` → `payment_sync`;
  - paging past 200 jobs;
  - a throwing read gives `readOk: false`;
  - org 0 is refused without a read.
- `stuckJobsInMemoryQueue.test.ts`: the single-process filter.

## Not done (deliberately)

Restarting a stuck job is still a person's job. A job that may still be running cannot be re-queued without risking the same email going out twice. A real remedy would need BullMQ's stalled-job semantics: a lock that expired, not just a long run. That is a separate decision.

## Files shared with Duet

This PR touches `server/ai/supportAgent.ts`, `server/ai/paxSupportResolver.ts` and `scripts/resolver-dispositions.json`. I had released those three for Duet's parked (c), so this was flagged to the desk.
