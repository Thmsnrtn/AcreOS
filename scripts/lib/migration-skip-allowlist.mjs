// ============================================================================
// scripts/lib/migration-skip-allowlist.mjs
// ----------------------------------------------------------------------------
// The named, dated list of scripts/migrate.mjs statements that may SKIP
// (classified "dependency missing") without failing the release.
//
// WHY
// ───
// migrate.mjs tolerates a statement whose table, column or extension is
// missing, so a drifted production database can still deploy. That tolerance
// had no edge: ANY statement could skip on every deploy, forever, and the
// release still exited 0. Data audit D-3 (issue #1099) found five index
// statements that had done exactly that since they were written — each named a
// column its table has never had (properties.zip_code, deals.title,
// marketplace_listings.organization_id, note_payments.due_date,
// sequence_enrollments.organization_id) — so search and list pages ran without
// indexes the release said it created, and nothing told anyone.
//
// So the tolerance now has a population: a statement may skip only if it is on
// this list, with the reason it is allowed to and the date that was decided. A
// skip that is not listed makes migrate.mjs exit non-zero, in every mode
// (release, --dry-run, --ddl-only). The skip is still reported in full.
//
// KEYED BY HASH, NOT BY NAME
// ──────────────────────────
// An entry is the sha256 of the EXACT statement text (the same hash
// `migrate.mjs --list-statements` prints and the ledger records). A name or
// substring key would let a different statement that mentions the same object
// inherit the permission; a hash cannot be inherited. Editing a listed
// statement therefore un-lists it — that is deliberate: a changed statement is
// a new decision. `label` is for humans only and is checked against the
// statement's first line by tests/unit/migrationSkipAllowlist.test.ts, which
// also fails on an entry whose hash matches no statement (a stale permission).
//
// HOW TO ADD AN ENTRY
// ───────────────────
// Only for a statement whose prerequisite is legitimately absent on a database
// the release must still deploy to — never to make a broken statement go quiet.
// A statement that names a column which exists nowhere is a bug: fix or delete
// it. Record why, and today's date.
//
// MEASURED 2026-12-06 (PostgreSQL 16, no pgvector): a database built from
// migrations/*.sql + migrate.mjs skips exactly the seven statements below, all
// pgvector-dependent. Production's Postgres image has no pgvector either
// (migrate.mjs: "pgvector deferred (image upgrade required)"). With pgvector
// installed (CI's pgvector/pgvector:pg16 service) none of them skip.

const PGVECTOR_REASON =
  "pgvector is not installed on production's Postgres image (image upgrade required) nor on vanilla postgres:16 CI services; " +
  "Solene's embedding registry is created where pgvector exists and skips where it does not.";

/** @type {ReadonlyArray<{ sha256: string, label: string, reason: string, date: string }>} */
export const SKIP_ALLOWLIST = Object.freeze([
  {
    sha256: "8d2eedd3856d2a3a5094f8448f3ba641f7721f109d50bd712c5581c9a0d28196",
    label: "CREATE EXTENSION IF NOT EXISTS vector",
    reason: PGVECTOR_REASON,
    date: "2026-12-06",
  },
  {
    sha256: "ac5db50c3701bb2a1e9276b17972894e24c4f6312d2d83d5169137c245888c81",
    label: 'CREATE TABLE IF NOT EXISTS "solene_embedded_records" (',
    reason: PGVECTOR_REASON + " The table carries a vector(1024) column.",
    date: "2026-12-06",
  },
  {
    sha256: "fa2ce32d3221d7919f47a51b00f9e170ad1d4f4dd2c3322d5d622170b1656469",
    label: 'ALTER TABLE "solene_embedded_records" ADD COLUMN IF NOT EXISTS "organization_id"',
    reason: PGVECTOR_REASON + " Depends on solene_embedded_records.",
    date: "2026-12-06",
  },
  {
    sha256: "f137f8147c148148de666fec3e3700db269b0b10cf0206ad98d96ca3818de1f7",
    label: 'CREATE UNIQUE INDEX IF NOT EXISTS "solene_embedded_records_org_namespace_source_unique"',
    reason: PGVECTOR_REASON + " Depends on solene_embedded_records.",
    date: "2026-12-06",
  },
  {
    sha256: "445efeac7a0607364fbaab204d3e4df5df7ab5fddaa86eae94ba4efaa44e76f9",
    label: 'CREATE INDEX IF NOT EXISTS "solene_embedded_records_org_namespace_created_idx"',
    reason: PGVECTOR_REASON + " Depends on solene_embedded_records.",
    date: "2026-12-06",
  },
  {
    sha256: "5fde9cb22868658cbcbffc2eafd50013a88ab06f65959a70dccac7bfcf22faaa",
    label: 'CREATE INDEX IF NOT EXISTS "solene_embedded_records_namespace_created_idx"',
    reason: PGVECTOR_REASON + " Depends on solene_embedded_records.",
    date: "2026-12-06",
  },
  {
    sha256: "a350875b5a747d2be54259447ccd41c0642de282053fb819756a2f26f1599b2b",
    label: 'CREATE INDEX IF NOT EXISTS "solene_embedded_records_embedding_hnsw_idx"',
    reason: PGVECTOR_REASON + " An HNSW index needs the pgvector access method.",
    date: "2026-12-06",
  },
]);

const DATE_RX = /^\d{4}-\d{2}-\d{2}$/;
const HASH_RX = /^[0-9a-f]{64}$/;

/**
 * Structural problems with an allowlist (an entry without a hash, a reason or
 * a date is not a recorded decision). Returns a list of messages; empty = ok.
 */
export function allowlistProblems(allowlist = SKIP_ALLOWLIST) {
  const problems = [];
  const seen = new Set();
  allowlist.forEach((e, i) => {
    const at = `entry ${i + 1} (${e?.label ?? "no label"})`;
    if (!e || typeof e.sha256 !== "string" || !HASH_RX.test(e.sha256)) problems.push(`${at}: sha256 must be 64 lowercase hex chars`);
    if (!e || typeof e.reason !== "string" || e.reason.trim().length < 20) problems.push(`${at}: needs a written reason`);
    if (!e || typeof e.date !== "string" || !DATE_RX.test(e.date) || Number.isNaN(Date.parse(e.date))) problems.push(`${at}: needs a date (YYYY-MM-DD)`);
    if (!e || typeof e.label !== "string" || e.label.trim().length === 0) problems.push(`${at}: needs a label`);
    if (e && seen.has(e.sha256)) problems.push(`${at}: duplicate sha256`);
    if (e) seen.add(e.sha256);
  });
  return problems;
}

/**
 * Split the skipped statements of a run into those the allowlist permits and
 * those it does not. `hashOf` is the same sha256 migrate.mjs records.
 * An allowlist with structural problems permits nothing.
 */
export function judgeSkips(skipped, hashOf, allowlist = SKIP_ALLOWLIST) {
  const permitted = allowlistProblems(allowlist).length === 0 ? new Set(allowlist.map((e) => e.sha256)) : new Set();
  const allowed = [];
  const unlisted = [];
  for (const s of skipped) (permitted.has(hashOf(s.stmt)) ? allowed : unlisted).push(s);
  return { allowed, unlisted };
}
