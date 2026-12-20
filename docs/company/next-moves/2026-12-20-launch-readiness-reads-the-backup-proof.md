## 2026-12-20 — Launch readiness reads the backup restore proof (cloud lane)

**What changed.** The founder launch checklist (`/founder/readiness`, served by
`GET /api/founder/launch-readiness`) said nothing about backups. Meanwhile
`backup_verified`, the weekly restore proof's ledger, was written by
`backupRestoreVerify` and read by nothing. That is audit F-13-3
(`docs/audit-2026-08/13-reliability.md`), and the table's schema comment
promised founder surfaces would read it.

`server/services/backupReadiness.ts` adds one critical checklist item,
`backups_restore_proven`. It has five honest states:

- **not configured** → incomplete. The help text is the job registry's own
  `backupConfigMissingReason()`, the same predicate the roster and the job
  bodies use;
- **configured, no proof yet** → incomplete;
- **latest proof failed** → incomplete, with its date and error;
- **latest pass older than 8 days** (the weekly cadence plus a day of grace) →
  incomplete: "the proof has stopped running";
- **recent pass** → complete, with its date and measured drift.

Only `verified` and `failed` rows count. `skipped_config` rows are not proofs.

Also fixed: the handler's catch used to answer a fault with `200 {score: 0,
items: []}`, which reads as "nothing to do". It now uses `Errors.internal`,
and the page already renders `QueryErrorState` with a retry.

**Founder effect.** Today the checklist gains one critical **incomplete** item
until a bucket and credentials exist and the first Sunday restore proof
passes. The score drops accordingly. That is the truth it was missing.

**Proof.**
- `backupProofOnLaunchReadiness.test.ts`: 14 tests, covering every state, the
  window edge, and pins on the route wiring.
- `backupProofOnLaunchReadiness.realdb.test.ts`: 5 tests against real
  Postgres. They cover newest-wins in both directions, skipped rows ignored,
  stale, and config read live. Its rows are dated 2099 and deleted by key.
- 11 product mutations: 11 red.
- `lint:reachability`: tables-no-reader drops 55 → 54, measured and lowered in
  the same commit. Internal-only exports stay at 1193, because the pure
  decision is a member of the `backupReadiness` namespace the route calls.
- `jobOutputsHaveReaders`: the `backup_restore_verify` → `backupVerified` debt
  entry now has a reader, so it moved to the register and the debt baseline
  drops 13 → 12 (CI shard 3 caught it; pointing the entry at a file that does
  not read the table goes red).

**Not done.** `GET /api/founder/readiness` (the env-check list in
`server/routes.ts`) has no client reader. Only a cache invalidation names it.
My #1539 checklist cites it as "the readiness page"; I correct that in #1539.
Whether that route should be retired or merged into launch-readiness is a
desk call.
