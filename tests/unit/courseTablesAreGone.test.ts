/**
 * The Academy course tables are GONE from the code (founder ruling
 * 2026-12-17: "drop the course tables after checking they are empty").
 *
 * Migration 0328 removes the physical tables only when they are empty
 * (courseTablesDropOnlyWhenEmpty.realdb.test.ts). This pins the code half, so
 * nothing can quietly start reading or writing them again — which would make
 * the next release's 0328 run find rows and leave them in place, or, on a
 * database where they were already dropped, 500 at the first query:
 *
 *   1. no shared/ module declares a pgTable for any of the three (the table
 *      NAME passed to pgTable( is parsed, so renaming the export cannot hide
 *      a redeclaration);
 *   2. no production module under server/, client/src or shared/ names the
 *      table in a SQL string or imports a course binding from the schema;
 *   3. the certificate-email job that read them is deleted and nothing
 *      registers it;
 *   4. the DSAR export no longer lists course_enrollments as a domain.
 *
 * Every source is read with comments stripped, so the removal notes left in
 * marketplace.ts, systemOrg.ts and migrate.mjs cannot satisfy or trip it.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// Walks every source file under server/, client/src and shared/.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const TABLES = ["courses", "course_modules", "course_enrollments"];
const BINDINGS = ["courses", "courseModules", "courseEnrollments", "insertCourseSchema", "insertCourseModuleSchema", "insertCourseEnrollmentSchema"];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of fs.readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

const PRODUCTION = ["server", "client/src", "shared"]
  .flatMap((d) => walk(path.join(ROOT, d)))
  .filter((p) => !/\.test\.tsx?$/.test(p));
const read = (p: string) => stripComments(fs.readFileSync(p, "utf8"));
const rel = (p: string) => path.relative(ROOT, p).replace(/\\/g, "/");

describe("the Academy course tables are gone from the code", () => {
  it("reads the population it claims to (vacuity floor)", () => {
    expect(PRODUCTION.length).toBeGreaterThan(1500);
    const schemaFiles = PRODUCTION.filter((p) => rel(p).startsWith("shared/schema"));
    expect(schemaFiles.length).toBeGreaterThan(30);
    // The pgTable parser must actually see declarations, or rule 1 passes over nothing.
    const declared = schemaFiles.flatMap((p) => [...read(p).matchAll(/\bpgTable\(\s*["'`]([a-z0-9_]+)["'`]/g)].map((m) => m[1]));
    expect(declared.length).toBeGreaterThan(700);
    expect(declared).toContain("tutor_sessions");
  });

  it("no shared module declares a pgTable for any course table", () => {
    const hits: string[] = [];
    for (const p of PRODUCTION.filter((f) => rel(f).startsWith("shared/"))) {
      for (const m of read(p).matchAll(/\bpgTable\(\s*["'`]([a-z0-9_]+)["'`]/g)) {
        if (TABLES.includes(m[1])) hits.push(`${rel(p)}: ${m[1]}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("no production module names a course table in SQL or imports a course binding", () => {
    const sqlName = new RegExp(`\\b(?:FROM|JOIN|INTO|UPDATE|TABLE)\\s+"?(?:${TABLES.join("|")})"?\\b`, "i");
    const binding = new RegExp(`\\b(?:${BINDINGS.join("|")})\\b`);
    const hits: string[] = [];
    for (const p of PRODUCTION) {
      const src = read(p);
      if (sqlName.test(src)) hits.push(`${rel(p)}: SQL names a course table`);
      for (const m of src.matchAll(/\bimport\s*(?:type\s*)?\{([^}]*)\}\s*from\s*["']([^"']+)["']/g)) {
        if (/schema/.test(m[2]) && binding.test(m[1])) hits.push(`${rel(p)}: imports ${m[1].trim()} from ${m[2]}`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("the certificate-email job is deleted and nothing registers it (file, starter or roster name)", () => {
    expect(fs.existsSync(path.join(ROOT, "server/jobs/courseCompletionCheck.ts"))).toBe(false);
    const offenders = PRODUCTION.filter((p) => /courseCompletionCheck|startCourseCompletion|course_completion_check/.test(read(p))).map(rel);
    expect(offenders).toEqual([]);
  });

  it("the DSAR export no longer lists a course table", () => {
    const src = read(path.join(ROOT, "shared/privacy/dsarDomains.ts"));
    expect(src.length).toBeGreaterThan(200);
    for (const t of TABLES) expect(src).not.toMatch(new RegExp(`["'\`]${t}["'\`]`));
  });
});
