/**
 * Data audit D-3 (issue #1099), on a database built from this repository.
 *
 *   DATABASE_URL=postgres://… npx tsx tests/db/skipAllowlistAndSearchIndexesOnBuiltSchema.ts
 *
 * Five index statements in scripts/migrate.mjs named columns that do not
 * exist, skipped on every deploy as "dependency missing — non-fatal", and the
 * release exited 0. Search ran without the indexes the release said it made.
 * This proves both halves of the fix against real PostgreSQL, on a throwaway
 * CLONE of the built database (CREATE DATABASE … TEMPLATE), so nothing here
 * can disturb the database the other build steps judge:
 *
 *   1. control — the real release_command on the clone exits 0 and reports no
 *      unlisted skip (without this, a red step 2 could be red for any reason);
 *   2. mutation — the clone drifts so that one statement's column is missing:
 *      the statement must skip, and the release must EXIT NON-ZERO naming that
 *      statement's sha256. This is the D-3 defect reintroduced through the
 *      database rather than the source, which is how it would arrive;
 *   3. the search uses the indexes — the REAL fullTextSearch.search() runs
 *      against seeded rows with the planner left alone, and
 *      pg_stat_user_indexes must show leads_search_fts_idx and
 *      properties_search_fts_idx were scanned. An expression index serves only
 *      an identical expression, so a document edited in fullTextSearch.ts
 *      without a matching migration goes red here, not silently slow in prod.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import pg from "pg";

const REPO = process.cwd(); // the build script runs from the repo root
const url = process.env.DATABASE_URL;
if (!url) { console.error("DATABASE_URL required"); process.exit(1); }

const failures: string[] = [];
const check = (ok: boolean, what: string) => { console.log(`${ok ? "ok  " : "FAIL"} ${what}`); if (!ok) failures.push(what); };
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const source = new URL(url);
const sourceDb = source.pathname.replace(/^\//, "");
const cloneDb = `${sourceDb}_d3_skipcheck`;
const cloneUrl = (() => { const u = new URL(url); u.pathname = `/${cloneDb}`; return u.toString(); })();
const adminUrl = (() => { const u = new URL(url); u.pathname = "/postgres"; return u.toString(); })();

const migrate = (dbUrl: string) =>
  spawnSync(process.execPath, ["scripts/migrate.mjs"], { cwd: REPO, env: { ...process.env, DATABASE_URL: dbUrl }, encoding: "utf8", maxBuffer: 1 << 28 });

async function onDb<T>(dbUrl: string, fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: dbUrl });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

async function main() {
  // The statement the mutation targets, read from the real runtime list.
  const listing = spawnSync(process.execPath, ["scripts/migrate.mjs", "--list-statements"], {
    cwd: REPO, env: { ...process.env, DATABASE_URL: "" }, encoding: "utf8", maxBuffer: 1 << 28,
  });
  const statements: Array<{ sha256: string; text: string }> = JSON.parse(listing.stdout);
  const target = statements.find((s) => s.text.includes('"sequence_enrollments_sequence_idx"'));
  check(!!target, "the sequence_enrollments_sequence_idx statement is in migrate.mjs's runtime list");
  if (!target) throw new Error("mutation target missing — nothing below would mean anything");

  await onDb(adminUrl, async (c) => {
    await c.query(`DROP DATABASE IF EXISTS "${cloneDb}"`);
    await c.query(`CREATE DATABASE "${cloneDb}" TEMPLATE "${sourceDb}"`);
  });

  try {
    // ── 1. control ──────────────────────────────────────────────────────
    let r = migrate(cloneUrl);
    let out = r.stdout + r.stderr;
    check(r.status === 0, `1. the release on an undrifted clone exits 0 (exit ${r.status})`);
    check(!/UNLISTED SKIP/.test(out), "1. and reports no unlisted skip");

    // ── 2. mutation: a statement's column goes missing ──────────────────
    await onDb(cloneUrl, async (c) => {
      await c.query(`DROP INDEX IF EXISTS "sequence_enrollments_sequence_idx"`);
      await c.query(`ALTER TABLE "sequence_enrollments" RENAME COLUMN "sequence_id" TO "sequence_id_d3_mutated"`);
    });
    r = migrate(cloneUrl);
    out = r.stdout + r.stderr;
    check(/SKIPPED \(dependency missing[^\n]*sequence_enrollments_sequence_idx/.test(out), "2. the statement skips as 'dependency missing'");
    check(r.status === 1, `2. an UNLISTED skip fails the release (exit ${r.status})`);
    check(out.includes(`UNLISTED SKIP sha256=${target.sha256}`), "2. the failure names the statement by its sha256");
    check(sha256(target.text) === target.sha256, "2. (the listed hash is the hash of the statement text)");
    await onDb(cloneUrl, async (c) => {
      await c.query(`ALTER TABLE "sequence_enrollments" RENAME COLUMN "sequence_id_d3_mutated" TO "sequence_id"`);
    });

    // ── 3. the real search uses the indexes ─────────────────────────────
    const ORG = 990_001;
    await onDb(cloneUrl, async (c) => {
      // Synthetic org in a throwaway clone: skip FK/trigger checks for the seed.
      await c.query("SET session_replication_role = replica");
      await c.query(`INSERT INTO organizations (id, name, slug, owner_id) VALUES ($1, 'd3 search proof', 'd3-search-proof', 'd3')`, [ORG]);
      await c.query(
        `INSERT INTO properties (organization_id, county, apn, state, size_acres, address, city)
         SELECT $1, 'Pima', 'APN-' || g, 'AZ', 1, g || ' Saguaro Rd', 'Tucson' FROM (SELECT generate_series(1, 20000) AS g) AS s`, [ORG]);
      await c.query(`UPDATE properties SET address = '1 Café Muñoz Way' WHERE organization_id = $1 AND apn = 'APN-777'`, [ORG]);
      await c.query(
        `INSERT INTO leads (organization_id, first_name, last_name, email, address)
         SELECT $1, 'First' || g, 'Last' || g, 'l' || g || '@d3.invalid', g || ' Mesa Dr' FROM (SELECT generate_series(1, 20000) AS g) AS s`, [ORG]);
      await c.query(`UPDATE leads SET first_name = 'Anaïs' WHERE organization_id = $1 AND last_name = 'Last777'`, [ORG]);
      await c.query("SET session_replication_role = origin");
      await c.query("ANALYZE properties");
      await c.query("ANALYZE leads");
    });
    const scans = (c: pg.Client) =>
      c.query<{ indexrelname: string; idx_scan: string }>(
        `SELECT indexrelname, idx_scan FROM pg_stat_user_indexes
          WHERE indexrelname IN ('leads_search_fts_idx', 'properties_search_fts_idx')`,
      ).then((q) => Object.fromEntries(q.rows.map((row) => [row.indexrelname, Number(row.idx_scan)])));
    const before = await onDb(cloneUrl, scans);
    check(Object.keys(before).length === 2, `3. both search indexes exist on the built schema (${JSON.stringify(before)})`);

    process.env.DATABASE_URL = cloneUrl; // before anything imports server/db
    const { pool } = await import("../../server/db");
    const { fullTextSearch } = await import("../../server/services/fullTextSearch");
    const props = await fullTextSearch.search(ORG, "Cafe Munoz");
    const leads = await fullTextSearch.search(ORG, "Anais");
    await pool.end(); // backends exit and flush their statistics
    check(props.some((x) => x.type === "property" && /Café Muñoz/.test(x.title)), "3. 'Cafe Munoz' finds 'Café Muñoz' (accent folding kept)");
    check(leads.some((x) => x.type === "lead" && /Anaïs/.test(x.title)), "3. 'Anais' finds 'Anaïs' (accent folding kept)");

    let after = before;
    for (let i = 0; i < 20; i++) {
      after = await onDb(cloneUrl, scans);
      if (after.properties_search_fts_idx > before.properties_search_fts_idx && after.leads_search_fts_idx > before.leads_search_fts_idx) break;
      await new Promise((res) => setTimeout(res, 250));
    }
    check(after.properties_search_fts_idx > before.properties_search_fts_idx, `3. the properties search scanned properties_search_fts_idx (${before.properties_search_fts_idx} → ${after.properties_search_fts_idx})`);
    check(after.leads_search_fts_idx > before.leads_search_fts_idx, `3. the leads search scanned leads_search_fts_idx (${before.leads_search_fts_idx} → ${after.leads_search_fts_idx})`);
  } finally {
    await onDb(adminUrl, (c) => c.query(`DROP DATABASE IF EXISTS "${cloneDb}" WITH (FORCE)`)).catch(() => {});
  }

  if (failures.length) { console.error(`\n${failures.length} check(s) failed`); process.exit(1); }
  console.log("\nD-3 skip allowlist + search indexes: all checks passed");
}
main().catch((e) => { console.error(e); process.exit(1); });
