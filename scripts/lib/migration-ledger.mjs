// Applied-set ledger for scripts/migrate.mjs (the Fly release_command).
//
// Before this existed nothing recorded what a release had applied: migrate.mjs
// replays its whole statement list on every deploy, and migrations/*.sql are
// replayed by nobody in production. Three tables fix the record:
//
//   migration_ledger_files       one row per migrations/*.sql, with the sha256
//                                seen the first time. A file whose bytes later
//                                differ is REFUSED before any statement runs.
//   migration_ledger_statements  one row per distinct migrate.mjs statement
//                                (sha256), first/last applied, apply count.
//   migration_ledger_runs        one row per real run: counts and outcome.
//
// Statements are an idempotent replay, so editing one is a normal fix and is
// only REPORTED; applied FILES are history and an edit is refused.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export const LEDGER_LOCK_KEY = 7243001; // arbitrary, stable: serialises concurrent releases

export const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

/** Every migrations/*.sql as {filename, sha256}, byte order (LC_ALL=C), like the CI build. */
export function hashMigrationFiles(dir) {
  const names = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
  return names.map((filename) => ({ filename, sha256: sha256(readFileSync(path.join(dir, filename))) }));
}

const LEDGER_DDL = [
  `CREATE TABLE IF NOT EXISTS migration_ledger_files (
     filename text PRIMARY KEY, sha256 text NOT NULL,
     first_seen_at timestamptz NOT NULL DEFAULT now(), last_seen_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE IF NOT EXISTS migration_ledger_statements (
     sha256 text PRIMARY KEY, ordinal integer NOT NULL, first_applied_at timestamptz NOT NULL DEFAULT now(),
     last_applied_at timestamptz NOT NULL DEFAULT now(), apply_count integer NOT NULL DEFAULT 1)`,
  `CREATE TABLE IF NOT EXISTS migration_ledger_runs (
     id serial PRIMARY KEY, started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
     git_sha text, mode text NOT NULL, statements integer NOT NULL, skipped integer, failed integer,
     files_checked integer NOT NULL DEFAULT 0, outcome text NOT NULL DEFAULT 'running')`,
];

/**
 * Take the release lock, create the ledger, verify applied files are unchanged,
 * and open a run row. Returns a handle; `finish` records statements + outcome.
 * Throws on any refusal — the caller exits 1 BEFORE any migration statement.
 */
export async function openLedger(pool, { statements, mode, migrationsDir, gitSha, log = console }) {
  const client = await pool.connect();
  try {
    // A second concurrent release would interleave statements; wait, bounded.
    const waitMs = Number(process.env.MIGRATE_LOCK_WAIT_MS) || 120_000;
    const deadline = Date.now() + waitMs;
    for (;;) {
      const { rows } = await client.query("SELECT pg_try_advisory_lock($1) AS ok", [LEDGER_LOCK_KEY]);
      if (rows[0].ok) break;
      if (Date.now() > deadline) throw new Error(`another migrate run holds the release lock (waited ${Math.round(waitMs / 1000)}s)`);
      await new Promise((r) => setTimeout(r, 2000));
    }
    for (const ddl of LEDGER_DDL) await client.query(ddl);

    let files = [];
    try {
      files = hashMigrationFiles(migrationsDir);
    } catch (err) {
      log.warn(`[migrate][ledger] migrations dir unreadable (${err.code || err.message}) — applied-file checksums NOT verified this run`);
    }
    const { rows: known } = await client.query("SELECT filename, sha256 FROM migration_ledger_files");
    const knownMap = new Map(known.map((r) => [r.filename, r.sha256]));
    const changed = files.filter((f) => knownMap.has(f.filename) && knownMap.get(f.filename) !== f.sha256);
    if (changed.length > 0) {
      throw new Error(
        `migration file(s) changed after being recorded as applied: ${changed.map((c) => c.filename).join(", ")}. ` +
          "Applied migrations are history — add a NEW migration instead of editing one. " +
          "Only the founder may re-baseline (docs/reliability/migration-rollback.md §Re-baselining).",
      );
    }
    const missing = [...knownMap.keys()].filter((n) => files.length > 0 && !files.some((f) => f.filename === n));
    if (missing.length > 0) log.warn(`[migrate][ledger] ${missing.length} recorded migration file(s) no longer on disk: ${missing.slice(0, 5).join(", ")}`);
    if (files.length > 0) {
      await client.query(
        `INSERT INTO migration_ledger_files (filename, sha256) SELECT * FROM unnest($1::text[], $2::text[])
         ON CONFLICT (filename) DO UPDATE SET last_seen_at = now()`,
        [files.map((f) => f.filename), files.map((f) => f.sha256)],
      );
    }

    const hashes = statements.map(sha256);
    const { rows: prior } = await client.query("SELECT sha256 FROM migration_ledger_statements");
    const current = new Set(hashes);
    const gone = prior.filter((r) => !current.has(r.sha256)).length;
    if (prior.length > 0) log.log(`[migrate][ledger] ${gone} previously applied statement(s) edited or removed since the last run (idempotent replay — informational)`);

    const { rows: run } = await client.query(
      "INSERT INTO migration_ledger_runs (git_sha, mode, statements, files_checked) VALUES ($1,$2,$3,$4) RETURNING id",
      [gitSha || null, mode, statements.length, files.length],
    );
    const runId = run[0].id;
    log.log(`[migrate][ledger] run ${runId}: ${files.length} migration file(s) verified unchanged, ${statements.length} statement(s) to apply`);

    return {
      runId,
      async finish({ appliedHashes, skipped, failed }) {
        const idx = new Map(hashes.map((h, i) => [h, i + 1]));
        const ok = [...new Set(appliedHashes)];
        if (ok.length > 0) {
          await client.query(
            `INSERT INTO migration_ledger_statements (sha256, ordinal) SELECT h, o FROM unnest($1::text[], $2::int[]) AS t(h, o)
             ON CONFLICT (sha256) DO UPDATE SET last_applied_at = now(), apply_count = migration_ledger_statements.apply_count + 1, ordinal = EXCLUDED.ordinal`,
            [ok, ok.map((h) => idx.get(h))],
          );
        }
        await client.query(
          "UPDATE migration_ledger_runs SET finished_at = now(), skipped = $2, failed = $3, outcome = $4 WHERE id = $1",
          [runId, skipped, failed, failed > 0 ? "failed" : "ok"],
        );
      },
      async close() {
        await client.query("SELECT pg_advisory_unlock($1)", [LEDGER_LOCK_KEY]).catch(() => {});
        client.release();
      },
    };
  } catch (err) {
    await client.query("SELECT pg_advisory_unlock($1)", [LEDGER_LOCK_KEY]).catch(() => {});
    client.release();
    throw err;
  }
}
