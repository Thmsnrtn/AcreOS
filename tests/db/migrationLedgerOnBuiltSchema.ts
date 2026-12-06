/**
 * tests/db/migrationLedgerOnBuiltSchema.ts — does the applied-set ledger record
 * what a release applied, and does it REFUSE what it must?
 *
 * Run against a REAL database that scripts/ci/build-schema-from-repo.sh has
 * just built with `node scripts/migrate.mjs` (it is that script's step 3b):
 *
 *     DATABASE_URL=postgres://… npx tsx tests/db/migrationLedgerOnBuiltSchema.ts
 *
 * Each refusal is exercised for real — the same migrate.mjs the Fly
 * release_command runs is spawned against the database:
 *   1. the build recorded every migrations/*.sql file and a successful run;
 *   2. a file the ledger remembers with DIFFERENT bytes is refused (exit 1)
 *      BEFORE any statement runs and without opening a run row;
 *   3. a second release holding the advisory lock blocks this one (exit 1);
 *   4. after both refusals are cleared, the next run applies and records.
 * It restores the ledger rows it touches and exits non-zero on any failure.
 */
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import pg from "pg";

const REPO = process.cwd(); // the build script runs from the repo root
const url = process.env.DATABASE_URL;
if (!url) { console.error("DATABASE_URL required"); process.exit(1); }

const failures: string[] = [];
const check = (ok: boolean, what: string) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failures.push(what); };
const migrate = (extraEnv: Record<string, string> = {}) =>
  spawnSync(process.execPath, ["scripts/migrate.mjs"], { cwd: REPO, env: { ...process.env, ...extraEnv }, encoding: "utf8", maxBuffer: 1 << 28 });
const runs = async (c: pg.Client) => Number((await c.query("select count(*) n from migration_ledger_runs")).rows[0].n);

async function main() {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  const sqlFiles = readdirSync(path.join(REPO, "migrations")).filter((f) => f.endsWith(".sql")).length;

  const files = Number((await c.query("select count(*) n from migration_ledger_files")).rows[0].n);
  check(files === sqlFiles, `1. every migrations/*.sql is recorded (${files} of ${sqlFiles})`);
  const last = (await c.query("select outcome, statements, failed from migration_ledger_runs order by id desc limit 1")).rows[0];
  check(last?.outcome === "ok" && last.failed === 0, `1. the last recorded run succeeded (${JSON.stringify(last)})`);
  const stmts = Number((await c.query("select count(*) n from migration_ledger_statements")).rows[0].n);
  check(stmts > 2000, `1. applied statements are recorded (${stmts})`);

  // 2. tamper: the ledger remembers other bytes for one file
  const victim = (await c.query("select filename, sha256 from migration_ledger_files order by filename limit 1")).rows[0];
  const before = await runs(c);
  await c.query("update migration_ledger_files set sha256 = 'tampered' where filename = $1", [victim.filename]);
  let r = migrate();
  check(r.status === 1, `2. a changed applied file is refused (exit ${r.status})`);
  check(/REFUSING TO RUN/.test(r.stdout + r.stderr) && (r.stdout + r.stderr).includes(victim.filename), "2. the refusal names the file");
  check(!/\[migrate\] OK:/.test(r.stdout), "2. no statement ran before the refusal");
  check((await runs(c)) === before, "2. a refused release opens no run row");
  await c.query("update migration_ledger_files set sha256 = $2 where filename = $1", [victim.filename, victim.sha256]);

  // 3. a concurrent release holds the lock
  const holder = new pg.Client({ connectionString: url });
  await holder.connect();
  await holder.query("select pg_advisory_lock(7243001)");
  r = migrate({ MIGRATE_LOCK_WAIT_MS: "1500" });
  check(r.status === 1 && /holds the release lock/.test(r.stdout + r.stderr), `3. a second release is blocked by the lock (exit ${r.status})`);
  await holder.query("select pg_advisory_unlock(7243001)");
  await holder.end();

  // 4. recovery
  r = migrate();
  check(r.status === 0, `4. with the refusals cleared the run applies (exit ${r.status})`);
  check((await runs(c)) === before + 1, "4. and is recorded");
  await c.end();
  if (failures.length) { console.error(`\n${failures.length} check(s) failed`); process.exit(1); }
  console.log("\nmigration ledger: all checks passed");
}
main().catch((e) => { console.error(e); process.exit(1); });
