#!/usr/bin/env bash
# ============================================================================
# scripts/db-restore-drill.sh — a repeatable backup→restore drill that runs
# ENTIRELY against a local / CI PostgreSQL. It never touches production,
# staging or any hosted database, and it has not been run against one.
#
#   DATABASE_URL=postgres://…@localhost/acreos_test scripts/db-restore-drill.sh
#
# DATABASE_URL must be a throwaway database already built from this repo
# (scripts/ci/build-schema-from-repo.sh builds it). The drill:
#   1. seeds three tenants of deterministic rows (scripts/ci/restore-drill-seed.sql)
#      — an empty database would make "every count matches" meaningless;
#   2. checksums EVERY public table with an organization_id, per tenant
#      (scripts/ci/tenant-checksums.sql): rows + md5 of each row's text;
#   3. scripts/db-backup.sh → scripts/db-restore.sh into a fresh database
#      (dump sha256, exact per-table counts, fresh-target refusal);
#   4. checksums the restored database and requires the output to be IDENTICAL;
#   5. NEGATIVE CONTROL: alters one restored row and requires the checksum diff
#      to catch it — proof the comparison can fail;
#   6. drops the restored database and removes the seed from the source.
# Refuses any host that is not localhost / 127.0.0.1 / a unix socket, unless
# RESTORE_DRILL_ALLOW_REMOTE=1 (not for production; see docs/runbooks/07-*).
# ============================================================================
set -uo pipefail
: "${DATABASE_URL:?DATABASE_URL (a throwaway local database built from this repo) is required}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

pgenv() {  # url [dbname-override] → PG* env, so credentials never reach argv
  python3 - "$1" "${2:-}" <<'PY'
import sys, shlex, urllib.parse as u
p = u.urlparse(sys.argv[1]); q = dict(u.parse_qsl(p.query))
out = {"PGHOST": p.hostname or q.get("host", "localhost"), "PGPORT": str(p.port or 5432), "PGUSER": u.unquote(p.username or ""), "PGPASSWORD": u.unquote(p.password or ""), "PGDATABASE": sys.argv[2] or (p.path or "/").lstrip("/")}
if "sslmode" in q: out["PGSSLMODE"] = q["sslmode"]
for k, v in out.items(): print(f"export {k}={shlex.quote(v)}")
PY
}
eval "$(pgenv "$DATABASE_URL")"
case "$PGHOST" in
  localhost|127.0.0.1|::1|/*) ;;
  *) [ "${RESTORE_DRILL_ALLOW_REMOTE:-}" = "1" ] || { echo "[restore-drill] REFUSING — host '$PGHOST' is not local. This drill is for throwaway local/CI databases only."; exit 1; } ;;
esac
SRC_DB="$PGDATABASE"
DRILL_DB="${SRC_DB}_drill_restore"
[[ "$DRILL_DB" =~ ^[A-Za-z0-9_]+$ ]] || { echo "[restore-drill] FAIL — database name must be letters, digits, underscores"; exit 1; }
RESTORE_URL="$(python3 -c 'import sys,urllib.parse as u; p=u.urlparse(sys.argv[1]); print(u.urlunparse(p._replace(path="/"+sys.argv[2])))' "$DATABASE_URL" "$DRILL_DB")"
ADMIN_URL="$(python3 -c 'import sys,urllib.parse as u; p=u.urlparse(sys.argv[1]); print(u.urlunparse(p._replace(path="/postgres")))' "$DATABASE_URL")"

WORK="$(mktemp -d)"
src() { ( eval "$(pgenv "$DATABASE_URL")"; psql -X -q -v ON_ERROR_STOP=1 "$@" ); }
dst() { ( eval "$(pgenv "$RESTORE_URL")"; psql -X -q -v ON_ERROR_STOP=1 "$@" ); }
cleanup() {
  src -f "$HERE/ci/restore-drill-cleanup.sql" >/dev/null 2>&1 || true
  ( eval "$(pgenv "$ADMIN_URL")"; psql -X -q -c "drop database if exists \"$DRILL_DB\"" >/dev/null 2>&1 ) || true
  rm -rf "$WORK"
}
trap cleanup EXIT
fail() { echo "[restore-drill] FAIL — $*" >&2; exit 1; }

# a stale restore target from an interrupted run
( eval "$(pgenv "$ADMIN_URL")"; psql -X -q -c "drop database if exists \"$DRILL_DB\"" ) || fail "could not reach the server"
src -f "$HERE/ci/restore-drill-cleanup.sql" >/dev/null || fail "cleanup of a previous seed failed"

echo "[restore-drill] 1/6 seeding three tenants into $SRC_DB"
src -f "$HERE/ci/restore-drill-seed.sql" || fail "seed failed — is $SRC_DB built from this repo?"

echo "[restore-drill] 2/6 per-tenant checksums of the source"
src -f "$HERE/ci/tenant-checksums.sql" > "$WORK/source.sum" || fail "source checksum query failed"
LINES="$(wc -l < "$WORK/source.sum")"
ORGS="$(src -At -c "select count(*) from organizations where slug like 'restore-drill-%'")"
# Non-vacuity: the drill must be judging real tenant rows, not an empty database.
[ "$ORGS" -ge 3 ] && [ "$LINES" -ge 12 ] || fail "seed produced $ORGS tenants / $LINES checksum lines — drill would be vacuous"
grep -q '^leads|' "$WORK/source.sum" && grep -q '^deals|' "$WORK/source.sum" || fail "source checksums are missing leads/deals"
echo "[restore-drill]     $LINES (table, tenant) checksums over $ORGS drill tenants"

echo "[restore-drill] 3/6 backup → restore into a fresh database ($DRILL_DB)"
BK="$WORK/bk"; mkdir -p "$BK"
bash "$HERE/db-backup.sh" "$BK" > "$WORK/backup.log" 2>&1 || { cat "$WORK/backup.log"; fail "db-backup.sh failed"; }
RESTORE_URL="$RESTORE_URL" bash "$HERE/db-restore.sh" "$(ls "$BK"/*.dump)" > "$WORK/restore.log" 2>&1 || { cat "$WORK/restore.log"; fail "db-restore.sh failed"; }
tail -1 "$WORK/restore.log" | sed 's/^/[restore-drill]     /'

echo "[restore-drill] 4/6 per-tenant checksums of the restore must be identical"
dst -f "$HERE/ci/tenant-checksums.sql" > "$WORK/restored.sum" || fail "restored checksum query failed"
if ! diff "$WORK/source.sum" "$WORK/restored.sum" > "$WORK/sum.diff"; then
  head -20 "$WORK/sum.diff"; fail "the restored database differs from the source (diff above)"
fi
echo "[restore-drill]     identical: $LINES of $LINES lines"

echo "[restore-drill] 5/6 negative control — alter one restored row, the comparison must notice"
dst -c "update leads set last_name = last_name || 'x' where id = (select min(id) from leads where organization_id in (select id from organizations where slug like 'restore-drill-%'))" || fail "could not alter the restored copy"
dst -f "$HERE/ci/tenant-checksums.sql" > "$WORK/tampered.sum" || fail "tampered checksum query failed"
if diff -q "$WORK/source.sum" "$WORK/tampered.sum" >/dev/null; then
  fail "NEGATIVE CONTROL FAILED — an altered row went undetected; this drill proves nothing"
fi
echo "[restore-drill]     detected"

echo "[restore-drill] 6/6 cleaning up"
echo "[restore-drill] PASS — restore of a seeded $ORGS-tenant database verified by counts and per-tenant checksums (local database only; NOT a production drill)"
