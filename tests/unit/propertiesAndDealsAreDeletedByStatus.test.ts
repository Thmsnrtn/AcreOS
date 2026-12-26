/**
 * A deleted property or deal is one whose status says so. The `deleted_at`
 * columns of `properties` and `deals` are never written, so no read may trust
 * them.
 *
 * `storage.deleteProperty`, `bulkDeleteProperties` and `bulkDeleteDeals`
 * soft-delete by setting `status = 'deleted'` and nothing else. Both tables
 * carry a `deleted_at` column, but nothing in the server writes either one.
 * Every read that excluded deleted rows with `deleted_at IS NULL` therefore
 * excluded nothing: the subdivision rollup listed deleted lots, the subdivider
 * dashboard counted them, global search found deleted properties and deals,
 * the offline map packed them, the entity portfolio counted them, collateral
 * watch watched them, Pax's wholesale tool analysed them, and the growth,
 * fraud and disposition services read deleted deals as live.
 *
 * The rule has one canonical form, server/storage/liveBook.ts — `liveProperty()`
 * / `liveDeal()`, and `livePropertyAs(alias)` / `liveDealAs(alias)` for raw
 * SQL — which are the property and deal lists' own predicates. This gate reads
 * every server source with the TypeScript parser and fails on:
 *
 *   - any `<table>.deletedAt` expression on either table, however the table
 *     was imported (named, renamed or through a schema namespace);
 *   - any `deleted_at` that a template applies to either table, qualified by
 *     its alias or bare in a template whose only table it is.
 *
 * The parser never visits a comment, so the record of what was removed (this
 * header included) cannot read as the defect.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { listServerSources, parseSource, rel, REPO_ROOT } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// Walks the server tree through a shared helper; the coverage run does not fit it in 30s.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const TABLES = ["properties", "deals"] as const;
type Table = (typeof TABLES)[number];

/** Measured 2026-12-21: 1,822 server sources; templates naming `properties` 26, `deals` 12. */
const MIN_FILES = 1800;
const MIN_TEMPLATES: Record<Table, number> = { properties: 25, deals: 11 };

interface Finding { file: string; line: number; table: Table; shape: "builder" | "raw"; text: string }
type Bindings = { names: Map<string, Table>; namespaces: Set<string> };

function isSchemaModule(spec: string): boolean {
  return /(^|\/|@)shared\/schema(\/|$)|(^|\/)schema$/.test(spec);
}

function tableBindings(sf: ts.SourceFile): Bindings {
  const names = new Map<string, Table>();
  const namespaces = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    if (!isSchemaModule(st.moduleSpecifier.text)) continue;
    const b = st.importClause?.namedBindings;
    if (!b) continue;
    if (ts.isNamespaceImport(b)) namespaces.add(b.name.text);
    else
      for (const el of b.elements) {
        const imported = (el.propertyName ?? el.name).text;
        if ((TABLES as readonly string[]).includes(imported)) names.set(el.name.text, imported as Table);
      }
  }
  return { names, namespaces };
}

/** Which governed table `e` is, if any. */
function tableOf(e: ts.Expression, b: Bindings): Table | null {
  while (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) e = e.expression;
  if (ts.isIdentifier(e)) return b.names.get(e.text) ?? null;
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) && b.namespaces.has(e.expression.text)) {
    return (TABLES as readonly string[]).includes(e.name.text) ? (e.name.text as Table) : null;
  }
  return null;
}

/**
 * The literal text of a template. A `${…}` that is a governed table reads as
 * its SQL name (Drizzle's `FROM ${properties}`); any other bare identifier
 * reads as its own name, so another table interpolated the same way still
 * counts as a table; everything else becomes a neutral placeholder.
 */
function templateText(t: ts.TemplateLiteral, b: Bindings): string {
  if (ts.isNoSubstitutionTemplateLiteral(t)) return t.text;
  const sub = (e: ts.Expression) => {
    const table = tableOf(e, b);
    return table ? ` ${table} ` : ts.isIdentifier(e) ? ` ${e.text} ` : " $X ";
  };
  return t.head.text + t.templateSpans.map((s) => sub(s.expression) + s.literal.text).join("");
}

const TABLE_REF = /\b(?:from|join|update)\s+"?([a-z_][a-z0-9_]*)"?(?:\s+(?:as\s+)?(?!on\b|set\b|where\b|join\b|left\b|inner\b|right\b|group\b|order\b|limit\b|cross\b|full\b)([a-z][a-z0-9_]*))?/gi;

