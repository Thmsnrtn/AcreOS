## 2026-12-21 — The job queue library moves to version 6, for a patched cron parser

### What was wrong

The security scan on main went red with no code change. A new advisory, CVE-2026-137058 (medium), covers `cron-parser` below 5.10.1. We had 4.9.0. It is not our dependency: `bullmq` brings it in, and every 5.x release of `bullmq` pins 4.9.0. The new `cron-parser` no longer has the function those releases call, so an override alone would leave a call that fails when used.

We never pass a cron pattern to the queue, so the flaw was not reachable from our code.

### What changed

- `bullmq` 5.79.2 to 6.7.14, which brings `cron-parser` 5.10.7, `msgpackr` 2.1.4 and `luxon` 3.7.2.
- Version 6 expects the app to supply `ioredis`. We already do, at a fixed 5.10.1. It did not change.
- The admin queue route no longer asks for a count of "paused" jobs. Version 6 has no such state: jobs in a paused queue stay in "waiting". Nothing in the app pauses the queue and no page reads that count, which was always 0. The type check found this, after the first push of this branch.

### Proof

- The real queue service was run on a real Redis 7.0, with each version working through what the other left behind. New after old is a deploy; old after new is a rollback. In both directions the waiting job and the delayed job ran, and both failed jobs were found.
- Under both versions, step by step: retrying one organization's failed jobs did not touch another's, a job that fails once was retried after its delay, a running job was listed as stuck for its own organization only, and the admin page's counts, retry and clear worked. Every printed result matched, except the local cache totals, which include old database rows.
- `npm audit` no longer lists `cron-parser`. One low finding remains, `serialize-javascript`, and was there before.
- `npm run check`: rc 0

### Left open

- Version 6 logs a recommendation when Redis is older than 6.2. The version on staging and production was not checked from here.
- The Redis run was done by hand. No CI job has a Redis, so the queue tests there use a stand-in.
