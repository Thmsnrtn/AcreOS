/**
 * The customer bundle never carries the turf / JSTS geometry engine.
 *
 * One line — `import * as turf from "@turf/turf"` in the subdivision plan
 * editor, for two `buffer` calls and a `booleanWithin` — put JSTS in a customer
 * chunk. The geometry is computed on the server now
 * (POST /api/subdivision/setback-envelope). This keeps it there.
 *
 * WHAT IS READ
 *   Roots: every .ts/.tsx file under client/src (there is no .js there).
 *   Then: every module those reach, transitively, through a VALUE import that
 *   leaves client/src for other repository source (shared/, content/,
 *   packages/solene) — the client imports shared code freely, and shared/ already holds
 *   a module that imports turf (shared/landData/lineage.ts, server-side). A
 *   client import of that module would ship the engine just as surely as a
 *   direct import, with no forbidden name anywhere under client/src.
 *
 * HOW
 *   The TypeScript parser, not a text scan: import and export declarations,
 *   `import x = require()`, dynamic `import()` and `require()` calls are read
 *   from the syntax tree. A comment or a string that merely mentions the
 *   package is not an import and is never visited.
 *
 *   Under client/src, naming the package at all is refused — type-only
 *   imports included, so the rule is one a reviewer can hold in their head.
 *   Beyond client/src, only value imports are followed: `import type` is erased by
 *   the compiler and pulls nothing into a bundle.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.join(__dirname, "../..");
const CLIENT_SRC = path.join(ROOT, "client/src");

/** `@turf/anything`, `jsts`, `jsts/anything`. */
export function isGeometryEngine(specifier: string): boolean {
  return /^@turf\//.test(specifier) || specifier === "@turf" || specifier === "jsts" || specifier.startsWith("jsts/");
}

interface ModuleRef {
  specifier: string;
  /** How it was written, for the failure message. */
  form: "import" | "export-from" | "import-equals" | "dynamic-import" | "require";
  /** Erased by the compiler: `import type`, `export type`, or every binding marked `type`. */
  typeOnly: boolean;
  line: number;
}

const literalText = (node: ts.Node | undefined): string | null =>
  node && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : null;

