/**
 * The sample-book markers are read from a leaf module, never across the
 * seeder's import cycle.
 *
 * The defect: sampleFilters.ts built its APN pattern at module load from
 * SAMPLE_APN_PREFIX, imported from sampleSeeder.ts. sampleSeeder imports
 * storage; storage reaches wholeBookReads / todayLeadFigures; those import
 * sampleFilters. In that cycle, a reader handed sampleSeeder's exports
 * before its body ran saw the prefix undefined, and every "not the sample
 * book" predicate (realDeal, realProperty, realNote, …) rendered
 * `LIKE 'undefined%'` — it matched nothing, so the sample book counted as
 * the customer's own (measured: a sample closed deal counted as the
 * customer's first closed deal, intermittently, when a fire-and-forget
 * import was still in flight).
 *
 * What this pins, over the whole population:
 *   1. sampleMarkers.ts imports and re-exports NOTHING — a leaf cannot sit
 *      in a cycle, so a reader of it always sees the markers defined;
 *   2. no server file takes a marker from sampleSeeder (static import,
 *      re-export, or a destructured dynamic import) — parsed with the
 *      TypeScript compiler, never scanned;
 *   3. every marker-reading predicate in sampleFilters renders the real
 *      marker, loaded seeder-first in a fresh module graph.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { listServerSources, parseSource, rel, REPO_ROOT } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// Walks the server tree through a shared helper; the coverage run does not fit it in 30s.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const MARKERS = ["SAMPLE_APN_PREFIX", "SAMPLE_APN_LIKE", "SAMPLE_LEAD_SOURCE", "SAMPLE_SEEDER_RECORDED_BY"] as const;
const LEAF = path.join(REPO_ROOT, "server/services/onboarding/sampleMarkers.ts");
const SEEDER = path.join(REPO_ROOT, "server/services/onboarding/sampleSeeder.ts");

/** Every module-specifier edge in a file: static imports, `export … from`, dynamic import(), require(). */
function moduleEdges(sf: ts.SourceFile): Array<{ spec: string; names: string[]; kind: string }> {
  const out: Array<{ spec: string; names: string[]; kind: string }> = [];
  const visit = (n: ts.Node) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const names: string[] = [];
      const b = n.importClause?.namedBindings;
      if (b && ts.isNamedImports(b)) for (const e of b.elements) names.push((e.propertyName ?? e.name).text);
      if (b && ts.isNamespaceImport(b)) names.push("*");
      out.push({ spec: n.moduleSpecifier.text, names, kind: "import" });
    } else if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      const names: string[] = [];
      if (n.exportClause && ts.isNamedExports(n.exportClause)) for (const e of n.exportClause.elements) names.push((e.propertyName ?? e.name).text);
      else names.push("*");
      out.push({ spec: n.moduleSpecifier.text, names, kind: "export-from" });
    } else if (ts.isCallExpression(n) && n.arguments.length > 0 && ts.isStringLiteral(n.arguments[0]) &&
      (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"))) {
      // The names a dynamic import is destructured into: `const { X } = await import("…")`.
      const names: string[] = ["*"];
      let p: ts.Node = n.parent;
      while (p && (ts.isAwaitExpression(p) || ts.isParenthesizedExpression(p))) p = p.parent;
      if (p && ts.isVariableDeclaration(p) && ts.isObjectBindingPattern(p.name)) {
        names.length = 0;
        for (const e of p.name.elements) {
          const key = e.propertyName ?? e.name;
          if (ts.isIdentifier(key)) names.push(key.text);
        }
      } else if (p && ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        // `({ X } = await import("…"))` — a destructuring ASSIGNMENT, not a declaration.
        let left: ts.Expression = p.left;
        while (ts.isParenthesizedExpression(left)) left = left.expression;
        if (ts.isObjectLiteralExpression(left)) {
          names.length = 0;
          for (const e of left.properties) {
            if (ts.isShorthandPropertyAssignment(e)) names.push(e.name.text);
            else if (ts.isPropertyAssignment(e) && ts.isIdentifier(e.name)) names.push(e.name.text);
          }
        }
      }
      out.push({ spec: n.arguments[0].text, names, kind: "dynamic" });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Does the file read `<anything>.<MARKER>` (a namespace or module-object read)? Parsed, so a comment never counts. */
function readsMarkerProperty(sf: ts.SourceFile): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isPropertyAccessExpression(n) && (MARKERS as readonly string[]).includes(n.name.text)) found = true;
    else if (ts.isElementAccessExpression(n) && ts.isStringLiteral(n.argumentExpression) && (MARKERS as readonly string[]).includes(n.argumentExpression.text)) found = true;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

function resolvesTo(fromFile: string, spec: string, target: string): boolean {
  if (!spec.startsWith(".")) return false;
  const base = path.resolve(path.dirname(fromFile), spec);
  return [base, `${base}.ts`, path.join(base, "index.ts")].includes(target);
}

describe("the sample markers are a leaf, and no server file reads them across the seeder's cycle", () => {
  const files = listServerSources();
  const parsed = new Map(files.map((f) => [f, parseSource(f, fs.readFileSync(f, "utf8"))]));
  const edgesByFile = new Map(files.map((f) => [f, moduleEdges(parsed.get(f)!)]));

  it("reads the whole server population (vacuity floor)", () => {
    expect(files.length).toBeGreaterThan(1500);
    expect(files).toContain(LEAF);
    expect(files).toContain(SEEDER);
  });

  it("sampleMarkers.ts imports, re-exports and requires nothing", () => {
    const edges = edgesByFile.get(LEAF)!;
    expect(edges, `sampleMarkers.ts must stay a leaf; it has ${JSON.stringify(edges)}`).toEqual([]);
  });

  it("no server file takes a marker from sampleSeeder — they read the leaf", () => {
    const offenders: string[] = [];
    const leafReaders: string[] = [];
    for (const [file, edges] of edgesByFile) {
      for (const e of edges) {
        if (file !== SEEDER && resolvesTo(file, e.spec, SEEDER)) {
          const taken = e.names.filter((n) => n === "*" || (MARKERS as readonly string[]).includes(n));
          // A namespace / bare dynamic import of the seeder can read a marker off the object.
          const readsMarkerOffNamespace = taken.includes("*") && readsMarkerProperty(parsed.get(file)!);
          const named = taken.filter((n) => n !== "*");
          if (named.length > 0 || readsMarkerOffNamespace) offenders.push(`${rel(file)} (${e.kind}: ${named.join(", ") || "namespace"})`);
        }
        if (resolvesTo(file, e.spec, LEAF) && e.names.some((n) => (MARKERS as readonly string[]).includes(n))) leafReaders.push(rel(file));
      }
    }
    expect(offenders, "read the markers from server/services/onboarding/sampleMarkers.ts").toEqual([]);
    // The readers this change moved onto the leaf — a parser that stopped
    // matching imports would read as "no offenders" too.
    for (const f of [
      "server/services/onboarding/sampleFilters.ts",
      "server/services/onboarding/sampleSeeder.ts",
      "server/services/onboarding/demoDataSeeder.ts",
      "server/services/marketNetworkContributor.ts",
      "server/storage/sampleSeedRepo.ts",
    ]) expect(leafReaders, f).toContain(f);
  });

  it("every marker predicate in sampleFilters renders the real marker, seeder loaded first", async () => {
    vi.resetModules();
    await import("../../server/services/onboarding/sampleSeeder");
    const markers = await import("../../server/services/onboarding/sampleMarkers");
    const filters = (await import("../../server/services/onboarding/sampleFilters")) as Record<string, unknown>;
    const dialect = new PgDialect();
    let rendered = 0;
    let carryingMarker = 0;
    for (const [name, fn] of Object.entries(filters)) {
      if (typeof fn !== "function" || fn.length !== 0) continue;
      const out = (fn as () => unknown)();
      if (!out || typeof out !== "object" || !("queryChunks" in (out as object))) continue;
      const q = dialect.sqlToQuery(out as Parameters<PgDialect["sqlToQuery"]>[0]);
      rendered++;
      for (const p of q.params) expect(String(p), `${name} renders an undefined marker`).not.toMatch(/undefined/);
      if (q.params.includes(markers.SAMPLE_APN_LIKE) || q.params.includes(markers.SAMPLE_LEAD_SOURCE) || q.params.includes(markers.SAMPLE_SEEDER_RECORDED_BY)) carryingMarker++;
    }
    expect(markers.SAMPLE_APN_LIKE).toBe("SAMPLE-%");
    // sampleFilters has well over a dozen zero-arg predicates; most carry a marker.
    expect(rendered).toBeGreaterThanOrEqual(12);
    expect(carryingMarker).toBeGreaterThanOrEqual(10);
  });
});
