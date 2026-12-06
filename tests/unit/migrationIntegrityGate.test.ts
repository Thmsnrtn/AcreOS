/**
 * scripts/check-migrations-integrity.mjs falsified against the SEMANTIC defect:
 * each case builds a throwaway tree, plants the defect (an edited applied file,
 * an unmarked destructive statement in each equivalent spelling) and asserts
 * the gate goes red; the benign twin of each must stay green. The last block
 * runs the gate on the real repository and pins the population it reads.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stripSqlComments as sharedStripSqlComments } from "../helpers/stripSqlComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
// @ts-expect-error — plain-node .mjs module with no type declarations
import { stripSqlComments as gateStripSqlComments } from "../../scripts/lib/migration-classify.mjs";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const REPO = path.resolve(__dirname, "../..");
const GATE = path.join(REPO, "scripts/check-migrations-integrity.mjs");
const sha = (t: string) => createHash("sha256").update(t).digest("hex");
const MARK = "-- destructive-reviewed: column unused since 0100 | rollback: restore from the pre-deploy dump";

const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

type Stmt = { index: number; sha256: string; text: string };
function fixture(files: Record<string, string>, stmts: string[] = ["CREATE TABLE IF NOT EXISTS a (id int)"]) {
  const root = mkdtempSync(path.join(os.tmpdir(), "mig-gate-"));
  roots.push(root);
  mkdirSync(path.join(root, "migrations"));
  mkdirSync(path.join(root, "scripts"), { recursive: true });
  const setFiles = (f: Record<string, string>) => { for (const [n, t] of Object.entries(f)) writeFileSync(path.join(root, "migrations", n), t); };
  const setStatements = (s: string[]): string => {
    const p = path.join(root, "statements.json");
    writeFileSync(p, JSON.stringify(s.map((text, i): Stmt => ({ index: i + 1, sha256: sha(text), text }))));
    return p;
  };
  setFiles(files);
  let statementsPath = setStatements(stmts);
  const run = (...extra: string[]) => {
    const r = spawnSync(process.execPath, [GATE, "--root", root, "--statements", statementsPath, "--floor-files", "1", "--floor-statements", "1", ...extra], { encoding: "utf8" });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  return { root, setFiles, run, setStatements: (s: string[]) => { statementsPath = setStatements(s); } };
}

describe("migration integrity gate", () => {
  it("passes a baselined tree", () => {
    const f = fixture({ "0001_a.sql": "CREATE TABLE a (id int);" });
    expect(f.run("--write").code).toBe(0);
    expect(f.run().code).toBe(0);
  });

  it("refuses an applied migration edited after it was recorded", () => {
    const f = fixture({ "0001_a.sql": "CREATE TABLE a (id int);" });
    f.run("--write");
    f.setFiles({ "0001_a.sql": "CREATE TABLE a (id int, extra int);" });
    const r = f.run();
    expect(r.code).toBe(1);
    expect(r.out).toContain("0001_a.sql: changed after being recorded");
  });

  it("refuses a migration file that was never registered, and one that was deleted", () => {
    const f = fixture({ "0001_a.sql": "CREATE TABLE a (id int);" });
    f.run("--write");
    f.setFiles({ "0002_b.sql": "CREATE TABLE b (id int);" });
    expect(f.run().out).toContain("0002_b.sql: not in the checksum register");
    rmSync(path.join(f.root, "migrations/0001_a.sql"));
    expect(f.run().out).toContain("0001_a.sql: recorded but missing on disk");
  });

  it("--write never rewrites a recorded hash", () => {
    const f = fixture({ "0001_a.sql": "CREATE TABLE a (id int);" });
    f.run("--write");
    f.setFiles({ "0001_a.sql": "CREATE TABLE a (id int, sneaky int);" });
    f.run("--write");
    expect(f.run().code).toBe(1);
  });

  const DESTRUCTIVE: Record<string, string> = {
    "drop table": "DROP TABLE IF EXISTS a;",
    "drop column (keyword)": "ALTER TABLE a DROP COLUMN c;",
    "drop column (no COLUMN keyword)": "ALTER TABLE a DROP c;",
    truncate: "TRUNCATE a;",
    "delete rows": "DELETE FROM a WHERE id < 5;",
    "alter type": 'ALTER TABLE a ALTER COLUMN "id" TYPE bigint;',
    "alter set data type": "ALTER TABLE a ALTER COLUMN id SET DATA TYPE bigint;",
    "set not null": "ALTER TABLE a ALTER COLUMN id SET NOT NULL;",
    rename: "ALTER TABLE a RENAME COLUMN id TO ident;",
    "add not null, no default": "ALTER TABLE a ADD COLUMN IF NOT EXISTS c integer NOT NULL;",
    "inside a DO block": "DO $$ BEGIN EXECUTE 'DROP TABLE a'; END $$;",
  };
  for (const [name, sql] of Object.entries(DESTRUCTIVE)) {
    it(`new file: unmarked ${name} fails, marked passes`, () => {
      const f = fixture({ "0001_a.sql": "CREATE TABLE a (id int);" });
      f.run("--write");
      f.setFiles({ "0002_x.sql": sql });
      f.run("--write");
      const red = f.run();
      expect(red.code, red.out).toBe(1);
      expect(red.out).toContain("0002_x.sql: destructive");
      // Fresh tree, marker present BEFORE the file is registered: it is not
      // grandfathered (only the first --write baselines), so the marker alone
      // is what makes it pass.
      const g = fixture({ "0001_a.sql": "CREATE TABLE a (id int);" });
      g.run("--write");
      g.setFiles({ "0002_x.sql": `${MARK}\n${sql}` });
      g.run("--write");
      const reg = JSON.parse(readFileSync(path.join(g.root, "scripts/migration-checksums.json"), "utf8"));
      expect(reg.grandfatheredFiles).toEqual([]);
      const green = g.run();
      expect(green.code, green.out).toBe(0);
    });
    it(`migrate.mjs statement: unmarked ${name} fails, marked passes`, () => {
      const f = fixture({ "0001_a.sql": "CREATE TABLE a (id int);" });
      f.run("--write");
      f.setStatements(["CREATE TABLE IF NOT EXISTS a (id int)", sql]);
      const red = f.run();
      expect(red.code, red.out).toBe(1);
      expect(red.out).toContain("migrate.mjs statement #2 destructive");
      f.setStatements(["CREATE TABLE IF NOT EXISTS a (id int)", `${MARK}\n${sql}`]);
      expect(f.run().code).toBe(0);
    });
  }

  it("leaves the non-destructive spellings alone", () => {
    const benign = [
      "DROP INDEX IF EXISTS a_idx;",
      "DROP TRIGGER IF EXISTS t ON a;",
      "ALTER TABLE a DROP CONSTRAINT IF EXISTS c;",
      "ALTER TABLE a ALTER COLUMN id DROP NOT NULL;",
      "ALTER TABLE a ALTER COLUMN id SET DEFAULT 0;",
      "ALTER TABLE a ADD COLUMN IF NOT EXISTS c integer NOT NULL DEFAULT 0;",
      "ALTER TABLE a ADD COLUMN IF NOT EXISTS c integer, ADD COLUMN d text NOT NULL DEFAULT '';",
      "CREATE TABLE b (id int NOT NULL, c text NOT NULL);",
    ];
    const f = fixture({ "0001_a.sql": "CREATE TABLE a (id int);" });
    f.run("--write");
    f.setStatements(["CREATE TABLE IF NOT EXISTS a (id int)", ...benign]);
    const r = f.run();
    expect(r.code, r.out).toBe(0);
  });

  it("does not read a comment recording a removal as the removal", () => {
    const f = fixture({ "0001_a.sql": "CREATE TABLE a (id int);" });
    f.run("--write");
    f.setFiles({ "0002_doc.sql": "-- we DROP TABLE old_things in 0040; TRUNCATE is banned\n/* DELETE FROM x */\nCREATE TABLE b (id int);" });
    f.run("--write");
    const r = f.run();
    expect(r.code, r.out).toBe(0);
  });

  it("a review marker with no reason or no rollback does not count", () => {
    const f = fixture({ "0001_a.sql": "CREATE TABLE a (id int);" });
    f.run("--write");
    for (const marker of ["-- destructive-reviewed:", "-- destructive-reviewed: ok | rollback:", "-- destructive-reviewed: long enough reason", "-- destructive-reviewed: x | rollback: y"]) {
      f.setStatements(["CREATE TABLE IF NOT EXISTS a (id int)", `${marker}\nDROP TABLE a;`]);
      expect(f.run().code, marker).toBe(1);
    }
  });

  it("a grandfather entry that matches nothing is stale and fails", () => {
    const f = fixture({ "0001_a.sql": "DROP TABLE IF EXISTS z;" }, ["DROP TABLE IF EXISTS q"]);
    f.run("--write"); // baseline grandfathers both
    expect(f.run().code).toBe(0);
    f.setStatements(["CREATE TABLE IF NOT EXISTS a (id int)"]);
    expect(f.run().out).toContain("matches nothing in migrate.mjs");
  });

  it("population floors: a listing that shrank fails instead of reading clean", () => {
    const f = fixture({ "0001_a.sql": "CREATE TABLE a (id int);" });
    f.run("--write");
    const r = spawnSync(process.execPath, [GATE, "--root", f.root, "--statements", path.join(f.root, "statements.json")], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("population:");
  });
});

