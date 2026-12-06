/**
 * Data audit D-3 (issue #1099): a migrate.mjs statement may skip ("dependency
 * missing") only if it is on the named, dated allowlist in
 * scripts/lib/migration-skip-allowlist.mjs; anything else fails the release.
 *
 * The behavioural proof is on a real database:
 * tests/db/skipAllowlistAndSearchIndexesOnBuiltSchema.ts (build-schema step
 * 3c) drifts a clone so one statement skips and requires the release to exit
 * non-zero. This file pins what needs no database: the allowlist's entries are
 * real recorded decisions about real statements, the judge cannot be widened by
 * a near-identical statement, the dead D-3 statements stay gone, and the
 * search documents in fullTextSearch.ts are the index expressions.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
// @ts-expect-error — plain .mjs module, no types
import { SKIP_ALLOWLIST, allowlistProblems, judgeSkips } from "../../scripts/lib/migration-skip-allowlist.mjs";

// Spawns migrate.mjs --list-statements over the whole statement list (repoSweepsDeclareTheirBudget).
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

type Entry = { sha256: string; label: string; reason: string; date: string };
const ROOT = path.resolve(__dirname, "../..");
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

const listing = (() => {
  const env = { ...process.env };
  delete env.DATABASE_URL;
  const r = spawnSync(process.execPath, [path.join(ROOT, "scripts/migrate.mjs"), "--list-statements"], {
    env, encoding: "utf8", maxBuffer: 1 << 28,
  });
  return JSON.parse(r.stdout) as Array<{ index: number; sha256: string; text: string }>;
})();

describe("migrate.mjs skip allowlist (D-3)", () => {
  it("reads the real runtime statement list (population floor)", () => {
    expect(listing.length).toBeGreaterThan(2000);
  });

  it("every entry is a recorded decision: hash, label, reason, date", () => {
    expect(allowlistProblems()).toEqual([]);
    expect(SKIP_ALLOWLIST.length).toBeGreaterThan(0);
  });

  it("every entry names a statement that exists, and its label is that statement's first line", () => {
    const byHash = new Map(listing.map((s) => [s.sha256, s.text]));
    for (const e of SKIP_ALLOWLIST as Entry[]) {
      const text = byHash.get(e.sha256);
      expect(text, `stale allowlist entry — no statement hashes to ${e.sha256} (${e.label})`).toBeDefined();
      expect(text!.trimStart().startsWith(e.label), `label does not match the statement: ${e.label}`).toBe(true);
    }
  });

  it("a listed statement is allowed; an unlisted one is not", () => {
    const listed = listing.find((s) => s.sha256 === (SKIP_ALLOWLIST as Entry[])[0].sha256)!;
    const unlisted = listing.find((s) => !(SKIP_ALLOWLIST as Entry[]).some((e) => e.sha256 === s.sha256))!;
    const { allowed, unlisted: bad } = judgeSkips(
      [{ stmt: listed.text, message: "m" }, { stmt: unlisted.text, message: "m" }], sha256,
    );
    expect(allowed.map((s: { stmt: string }) => s.stmt)).toEqual([listed.text]);
    expect(bad.map((s: { stmt: string }) => s.stmt)).toEqual([unlisted.text]);
  });

  it("a near-identical statement does not inherit a listed one's permission", () => {
    const listed = listing.find((s) => s.sha256 === (SKIP_ALLOWLIST as Entry[])[1].sha256)!;
    const { unlisted } = judgeSkips([{ stmt: listed.text + " ", message: "m" }], sha256);
    expect(unlisted).toHaveLength(1);
  });

  it("an entry without a reason or a date permits nothing", () => {
    const e = (SKIP_ALLOWLIST as Entry[])[0];
    const stmt = listing.find((s) => s.sha256 === e.sha256)!.text;
    for (const broken of [{ ...e, reason: "" }, { ...e, date: "" }, { ...e, date: "someday" }]) {
      expect(allowlistProblems([broken]).length).toBeGreaterThan(0);
      expect(judgeSkips([{ stmt, message: "m" }], sha256, [broken]).unlisted).toHaveLength(1);
    }
  });

  it("migrate.mjs applies the verdict on the release path and in --dry-run, and it sets the exit code", () => {
    const src = stripComments(fs.readFileSync(path.join(ROOT, "scripts/migrate.mjs"), "utf8"));
    expect(src).toMatch(/from "\.\/lib\/migration-skip-allowlist\.mjs"/);
    expect(src).toMatch(/if \(unlistedSkipsFail\("migrate"\)\) exitCode = 1;/);
    expect(src).toMatch(/if \(unlistedSkipsFail\("migrate:dry-run"\)\) exitCode = 1;\s*process\.exit\(exitCode\);/);
    // The release verdict runs after the retry pass (the final skip set) and
    // before the process exits.
    const retry = src.indexOf("const firstPass = skipped.splice(0, skipped.length)");
    const verdict = src.indexOf('unlistedSkipsFail("migrate")');
    const exit = src.lastIndexOf("process.exit(exitCode)");
    expect(retry).toBeGreaterThan(-1);
    expect(verdict).toBeGreaterThan(retry);
    expect(exit).toBeGreaterThan(verdict);
  });
});

describe("the D-3 dead index statements stay gone", () => {
  const DEAD = [
    "properties_fts_idx",
    "deals_fts_idx",
    "marketplace_listings_org_status_idx",
    "sequence_enrollments_org_idx",
    "note_payments_org_due_date_idx",
  ];
  it.each(DEAD)("no runtime statement creates %s", (name) => {
    expect(listing.filter((s) => s.text.includes(`"${name}"`) || new RegExp(`\\b${name}\\b`).test(s.text))).toEqual([]);
  });
});

describe("fullTextSearch.ts documents are the index expressions (D-3)", () => {
  // The planner uses an expression index only for an identical expression.
  const norm = (s: string) => s.replace(/\s+/g, "").toLowerCase();
  const src = stripComments(fs.readFileSync(path.join(ROOT, "server/services/fullTextSearch.ts"), "utf8"));
  const indexExpr = (name: string) => {
    const stmt = listing.find((s) => s.text.includes(`"${name}"`));
    expect(stmt, `${name} missing from migrate.mjs`).toBeDefined();
    const m = stmt!.text.match(/USING GIN \(\s*([\s\S]*)\)\s*$/);
    expect(m, `${name}: could not read its expression`).not.toBeNull();
    return norm(m![1]);
  };
  // The WHERE document is the expression immediately before `@@`.
  const whereDocs = (() => {
    const out: string[] = [];
    const rx = /to_tsvector\('simple', (?:(?!to_tsvector)[\s\S])*?\)\) @@/g;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(src))) out.push(norm(m[0].replace(/ @@$/, "")));
    return out;
  })();

  it("finds the three WHERE documents (vacuity floor)", () => {
    expect(whereDocs).toHaveLength(3);
  });
  it.each([
    ["leads_search_fts_idx", 0],
    ["properties_search_fts_idx", 1],
  ])("%s is exactly the search's WHERE document", (name, i) => {
    expect(whereDocs[i as number]).toBe(indexExpr(name as string));
  });
});
