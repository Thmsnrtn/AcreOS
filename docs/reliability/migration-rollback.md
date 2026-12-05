# Migrations: how they run, what is recorded, how to roll back

Verified against the code on 2026-12-05. Nothing here was run against
production or staging; every "proved" claim below was run against a local or CI
PostgreSQL.

## How migrations actually run

- **Production applies `scripts/migrate.mjs`, not `migrations/*.sql`.** It is
  Fly's `release_command` (`fly.toml`): a one-shot release machine that runs
  before new machines take traffic. `migrations/*.sql` are the base layer CI
  replays (`scripts/ci/build-schema-from-repo.sh`); every change to one must be
  mirrored into `migrate.mjs` (`migrate-mirror-check.yml`).
- **`migrate.mjs` replays its whole statement list (~2,770) on every deploy.**
  Every statement is idempotent (`IF NOT EXISTS`, guarded `DO` blocks), so
  replay is the design, not an accident. There is no drizzle journal and no
  `__drizzle_migrations` table (`drizzle.config.ts` records why).
- **Atomicity is per statement, not per release.** Each statement is one
  implicit transaction (a `DO` block is one), so a failed statement leaves no
  half-statement. A release is deliberately NOT wrapped in one transaction:
  `CREATE INDEX CONCURRENTLY` cannot run in one, dependency-missing skips are
  tolerated, and a retry pass resolves ordering. After a partial failure the
  earlier statements stay applied; the fix is to correct the statement and
  re-release, which replays everything harmlessly.
- **Failure aborts the deploy.** Any non-tolerated failure exits 1, the
  release_command fails, and Fly does not promote the new machines — the old
  ones keep serving. (Fly's behaviour is documented, not exercised here.)
  Tolerated skips (missing column/relation/extension) exit 0 and are listed in
  the release log.

## What is now recorded (the applied-set ledger)

`scripts/lib/migration-ledger.mjs`, written by `migrate.mjs` on real runs only
(never `--dry-run`):

| Table | Holds |
|---|---|
| `migration_ledger_files` | sha256 of each `migrations/*.sql` the first time a release saw it |
| `migration_ledger_statements` | sha256 of each `migrate.mjs` statement applied, first/last time, count |
| `migration_ledger_runs` | one row per release: git sha, mode, counts, outcome |

Before any statement runs, a release takes an advisory lock (a concurrent
release waits up to 120s, then fails) and **refuses** if a recorded file now has
different bytes. Edited or removed *statements* are only reported: the list is an
idempotent replay and fixing a statement in place is normal.

Read the record: `select * from migration_ledger_runs order by id desc limit 5;`

CI gates (all falsified by mutation, see the PR):

- `npm run lint:migrations` — every `migrations/*.sql` pinned by sha256 in
  `scripts/ratchets/migration-checksums.json` (edit/missing/unlisted fails);
  destructive SQL needs a review marker (below).
- `build-schema-from-repo.sh` 3b — a second real `migrate.mjs` run must leave a
  schema+row-count fingerprint unchanged; `tests/db/migrationLedgerOnBuiltSchema.ts`
  proves the changed-file and concurrent-release refusals.
- `build-schema-from-repo.sh` 4 (pre-existing) — a column declared in `shared/`
  with no DDL fails `check-db-column-mirror.ts`.

## Rollback by migration class

**Production rollback is forward-only.** The release_command has no down
scripts; the old code keeps working against a *superset* schema, which is why
additive changes are safe and the rest are reviewed.

| Class | Examples | Rollback |
|---|---|---|
| **Additive** | `CREATE TABLE/INDEX IF NOT EXISTS`, `ADD COLUMN` nullable or with `DEFAULT` | Roll the *code* back (`fly releases`, `fly deploy --image <previous>`). Leave the schema; old code ignores the new objects. Remove later with a reviewed destructive migration once nothing reads it. |
| **Backfill / data** | `INSERT`, `UPDATE` seeds | Not reversible by schema. Take a dump first (`scripts/db-backup.sh`); revert with a corrective statement, or restore (runbook 07). |
| **Destructive** | `DROP TABLE/COLUMN`, `TRUNCATE`, `DELETE FROM`, `ALTER COLUMN … TYPE`, `SET NOT NULL`, `RENAME`, `ADD COLUMN … NOT NULL` with no default | **Cannot be undone by deploying old code.** Requires a fresh `scripts/db-backup.sh` dump immediately before the release and a rollback line in the marker. Undo = restore the dump (data) or a reviewed forward migration (schema). |

### The destructive marker

```sql
-- destructive-reviewed: <why this is safe> | rollback: <exact undo>
ALTER TABLE leads DROP COLUMN nickname;
```

Both parts need real text. The marker goes in the new migration file, and inside
the new `migrate.mjs` statement. Pre-existing destructive SQL is grandfathered by
hash/name in the register; an entry nothing matches fails, so the list only
shrinks. Classification reads comment-stripped SQL, so a comment that mentions
`DROP TABLE` is not a drop.

### Re-baselining (founder only)

If an applied file genuinely must change, a founder decision is required (it
rewrites history): edit the file, replace its hash in
`migration-checksums.json`, and `update migration_ledger_files set sha256 = …`
on each database. Never do this to get a gate green.

## Not decided here: web-tier high availability

`fly.toml` runs `min_machines_running = 1` for the `app` group (one
shared-cpu-4x, 1 GB), so a machine or host failure is an outage until Fly
restarts it. **Founder decision** — pricing, regions and machine counts are not
changed by this PR. The change would be, in `[http_service]`,
`min_machines_running = 2` (Fly places machines on distinct hosts; a second
region needs `fly scale count 2 --region <r>` and a Postgres read/replica plan),
at roughly double the always-on web cost. Not made, not measured.
