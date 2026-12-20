## 2026-12-20 — Reachability: migration SQL is not production use (ruling 3)

**Lane:** cloud. **Ruling:** desk/founder 7888612269, item 3.

### What changed

- `scripts/lint-reachability.mjs` no longer counts the migration runner's raw
  SQL as a table's writer or reader. A one-off FK-repair `DELETE FROM x` or a
  backfill `UPDATE x SET` at release is not a feature that writes x.
- The runner is listed in the ratchet config as `"migrationSources":
  ["scripts/migrate.mjs"]`. Every listed file must exist in the scanned
  population, or the gate exits 1 and names it. A renamed runner therefore
  fails loudly instead of silently counting again.
- The list lives in the config, not the script, so the gate's own fixture
  trees (which have no runner) are unaffected. A first version hardcoded it in
  the script and broke 24 fixtures in `reachabilityGate.test.ts`.

### What surfaced

Taking the runner out found four tables nothing in the product writes, and
one of them nothing reads either:

| table | family | registered as |
|---|---|---|
| contractor_w9_documents | no writer, no reader | PARKED, kept (no deletion) |
| county_subdivision_timelines | no writer | PARKED, kept (no deletion) |
| wholesaler_state_rules | no writer | SEED-ONLY reference data |
| cause_categories | no writer | SEED-ONLY reference data |

Each allowlist entry cites the ruling and carries a REVOCATION line. The
baselines did not move (no-writer 52, no-reader 55), because the five entries
cover exactly the five new findings. **Nothing was dropped.** Table drops are a
founder hard-stop.

### Proof

- New `tests/unit/reachabilityMigrationsAreNotUse.test.ts` (5 tests). It runs
  the real script on `--root` fixtures: a table touched only by a migration is
  unwritten; a seeded-and-read table is unwritten but read; a table written by
  a *different* script still counts; a tree that names a missing runner exits 1.
  It also pins the real config and the five allowlist entries.
- Neighbours: reachabilityGate, reachabilityBlindSpot,
  reachabilityReadsThroughTheHatch, repoSweepsDeclareTheirBudget. 62/62 across
  5 files.
- 5 of 5 mutations went red: runner counted again; existence check removed;
  all of `scripts/` excluded; a parked entry renamed; the config key dropped.
  Dropping the key also makes the real gate exit 1 by itself, because the
  parked entries go stale.

### Next

- The two parked tables wait on a founder decision about their features. This
  PR only stops the lint pretending they are written.