describe("the gate's SQL comment stripper", () => {
  // The gate runs under plain node, so it carries its own copy of the shared
  // stripper (registered in stripCommentsIsALexer.test.ts). They must agree.
  const CORPUS = [
    "SELECT 1; -- trailing\nSELECT 2;",
    "/* block */ DROP TABLE a; /* another\nspanning */ SELECT 1",
    "SELECT '-- not a comment', 'it''s /* not either */' FROM t",
    "-- only a comment",
    "SELECT 1 /* unterminated",
    "SELECT 'unterminated -- string",
    "a--b\nc/**/d",
    "",
  ];
  for (const sql of CORPUS) {
    it(`agrees with tests/helpers/stripSqlComments on ${JSON.stringify(sql).slice(0, 40)}`, () => {
      expect(gateStripSqlComments(sql)).toBe(sharedStripSqlComments(sql));
    });
  }
});

describe("the real repository", () => {
  it("passes the gate with its real floors", () => {
    const r = spawnSync(process.execPath, [GATE], { encoding: "utf8", cwd: REPO });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it("migrate.mjs --list-statements lists the real runtime statements, hashes included", () => {
    const env = { ...process.env };
    delete env.DATABASE_URL;
    const list = JSON.parse(execFileSync(process.execPath, [path.join(REPO, "scripts/migrate.mjs"), "--list-statements"], { env, maxBuffer: 1 << 28 }).toString()) as Stmt[];
    expect(list.length).toBeGreaterThan(2000);
    expect(list.every((s) => s.sha256 === sha(s.text))).toBe(true);
  });
});
