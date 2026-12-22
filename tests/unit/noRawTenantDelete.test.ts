/**
 * Founder ruling 14 (2026-12-21): one deletion door for tenants, no bypass.
 * A real tenant is deleted only by erasure (`eraseTenant` in gdprService, the
 * tenant half of `eraseDsarSubject`, reached from DELETE /api/tenants/:id and
 * the founder DSAR route). No code path issues a
 * raw delete against the tenants table.
 *
 * There is ONE raw tenant delete by design: the sample seeder removing the
 * rows it wrote itself (`deleteSampleTenant`). Its predicate carries the
 * sample marker (`source_channel = 'sample_data'`), so it cannot remove a
 * real person. This test pins that the site is the only one and that it keeps
 * the marker.
 *
 * Population: every .ts/.tsx/.mjs/.js file under server/, shared/ and
 * scripts/, comments stripped. The shapes a tenant row delete can take:
 *   - Drizzle:   `<x>.delete(tenants)` (db, tx, any receiver, any spacing);
 *   - raw SQL:   `DELETE FROM tenants` / `DELETE FROM "tenants"`;
 *   - an alias:  `tenants as <name>` on an import, which would let a delete
 *     name the table under another identifier. It is refused outright.
 * Each shape has a canary below, so a scan that stops matching one fails here
 * before it can pass over the codebase.
 *
 * The behaviour itself (refusals inside the window and under hold, erasure
 * past it) is proved against a real database in
 * tenantDeleteGoesThroughErasure.realdb.test.ts.
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = resolve(__dirname, "../..");
const DIRS = ["server", "shared", "scripts"];
const EXT = /\.(ts|tsx|mjs|js)$/;

const SHAPES: Record<string, RegExp> = {
  drizzleDelete: /\.delete\(\s*tenants\s*\)/g,
  sqlDelete: /\bDELETE\s+FROM\s+"?tenants"?(?![\w])/gi,
  importAlias: /\btenants\s+as\s+\w+/g,
};

/** The one allowed site, and the statement text it must carry. */
const SAMPLE_SITE = "server/storage/sampleSeedRepo.ts";
const SAMPLE_MARKER = /eq\(\s*tenants\.sourceChannel\s*,\s*"sample_data"\s*\)/;

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (EXT.test(name)) out.push(p);
  }
  return out;
}

type Hit = { file: string; shape: string; index: number };

function scan(file: string, src: string): Hit[] {
  const hits: Hit[] = [];
  for (const [shape, re] of Object.entries(SHAPES)) {
    for (const m of src.matchAll(re)) hits.push({ file, shape, index: m.index ?? 0 });
  }
  return hits;
}

const FILES = DIRS.flatMap((d) => walk(join(ROOT, d)));
const HITS = FILES.flatMap((f) => scan(relative(ROOT, f), stripComments(readFileSync(f, "utf8"))));

describe("no raw tenant delete (ruling 14)", () => {
  it("reads the population (vacuity: a moved tree cannot pass as an empty one)", () => {
    expect(FILES.length).toBeGreaterThan(1000);
    expect(FILES.some((f) => f.endsWith("server/routes-rentals.ts"))).toBe(true);
    expect(FILES.some((f) => f.endsWith(SAMPLE_SITE))).toBe(true);
  });

  it("the only raw tenant delete is the sample seeder's, and nothing else names the table in a delete", () => {
    const stray = HITS.filter((h) => !(h.file === SAMPLE_SITE && h.shape === "drizzleDelete"));
    expect(stray).toEqual([]);
    expect(HITS.filter((h) => h.file === SAMPLE_SITE)).toHaveLength(1);
  });

  it("the sample seeder's delete keeps the sample marker in its predicate", () => {
    const src = stripComments(readFileSync(join(ROOT, SAMPLE_SITE), "utf8"));
    const at = src.search(SHAPES.drizzleDelete);
    expect(at).toBeGreaterThan(-1);
    const statement = src.slice(at, src.indexOf(";", at));
    expect(statement).toMatch(SAMPLE_MARKER);
  });

  it("the tenant delete route no longer issues a delete itself, and erases instead", () => {
    const src = stripComments(readFileSync(join(ROOT, "server/routes-rentals.ts"), "utf8"));
    const start = src.indexOf('app.delete("/api/tenants/:id"');
    expect(start).toBeGreaterThan(-1);
    const next = src.indexOf("app.", start + 10);
    const handler = src.slice(start, next === -1 ? undefined : next);
    expect(handler).toMatch(/eraseTenant\(/);
    expect(handler).toMatch(/ownTenantErasureSubject\(/);
    // The registration itself is `app.delete(`; the body after it must not delete.
    expect(handler.slice('app.delete('.length)).not.toMatch(/\.delete\(/);
  });
});

describe("canaries: each shape is still matched", () => {
  const cases: Array<[string, string]> = [
    ["drizzleDelete", "await db.delete(tenants).where(eq(tenants.id, id));"],
    ["drizzleDelete", "await tx.delete( tenants )"],
    ["sqlDelete", "await db.execute(sql`DELETE FROM tenants WHERE id = ${id}`);"],
    ["sqlDelete", 'pool.query(\'delete from "tenants" where id = $1\', [id]);'],
    ["importAlias", 'import { tenants as t } from "@shared/schema";'],
  ];
  for (const [shape, code] of cases) {
    it(`${shape}: ${code}`, () => {
      expect(scan("canary.ts", code).map((h) => h.shape)).toContain(shape);
    });
  }

  it("does not mistake a lookalike table for tenants", () => {
    expect(scan("canary.ts", "db.delete(leaseTenants); sql`DELETE FROM tenant_screenings`")).toEqual([]);
  });

  it("a comment naming the old delete is not a hit (comments are stripped first)", () => {
    const src = stripComments("// the route used to run db.delete(tenants)\nconst x = 1;");
    expect(scan("canary.ts", src)).toEqual([]);
  });
});
