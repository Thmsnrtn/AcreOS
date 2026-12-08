#!/usr/bin/env bash
# ============================================================================
# scripts/ci/build-schema-from-repo.sh
# ----------------------------------------------------------------------------
# Build the AcreOS schema in an empty database, the same way a deploy does, and
# then judge the result with two gates.
#
# WHY THIS EXISTS
# ───────────────
# Until 2026-09-04 nothing in CI had ever built this schema. Three separate
# steps looked like they did:
#
#   - test.yml ran `npx drizzle-kit migrate` with `continue-on-error: true`.
#     It cannot work: drizzle.config.ts records that migrations/meta/_journal
#     .json was deleted on 2026-05-11 and must not be partially restored, so
#     the migrator has no journal to read. The `continue-on-error` hid that.
#   - deploy.yml counted `find drizzle -name "*.sql"`. There is no `drizzle/`
#     directory in this repository — migrations live in `migrations/` — so the
#     count was permanently 0 and nothing consumed it anyway.
#   - check-schema-migrate-mirror.mjs deferred column-level drift to "the
#     DB-backed `migrate.mjs --dry-run` gate ... in the deploy pipeline".
#     `grep -rn "dry-run" .github/workflows/` returned nothing.
#
# The first time the build was actually run (2026-09-04), 37 columns declared
# in shared/schema.ts turned out to exist in no DDL in this repository, and
# `db.select().from(properties)` — Drizzle names every declared column when
# there is no projection — failed outright on the result.
#
# WHAT IT DOES
# ────────────
#   1. migrations/*.sql in lexicographic order, tolerating per-statement
#      errors (ON_ERROR_STOP=0). The set carries duplicate ordinals from years
#      of parallel work (two 0003s, two 0004s, …) and re-applies objects that
#      an earlier file already made; those errors are expected noise and are
#      COUNTED and printed, never gated on. This phase is best-effort by
#      design — it is the base layer, not the verdict.
#   2. `node scripts/migrate.mjs` — the exact Fly release_command (fly.toml).
#      Its exit status IS gated: this is CI's first-ever execution of the
#      script production runs on every deploy.
#   3. `node scripts/migrate.mjs --dry-run` — every statement re-validated
#      against the schema step 2 just built. On a correctly built database the
#      correct skip count is ZERO, which is what makes this meaningful here
#      even though the same gate must stay tolerant against a drifted restore.
#   4. `npx tsx scripts/check-db-column-mirror.ts` — every table and column
#      shared/schema.ts declares must exist in what steps 1-3 produced.
#   5. `npx tsx tests/db/paymentsInsertOnBuiltSchema.ts` — the built schema
#      must accept a real payment post. A column can exist and its write still
#      fail: 0023's partial unique index on payments.transaction_id could not
#      serve the bare ON CONFLICT every payments writer uses, so no payment
#      could be recorded on a migration-built database (fixed by 0262).
#   6. `npx tsx tests/db/soleneDispatchEnqueueOnBuiltSchema.ts` — a keyed
#      (exactly-once) Solene enqueue must resolve its ON CONFLICT against the
#      partial idempotency index, and approving a founder ask must write
#      exactly one dispatch row.
#   7. `npx tsx tests/db/soleneSensesOnBuiltSchema.ts` — Solene's senses
#      (escalations, DSARs, stalled activation, dunning, legal asks, the loop
#      heartbeat) and the panic-stop abort path read and write real columns.
#   8. `npx tsx tests/db/soleneStage2OnBuiltSchema.ts` — the founder's
#      mechanical controls (ad switch, domain pause), the ask fold, the
#      one-confirm panic-stop restore, the Support reply hand and the ops
#      watch's one-incident-per-outage read and write real columns.
#
#  8b. `npx tsx tests/db/countyPipelineOnBuiltSchema.ts` — the W2 county
#      pipeline's refusals, worker tick and kept parcels on real tables, with
#      the network replaced by a fixture ArcGIS layer.
#  8c. `npx tsx tests/db/forecastingOnBuiltSchema.ts` — W4's vintage recorder,
#      forecast issue and scoring on real tables: append-only vintages, key
#      refusals, frozen customer outcomes, issued-then-scored ledger entries.
#  8d. `npx tsx tests/db/trustOnBuiltSchema.ts` — W5a's owner opt-out
#      (cross-org match, confirm, suppression, later import, founder erasure,
#      statutory clock) and giving (pledge by county, cap, receipts-only panel)
#      on real tables.
#   9. `npx tsx scripts/check-constraint-names.ts` — every unique constraint
#      shared/schema.ts declares exists under the name it declares (register:
#      scripts/constraint-names.allowlist.json, shrink-only).
#
#  3b. a second REAL migrate.mjs run must change nothing (schema fingerprint +
#      every row count identical), then `tests/db/migrationLedgerOnBuiltSchema.ts`
#      proves the applied-set ledger recorded the build and REFUSES a changed
#      applied file and a concurrent release.
#  3c. `tests/db/skipAllowlistAndSearchIndexesOnBuiltSchema.ts` — on a clone,
#      a statement that skips and is NOT on scripts/lib/migration-skip-
#      allowlist.mjs fails the release (data audit D-3), and the real
#      fullTextSearch.search() scans its GIN indexes.
# 10b. `scripts/db-restore-drill.sh` — seeds three tenants, dumps, restores into a
#      fresh database and requires per-tenant row checksums to match, with a
#      negative control. Local database only.
#
# Steps 2-9 are the verdict; any of them failing fails the job.
#
# Requires: DATABASE_URL, and psql (present on ubuntu-latest runners).
# ============================================================================
set -uo pipefail