/** Each `deleted_at` a raw SQL text applies to a governed table, and which tables it names. */
function rawDeletedAt(text: string): { named: Set<Table>; hits: Array<{ table: Table; text: string }> } {
  const tables = new Set<string>();
  const aliases = new Map<string, Table>();
  const named = new Set<Table>();
  for (const m of text.matchAll(TABLE_REF)) {
    const table = m[1].toLowerCase();
    tables.add(table);
    if ((TABLES as readonly string[]).includes(table)) {
      named.add(table as Table);
      aliases.set(table, table as Table);
      if (m[2]) aliases.set(m[2].toLowerCase(), table as Table);
    }
  }
  const hits: Array<{ table: Table; text: string }> = [];
  if (named.size === 0) return { named, hits };
  for (const m of text.matchAll(/\b([a-z_][a-z0-9_]*)\s*\.\s*"?deleted_at\b/gi)) {
    const t = aliases.get(m[1].toLowerCase());
    if (t) hits.push({ table: t, text: m[0] });
  }
  if (tables.size === 1) {
    const only = [...named][0];
    for (const m of text.matchAll(/(?<![.\w"])"?deleted_at\b/gi)) hits.push({ table: only, text: m[0] });
  }
  return { named, hits };
}

type Acc = { findings: Finding[]; templates: Record<Table, number> };
const newAcc = (): Acc => ({ findings: [], templates: { properties: 0, deals: 0 } });

function scan(fileName: string, text: string, acc: Acc) {
  const sf = parseSource(fileName, text);
  const b = tableBindings(sf);
  const at = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const visit = (n: ts.Node) => {
    if (ts.isPropertyAccessExpression(n) && n.name.text === "deletedAt") {
      const table = tableOf(n.expression, b);
      if (table) acc.findings.push({ file: fileName, line: at(n), table, shape: "builder", text: n.getText(sf) });
    }
    if (ts.isTemplateExpression(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
      const r = rawDeletedAt(templateText(n, b));
      for (const t of r.named) acc.templates[t]++;
      for (const h of r.hits) acc.findings.push({ file: fileName, line: at(n), table: h.table, shape: "raw", text: h.text });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
}

function scanServer() {
  const files = listServerSources();
  const acc = newAcc();
  for (const f of files) scan(rel(f), fs.readFileSync(f, "utf8"), acc);
  return { files: files.length, ...acc };
}

function scanFixture(text: string) {
  const acc = newAcc();
  scan("fixture.ts", text, acc);
  return acc.findings;
}

describe("properties and deals are deleted by status; deleted_at is never written, so nothing reads it", () => {
  it("no server read filters either table on deleted_at", () => {
    const r = scanServer();
    expect(r.files).toBeGreaterThanOrEqual(MIN_FILES);
    for (const t of TABLES) expect(r.templates[t], `templates naming ${t}`).toBeGreaterThanOrEqual(MIN_TEMPLATES[t]);
    expect(r.findings.map((f) => `${f.file}:${f.line} [${f.table} ${f.shape}] ${f.text}`)).toEqual([]);
  });

  it("the premise holds: no server code writes either deleted_at", () => {
    // If a writer appears, deleted_at becomes a second representation of the
    // same fact and every reader must agree with status — revisit this gate.
    const offenders: string[] = [];
    for (const f of listServerSources()) {
      const text = fs.readFileSync(f, "utf8");
      const sf = parseSource(f, text);
      const b = tableBindings(sf);
      const visit = (n: ts.Node) => {
        if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "set") {
          // db.update(<properties>).set({ deletedAt: … })
          let inner: ts.Expression = n.expression.expression;
          while (ts.isCallExpression(inner) && ts.isPropertyAccessExpression(inner.expression)) {
            if (inner.expression.name.text === "update" && inner.arguments[0] && tableOf(inner.arguments[0], b)) {
              const arg = n.arguments[0];
              if (arg && ts.isObjectLiteralExpression(arg) && arg.properties.some((p) => p.name && ts.isIdentifier(p.name) && p.name.text === "deletedAt")) {
                offenders.push(rel(f));
              }
              break;
            }
            inner = inner.expression.expression;
          }
        }
        if (ts.isTemplateExpression(n) || ts.isNoSubstitutionTemplateLiteral(n)) {
          if (/\bupdate\s+"?(?:properties|deals)"?\b[\s\S]*\bset\b[\s\S]*\bdeleted_at\s*=/i.test(templateText(n, b))) offenders.push(rel(f));
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    expect(offenders).toEqual([]);
  });

  it("the canonical predicates are the property and deal lists' own rules", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "server/storage/liveBook.ts"), "utf8");
    const propertyList = fs.readFileSync(path.join(REPO_ROOT, "server/storage/propertyRepo.ts"), "utf8");
    const dealList = fs.readFileSync(path.join(REPO_ROOT, "server/storage/dealRepo.ts"), "utf8");
    expect(src).toMatch(/ne\(properties\.status,\s*"deleted"\)/);
    expect(propertyList).toMatch(/ne\(properties\.status,\s*"deleted"\)/);
    expect(src).toMatch(/notInArray\(deals\.status,\s*\[\.\.\.ADMINISTRATIVE_DEAL_STATUSES\]\)/);
    expect(dealList).toMatch(/notInArray\(deals\.status,\s*\[\.\.\.ADMINISTRATIVE_DEAL_STATUSES\]\)/);
  });

  describe("canaries: each shape the gate relies on goes red", () => {
    const imp = `import { properties, deals, leads } from "@shared/schema";\nimport { and, isNull, sql } from "drizzle-orm";\n`;
    it("builder predicate", () => {
      expect(scanFixture(imp + "const w = and(isNull(properties.deletedAt));")).toHaveLength(1);
    });
    it("renamed import", () => {
      expect(scanFixture(`import { properties as p } from "@shared/schema";\nconst w = p.deletedAt;`)).toHaveLength(1);
    });
    it("schema namespace import", () => {
      expect(scanFixture(`import * as schema from "../shared/schema";\nconst w = schema.properties.deletedAt;`)).toHaveLength(1);
    });
    it("drizzle column inside a sql template", () => {
      expect(scanFixture(imp + "const w = sql\x60${properties.deletedAt} IS NULL\x60;")).toHaveLength(1);
    });
    it("raw SQL, aliased", () => {
      expect(scanFixture(imp + "const q = sql\x60SELECT COUNT(*) FROM properties c WHERE c.parent_parcel_id = ${1} AND c.deleted_at IS NULL\x60;")).toHaveLength(1);
    });
    it("raw SQL, bare, properties the only table", () => {
      expect(scanFixture(imp + "const q = sql\x60\n  SELECT id FROM properties\n  WHERE organization_id = ${1}\n    AND deleted_at IS NULL\x60;")).toHaveLength(1);
    });
    it("raw SQL nested in a ${…} of another template", () => {
      expect(scanFixture(imp + "const q = sql\x60SELECT ${sql\x60(SELECT 1 FROM properties p WHERE p.deleted_at IS NULL)\x60} AS x\x60;")).toHaveLength(1);
    });
    it("Drizzle table interpolation, bare column", () => {
      expect(scanFixture(imp + "const q = sql\x60SELECT id FROM ${properties} WHERE deleted_at IS NULL\x60;")).toHaveLength(1);
    });
    it("deals: builder, aliased raw and Drizzle interpolation", () => {
      expect(scanFixture(imp + "const a = isNull(deals.deletedAt);\nconst q = sql\x60SELECT 1 FROM properties p LEFT JOIN deals d ON d.property_id = p.id WHERE d.deleted_at IS NULL\x60;\nconst r = sql\x60SELECT id FROM ${deals} WHERE deleted_at IS NULL\x60;").map((f) => f.table)).toEqual(["deals", "deals", "deals"]);
    });
    it("is not fooled by another table's deleted_at", () => {
      expect(scanFixture(imp + "const a = isNull(leads.deletedAt);\nconst q = sql\x60SELECT 1 FROM leads l JOIN properties p ON p.seller_id = l.id WHERE l.deleted_at IS NULL\x60;\nconst r = sql\x60SELECT id FROM leads WHERE deleted_at IS NULL\x60;\nconst s = sql\x60SELECT 1 FROM ${leads} JOIN properties ON properties.seller_id = ${leads}.id WHERE deleted_at IS NULL\x60;")).toEqual([]);
    });
    it("is not fooled by a comment", () => {
      expect(scanFixture(imp + "// isNull(properties.deletedAt) was removed\n/* sql\x60SELECT 1 FROM properties WHERE deleted_at IS NULL\x60 */\nconst x = 1;")).toEqual([]);
    });
  });
});