/** Every module a source file names, read from its syntax tree. */
export function moduleRefs(fileName: string, source: string): ModuleRef[] {
  const kind = fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const refs: ModuleRef[] = [];
  const add = (specifier: string | null, form: ModuleRef["form"], typeOnly: boolean, node: ts.Node) => {
    if (specifier === null) return;
    refs.push({ specifier, form, typeOnly, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const named = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : null;
      const typeOnly =
        !!clause &&
        (clause.isTypeOnly || (!clause.name && !!named && named.length > 0 && named.every((e) => e.isTypeOnly)));
      add(literalText(node.moduleSpecifier), "import", typeOnly, node);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const named = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements : null;
      const typeOnly = node.isTypeOnly || (!!named && named.length > 0 && named.every((e) => e.isTypeOnly));
      add(literalText(node.moduleSpecifier), "export-from", typeOnly, node);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(literalText(node.moduleReference.expression), "import-equals", node.isTypeOnly, node);
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        add(literalText(node.arguments[0]), "dynamic-import", false, node);
      } else if (ts.isIdentifier(node.expression) && node.expression.text === "require" && node.arguments.length === 1) {
        add(literalText(node.arguments[0]), "require", false, node);
      }
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      // `typeof import("x")` / `import("x").T` in a type position.
      add(literalText(node.argument.literal), "import", true, node);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return refs;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/** The bundler's aliases that lead outside client/src (vite.config.ts `resolve.alias`). */
const ALIASES: Array<[string, string]> = [
  ["@shared", path.join(ROOT, "shared")],
  ["@content", path.join(ROOT, "content")],
  ["@acreos/solene", path.join(ROOT, "packages/solene/src/index.ts")],
];

/**
 * Resolve a specifier to a repository source file OUTSIDE client/src, or null
 * when it names a package, a client file (every one of which is already a
 * root) or something that is not TypeScript.
 */
function resolveOutsideClient(specifier: string, from: string): string | null {
  let base: string | null = null;
  for (const [alias, target] of ALIASES) {
    if (specifier === alias) base = target;
    else if (specifier.startsWith(`${alias}/`)) base = path.join(target, specifier.slice(alias.length + 1));
  }
  if (base === null && specifier.startsWith(".")) base = path.resolve(path.dirname(from), specifier);
  if (base === null) return null;
  if (base.startsWith(CLIENT_SRC + path.sep) || !base.startsWith(ROOT + path.sep)) return null;
  for (const c of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
    if (/\.(ts|tsx)$/.test(c) && existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

interface Finding {
  file: string;
  line: number;
  specifier: string;
  form: string;
  via?: string;
}

function scan(): { clientFiles: number; reachedOutside: string[]; refsRead: number; findings: Finding[] } {
  const roots = walk(CLIENT_SRC);
  const rel = (f: string) => path.relative(ROOT, f);
  const findings: Finding[] = [];
  const reached = new Map<string, string>(); // file outside client/src -> the file that first imported it
  const queue: string[] = [];
  let refsRead = 0;

  const read = (file: string, isClient: boolean) => {
    for (const ref of moduleRefs(file, readFileSync(file, "utf8"))) {
      refsRead++;
      if (isGeometryEngine(ref.specifier)) {
        // Under client/src: any mention. Beyond it: only what a bundler would follow.
        if (isClient || !ref.typeOnly) {
          findings.push({ file: rel(file), line: ref.line, specifier: ref.specifier, form: ref.form, via: isClient ? undefined : reached.get(file) });
        }
        continue;
      }
      if (ref.typeOnly) continue;
      const target = resolveOutsideClient(ref.specifier, file);
      if (target && !reached.has(target)) {
        reached.set(target, rel(file));
        queue.push(target);
      }
    }
  };

  for (const f of roots) read(f, true);
  while (queue.length) read(queue.pop()!, false);
  return { clientFiles: roots.length, reachedOutside: [...reached.keys()].map(rel), refsRead, findings };
}

describe("the parser reads every way a module can be named (canaries)", () => {
  const FORMS: Array<{ name: string; source: string; form: ModuleRef["form"]; specifier: string; typeOnly?: boolean }> = [
    { name: "namespace import", source: `import * as turf from "@turf/turf";`, form: "import", specifier: "@turf/turf" },
    { name: "named import", source: `import { buffer, booleanWithin } from "@turf/turf";`, form: "import", specifier: "@turf/turf" },
    { name: "single-function package", source: `import booleanWithin from "@turf/boolean-within";`, form: "import", specifier: "@turf/boolean-within" },
    { name: "default + named import", source: `import turf, { buffer } from '@turf/turf';`, form: "import", specifier: "@turf/turf" },
    { name: "side-effect import", source: `import "jsts";`, form: "import", specifier: "jsts" },
    { name: "deep jsts path", source: `import BufferOp from "jsts/org/locationtech/jts/operation/buffer/BufferOp.js";`, form: "import", specifier: "jsts/org/locationtech/jts/operation/buffer/BufferOp.js" },
    { name: "turf's vendored jsts", source: `import { BufferOp } from "@turf/jsts";`, form: "import", specifier: "@turf/jsts" },
    { name: "dynamic import", source: `const load = async () => (await import("@turf/turf")).buffer;`, form: "dynamic-import", specifier: "@turf/turf" },
    { name: "dynamic import, template literal", source: "const m = import(`@turf/buffer`);", form: "dynamic-import", specifier: "@turf/buffer" },
    { name: "re-export star", source: `export * from "@turf/turf";`, form: "export-from", specifier: "@turf/turf" },
    { name: "re-export named", source: `export { buffer as shrink } from "@turf/buffer";`, form: "export-from", specifier: "@turf/buffer" },
    { name: "re-export namespace", source: `export * as turf from "@turf/turf";`, form: "export-from", specifier: "@turf/turf" },
    { name: "require call", source: `const turf = require("@turf/turf");`, form: "require", specifier: "@turf/turf" },
    { name: "import-equals require", source: `import turf = require("@turf/turf");`, form: "import-equals", specifier: "@turf/turf" },
    { name: "multi-line import", source: `import {\n  buffer,\n  // within too\n  booleanWithin,\n} from\n  "@turf/turf";`, form: "import", specifier: "@turf/turf" },
    { name: "inside a JSX file", source: `import * as turf from "@turf/turf";\nexport const C = () => <div>{String(turf)}</div>;`, form: "import", specifier: "@turf/turf" },
    { name: "import type", source: `import type { Feature } from "@turf/helpers";`, form: "import", specifier: "@turf/helpers", typeOnly: true },
    { name: "inline type bindings only", source: `import { type Feature, type Polygon } from "@turf/helpers";`, form: "import", specifier: "@turf/helpers", typeOnly: true },
    { name: "export type", source: `export type { Feature } from "@turf/helpers";`, form: "export-from", specifier: "@turf/helpers", typeOnly: true },
    { name: "type-position import()", source: `type T = import("@turf/helpers").Feature;`, form: "import", specifier: "@turf/helpers", typeOnly: true },
  ];

  for (const f of FORMS) {
    it(`${f.name}`, () => {
      const refs = moduleRefs(f.name.includes("JSX") ? "x.tsx" : "x.ts", f.source);
      const hits = refs.filter((r) => isGeometryEngine(r.specifier));
      expect(hits, `not read: ${f.source}`).toHaveLength(1);
      expect(hits[0].form).toBe(f.form);
      expect(hits[0].specifier).toBe(f.specifier);
      expect(hits[0].typeOnly).toBe(f.typeOnly ?? false);
    });
  }

  it("a mixed import with one value binding is a value import", () => {
    const [ref] = moduleRefs("x.ts", `import { type Feature, buffer } from "@turf/turf";`);
    expect(ref.typeOnly).toBe(false);
  });

  it("a mention in a comment, a string or a template is not an import", () => {
    const source = [
      `// import * as turf from "@turf/turf"; — removed, the server computes this`,
      `/* import("jsts") was here */`,
      `/** require("@turf/turf") */`,
      `const note = 'import * as turf from "@turf/turf"';`,
      "const tpl = `require(\"jsts\") ${1}`;",
      `const pkg = "@turf/turf";`,
      `const s = "http://x/*"; // not a block comment: import "jsts"`,
      `export const el = "<a>import('@turf/turf')</a>";`,
    ].join("\n");
    expect(moduleRefs("x.ts", source)).toEqual([]);
  });

  it("names only the geometry engine, not its neighbours", () => {
    for (const s of ["@turf/turf", "@turf/buffer", "@turf/jsts", "jsts", "jsts/dist/jsts.min.js"]) expect(isGeometryEngine(s), s).toBe(true);
    for (const s of ["turf-ish", "@turfx/turf", "jsts-like", "my-jsts", "@mapbox/mapbox-gl-draw", "maplibre-gl", "./turf", "@/lib/jsts"]) expect(isGeometryEngine(s), s).toBe(false);
  });
});

describe("no file the customer bundle is built from imports the geometry engine", () => {
  const result = scan();

  it("read a real population (vacuity floors)", () => {
    // Measured 2026-12-05: 999 client files, 89 modules reached outside client/src, 9,384 module references.
    expect(result.clientFiles, "client/src files scanned").toBeGreaterThan(900);
    expect(result.reachedOutside.length, "modules reached outside client/src").toBeGreaterThan(60);
    expect(result.refsRead, "module references read").toBeGreaterThan(8_000);
    // Each alias that leaves client/src is actually followed.
    expect(result.reachedOutside.some((f) => f.startsWith("shared/")), "nothing reached under shared/").toBe(true);
  });

  it("the walk goes where the editor's imports go", () => {
    // The file that carried the import is in the population, the parser reads
    // its imports, and the shared contract it now uses is reached through it.
    const editor = path.join(CLIENT_SRC, "components/parcels/subdivision-plan-editor.tsx");
    const refs = moduleRefs(editor, readFileSync(editor, "utf8"));
    expect(refs.map((r) => r.specifier)).toContain("@mapbox/mapbox-gl-draw");
    const hook = path.join(CLIENT_SRC, "hooks/use-setback-envelope.ts");
    const hookRefs = moduleRefs(hook, readFileSync(hook, "utf8"));
    expect(hookRefs.some((r) => r.specifier === "@shared/subdivision/setbackEnvelope" && !r.typeOnly)).toBe(true);
    expect(resolveOutsideClient("@shared/subdivision/setbackEnvelope", hook)).toBe(path.join(ROOT, "shared/subdivision/setbackEnvelope.ts"));
    expect(result.reachedOutside).toContain("shared/subdivision/setbackEnvelope.ts");
  });

  it("the shared module that does import turf is not reachable from the client", () => {
    // shared/landData/lineage.ts imports @turf/turf for the server. If the
    // walk reached it, the finding below would name it; this pins that the
    // reason it is not found is that it is not reached, not that it is unread.
    const lineage = path.join(ROOT, "shared/landData/lineage.ts");
    const refs = moduleRefs(lineage, readFileSync(lineage, "utf8"));
    expect(refs.some((r) => isGeometryEngine(r.specifier) && !r.typeOnly), "lineage.ts no longer imports turf — pick another witness").toBe(true);
    expect(result.reachedOutside).not.toContain("shared/landData/lineage.ts");
  });

  it("no @turf/* or jsts import under client/src, or in shared code the client reaches", () => {
    const report = result.findings.map(
      (f) => `${f.file}:${f.line} ${f.form} "${f.specifier}"${f.via ? ` (reached from ${f.via})` : ""}`,
    );
    expect(
      report,
      "The geometry engine is server-side. Ask POST /api/subdivision/setback-envelope (or add a server computation) instead of importing it into the browser.",
    ).toEqual([]);
  });
});