if [[ -z "${DATABASE_URL:-}" ]]; then
  echo "[build-schema] DATABASE_URL not set — this builds a real database." >&2
  exit 1
fi

MIGRATIONS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)/migrations"
LOG="$(mktemp)"

# Report the one extension the schema needs before anything depends on it.
# shared/schema.ts declares solene_embedded_records with a `vector(1024)`
# column; on an image without pgvector that CREATE TABLE fails and the column
# mirror reports a missing table with no hint as to why. Say it here instead.
VECTOR_OK="$(psql -tAX -d "$DATABASE_URL" -c "SELECT 1 FROM pg_available_extensions WHERE name = 'vector'" 2>/dev/null | tr -d '[:space:]')"
if [[ "$VECTOR_OK" != "1" ]]; then
  echo "[build-schema] WARNING: the 'vector' extension is not available on this server."
  echo "[build-schema]   shared/schema.ts needs it for solene_embedded_records; the column"
  echo "[build-schema]   mirror below will report that table missing. Use an image that has"
  echo "[build-schema]   it (pgvector/pgvector:pg16) rather than allowlisting the table."
fi

echo "[build-schema] 1/10 applying $(ls "$MIGRATIONS_DIR"/*.sql | wc -l) file(s) from migrations/"
# LC_ALL=C: byte order, so the apply order of same-ordinal files (two 0003s,
# three 0081s, …) is the same on every machine and locale (DEFECT-0051).
for f in $(ls "$MIGRATIONS_DIR"/*.sql | LC_ALL=C sort); do
  psql -q -v ON_ERROR_STOP=0 -d "$DATABASE_URL" -f "$f" >>"$LOG" 2>&1
done
# psql prefixes each diagnostic with `psql:<file>:<line>: `, so an anchored
# `^ERROR:` matches nothing and this counter silently read 0 on a run with 143
# real errors — a decorative counter inside a commit whose whole subject is
# decorative migration steps. Match the label wherever it appears on the line.
ERRORS="$(grep -c 'ERROR:' "$LOG" || true)"
echo "[build-schema] base layer applied — $ERRORS tolerated statement error(s) (expected: re-applied objects from duplicate ordinals)"
if [[ "$ERRORS" -gt 0 ]]; then
  echo "[build-schema] first 10, for the record:"
  grep 'ERROR:' "$LOG" | head -10 | sed 's/^/    /'
fi

echo "[build-schema] 2/10 node scripts/migrate.mjs   (the Fly release_command)"
if ! node scripts/migrate.mjs; then
  echo "[build-schema] FAIL — the release_command itself does not survive a database built from this repo." >&2
  exit 1
fi

echo "[build-schema] 3/10 node scripts/migrate.mjs --dry-run"
if ! node scripts/migrate.mjs --dry-run; then
  echo "[build-schema] FAIL — statements that would not apply to the schema this repo just built." >&2
  exit 1
fi

echo "[build-schema] 3b/10 second REAL migrate.mjs run — idempotence, then the applied-set ledger"
# --dry-run (step 3) rolls back, so it proves each statement is VALID, not that
# a second real run changes nothing. Fingerprint the structure and every row
# count, run the release_command again for real, and require identical output.
FP_DIR="$(mktemp -d)"
psql -X -q "$DATABASE_URL" -f scripts/ci/schema-fingerprint.sql > "$FP_DIR/before.txt" || { echo "[build-schema] FAIL — fingerprint query failed" >&2; exit 1; }
if ! node scripts/migrate.mjs > "$FP_DIR/run2.log" 2>&1; then
  tail -30 "$FP_DIR/run2.log"; echo "[build-schema] FAIL — the second release_command run failed on a database it had already built." >&2; exit 1
fi
psql -X -q "$DATABASE_URL" -f scripts/ci/schema-fingerprint.sql > "$FP_DIR/after.txt" || { echo "[build-schema] FAIL — fingerprint query failed" >&2; exit 1; }
if ! diff "$FP_DIR/before.txt" "$FP_DIR/after.txt" > "$FP_DIR/fp.diff"; then
  head -30 "$FP_DIR/fp.diff"; echo "[build-schema] FAIL — a second migrate.mjs run changed the schema or data (not idempotent)." >&2; exit 1
fi
echo "[build-schema]     second run changed nothing ($(wc -l < "$FP_DIR/after.txt") fingerprint lines identical)"
rm -rf "$FP_DIR"
if ! npx tsx tests/db/migrationLedgerOnBuiltSchema.ts; then
  echo "[build-schema] FAIL — the migration ledger did not record, or did not refuse, what it must." >&2
  exit 1
fi

echo "[build-schema] 3c/10 npx tsx tests/db/skipAllowlistAndSearchIndexesOnBuiltSchema.ts"
if ! npx tsx tests/db/skipAllowlistAndSearchIndexesOnBuiltSchema.ts; then
  echo "[build-schema] FAIL — an unlisted skip did not fail the release, or the search did not use its indexes (data audit D-3)." >&2
  exit 1
fi

echo "[build-schema] 4/10 npx tsx scripts/check-db-column-mirror.ts"
if ! npx tsx scripts/check-db-column-mirror.ts; then
  echo "[build-schema] FAIL — shared/schema.ts declares tables or columns this repository cannot create." >&2
  exit 1
fi

echo "[build-schema] 5/10 npx tsx tests/db/paymentsInsertOnBuiltSchema.ts"
if ! npx tsx tests/db/paymentsInsertOnBuiltSchema.ts; then
  echo "[build-schema] FAIL — the schema this repository builds cannot record a payment." >&2
  exit 1
fi

echo "[build-schema] 6/10 npx tsx tests/db/soleneDispatchEnqueueOnBuiltSchema.ts"
if ! npx tsx tests/db/soleneDispatchEnqueueOnBuiltSchema.ts; then
  echo "[build-schema] FAIL — the schema this repository builds cannot take a keyed Solene enqueue." >&2
  exit 1
fi

echo "[build-schema] 7/10 npx tsx tests/db/soleneSensesOnBuiltSchema.ts"
if ! npx tsx tests/db/soleneSensesOnBuiltSchema.ts; then
  echo "[build-schema] FAIL — Solene's senses or abort path do not read/write the schema this repository builds." >&2
  exit 1
fi

echo "[build-schema] 8/10 npx tsx tests/db/soleneStage2OnBuiltSchema.ts"
if ! npx tsx tests/db/soleneStage2OnBuiltSchema.ts; then
  echo "[build-schema] FAIL — Stage 2's founder controls, ask fold, restore, reply hand or ops watch do not read/write the schema this repository builds." >&2
  exit 1
fi

echo "[build-schema] 8b/10 npx tsx tests/db/countyPipelineOnBuiltSchema.ts"
if ! npx tsx tests/db/countyPipelineOnBuiltSchema.ts; then
  echo "[build-schema] FAIL — the W2 county pipeline (enqueue, refusals, worker tick, kept parcels) does not run on the schema this repository builds." >&2
  exit 1
fi

echo "[build-schema] 8c/10 npx tsx tests/db/forecastingOnBuiltSchema.ts"
if ! npx tsx tests/db/forecastingOnBuiltSchema.ts; then
  echo "[build-schema] FAIL — the W4 vintage recorder / forecast ledger does not run on the schema this repository builds." >&2
  exit 1
fi

echo "[build-schema] 8d/10 npx tsx tests/db/trustOnBuiltSchema.ts"
if ! npx tsx tests/db/trustOnBuiltSchema.ts; then
  echo "[build-schema] FAIL — the W5a owner opt-out / giving ledger does not run on the schema this repository builds." >&2
  exit 1
fi

echo "[build-schema] 9/10 npx tsx scripts/check-constraint-names.ts"
if ! npx tsx scripts/check-constraint-names.ts; then
  echo "[build-schema] FAIL — unique constraints in the built database drift from the names shared/schema.ts declares." >&2
  exit 1
fi

echo "[build-schema] 10/10 scripts/db-backup.sh → scripts/db-restore.sh round trip"
# The off-provider backup and its proven restore (docs/runbooks/09-*): dump the
# built database, restore it into a fresh one, and require every table's
# count to match. A backup that cannot be restored is not a backup.
BK_DIR="$(mktemp -d)"
RESTORE_DB="$(python3 -c 'import sys,urllib.parse as u; print((u.urlparse(sys.argv[1]).path or "/").lstrip("/") + "_restore_check")' "$DATABASE_URL")"
RESTORE_URL="$(python3 -c 'import sys,urllib.parse as u; p=u.urlparse(sys.argv[1]); print(u.urlunparse(p._replace(path="/"+sys.argv[2])))' "$DATABASE_URL" "$RESTORE_DB")"
if ! bash scripts/db-backup.sh "$BK_DIR" || ! RESTORE_URL="$RESTORE_URL" bash scripts/db-restore.sh "$(ls "$BK_DIR"/*.dump)"; then
  echo "[build-schema] FAIL — the backup did not restore into a fresh database with every count intact." >&2
  rm -rf "$BK_DIR"
  exit 1
fi
rm -rf "$BK_DIR"
psql "$(python3 -c 'import sys,urllib.parse as u; p=u.urlparse(sys.argv[1]); print(u.urlunparse(p._replace(path="/postgres")))' "$DATABASE_URL")" -X -q -c "drop database if exists \"$RESTORE_DB\"" || true

echo "[build-schema] 10b/10 scripts/db-restore-drill.sh — seeded, per-tenant-checksummed restore (local database only)"
if ! bash scripts/db-restore-drill.sh; then
  echo "[build-schema] FAIL — a seeded multi-tenant database did not survive dump → restore byte for byte." >&2
  exit 1
fi

echo "[build-schema] PASS — the schema this repository describes is the schema it can build."
