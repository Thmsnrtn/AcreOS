/**
 * No job issues course certificates or sends the "Certificate Issued" email
 * (founder ruling 2026-12-17, batch B item 1, #1043 7815436838).
 *
 * The certification product was killed (#1413), and the course-table drop
 * was declined, so the tables stay. That left `runCourseCompletionCheck`
 * registered: a daily job that marked enrollments complete, wrote
 * `certificate_verification` rows and emailed learners "Certificate Issued".
 * It was dormant only because SES was unconfigured; configuring SES for any
 * other reason would have woken it. The job is retired: its registration,
 * its roster entry and its module are gone.
 *
 * This gate guards the BEHAVIOUR, not the names. It parses every non-test
 * server and shared source and fails on:
 *
 *   1. any write (insert / update / delete) to the `certificateVerification`
 *      table, under whatever local name it is bound to — a named import, an
 *      aliased import, a destructured dynamic import, or a namespace member
 *      (`schema.certificateVerification`);
 *   2. raw SQL that writes `certificate_verification`;
 *   3. a string or template literal carrying "Certificate Issued" (any case),
 *      the email the job sent;
 *   4. an import of a module named `courseCompletion*`;
 *   5. a JOB_ROSTER entry for course completion.
 *
 * It is a parse: comments are never visited, so this file's own prose and
 * the retirement notes elsewhere cannot trip it. Reading the verification
 * table (a certificate lookup) stays allowed.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, it, expect, vi } from "vitest";
import { listServerSources, parseSource, rel, REPO_ROOT } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { JOB_ROSTER } from "../../server/jobs/jobRegistry";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const TABLE = "certificateVerification";
const SCHEMA_MODULE = /^(@shared\/schema|(?:\.\.?\/)+(?:[\w-]+\/)*shared\/schema(?:\.ts)?)$/;
const WRITE_METHODS = new Set(["insert", "update", "delete"]);
const SQL_WRITE = /\b(?:insert\s+into|update|delete\s+from)\s+"?certificate_verification"?\b/i;
const CERT_EMAIL = /certificate\s+issued/i;
const COURSE_JOB_MODULE = /(?:^|\/)courseCompletion[\w-]*(?:\.[jt]s)?$/;

type Kind = "table-write" | "sql-write" | "email-literal" | "job-module-import";
interface Finding {
  file: string;
  line: number;
  kind: Kind;
}

function isSchemaImportCall(e: ts.Expression | undefined): boolean {
  if (!e) return false;
  if (ts.isAwaitExpression(e)) e = e.expression;
  return (
    ts.isCallExpression(e) &&
    e.expression.kind === ts.SyntaxKind.ImportKeyword &&
    e.arguments.length > 0 &&
    ts.isStringLiteral(e.arguments[0]) &&
    SCHEMA_MODULE.test(e.arguments[0].text)
  );
}

/** Local names bound to the table, and namespace names bound to the schema. */
function bindings(sf: ts.SourceFile): { names: Set<string>; namespaces: Set<string> } {
  const names = new Set<string>();
  const namespaces = new Set<string>();
  const visit = (n: ts.Node) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && SCHEMA_MODULE.test(n.moduleSpecifier.text)) {
      const nb = n.importClause?.namedBindings;
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) if ((el.propertyName ?? el.name).text === TABLE) names.add(el.name.text);
      } else if (nb && ts.isNamespaceImport(nb)) namespaces.add(nb.name.text);
    }
    if (ts.isVariableDeclaration(n) && isSchemaImportCall(n.initializer)) {
      if (ts.isObjectBindingPattern(n.name)) {
        for (const el of n.name.elements) {
          const prop = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : ts.isIdentifier(el.name) ? el.name.text : "";
          if (prop === TABLE && ts.isIdentifier(el.name)) names.add(el.name.text);
        }
      } else if (ts.isIdentifier(n.name)) namespaces.add(n.name.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { names, namespaces };
}

function isTableRef(e: ts.Expression, b: { names: Set<string>; namespaces: Set<string> }): boolean {
  if (ts.isIdentifier(e)) return b.names.has(e.text);
  return (
    ts.isPropertyAccessExpression(e) &&
    e.name.text === TABLE &&
    ts.isIdentifier(e.expression) &&
    b.namespaces.has(e.expression.text)
  );
}

export function scanSource(fileName: string, text: string): Finding[] {
  const sf = parseSource(fileName, text);
  const b = bindings(sf);
  const out: Finding[] = [];
  const at = (n: ts.Node, kind: Kind) =>
    out.push({ file: fileName, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, kind });
  const visit = (n: ts.Node) => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      WRITE_METHODS.has(n.expression.name.text) &&
      n.arguments.length > 0 &&
      isTableRef(n.arguments[0], b)
    )
      at(n, "table-write");
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      if (SQL_WRITE.test(n.text)) at(n, "sql-write");
      if (CERT_EMAIL.test(n.text)) at(n, "email-literal");
    }
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && COURSE_JOB_MODULE.test(n.moduleSpecifier.text))
      at(n, "job-module-import");
    if (
      ts.isCallExpression(n) &&
      n.expression.kind === ts.SyntaxKind.ImportKeyword &&
      n.arguments.length > 0 &&
      ts.isStringLiteral(n.arguments[0]) &&
      COURSE_JOB_MODULE.test(n.arguments[0].text)
    )
      at(n, "job-module-import");
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const FILES = [
  ...listServerSources(),
  ...listServerSources(path.join(REPO_ROOT, "shared")),
];
const FILE_FLOOR = 1800;

describe("no job issues course certificates or sends the certificate email", () => {
  it("reads the whole server + shared population (floor)", () => {
    expect(FILES.length).toBeGreaterThanOrEqual(FILE_FLOOR);
    expect(FILES.some((f) => rel(f) === "server/jobs/runScheduledJobs.ts")).toBe(true);
    expect(FILES.some((f) => rel(f) === "shared/schema/compliance.ts")).toBe(true);
  });

  it("the table the gate guards still exists in the schema (the gate is not vacuous)", () => {
    const schema = fs.readFileSync(path.join(REPO_ROOT, "shared/schema/compliance.ts"), "utf8");
    expect(schema).toMatch(/export const certificateVerification\s*=\s*pgTable\(\s*"certificate_verification"/);
  });

  it("no source writes certificate_verification, sends the certificate email, or imports a course-completion job", () => {
    const findings = FILES.flatMap((f) => scanSource(rel(f), fs.readFileSync(f, "utf8")));
    expect(findings.map((x) => `${x.file}:${x.line} ${x.kind}`)).toEqual([]);
  });

  it("the retired module is gone", () => {
    expect(fs.existsSync(path.join(REPO_ROOT, "server/jobs/courseCompletionCheck.ts"))).toBe(false);
  });

  it("JOB_ROSTER has no course-completion job", () => {
    expect(JOB_ROSTER.length).toBeGreaterThan(50);
    expect(JOB_ROSTER.filter((e) => /(^|_)course(_|$)|certificat/i.test(e.name)).map((e) => e.name)).toEqual([]);
  });
});

describe("canaries: each forbidden shape is detected", () => {
  const kinds = (src: string) => scanSource("server/fixture.ts", src).map((f) => f.kind);

  it("a named-import insert", () => {
    expect(kinds(`import { certificateVerification } from "@shared/schema";\nawait db.insert(certificateVerification).values({});`)).toEqual(["table-write"]);
  });
  it("an aliased-import update", () => {
    expect(kinds(`import { certificateVerification as cv } from "@shared/schema";\nawait db.update(cv).set({});`)).toEqual(["table-write"]);
  });
  it("a relative schema path delete", () => {
    expect(kinds(`import { certificateVerification } from "../../shared/schema";\nawait tx.delete(certificateVerification);`)).toEqual(["table-write"]);
  });
  it("a destructured dynamic import", () => {
    expect(kinds(`const { certificateVerification: c } = await import("@shared/schema");\nawait db.insert(c).values({});`)).toEqual(["table-write"]);
  });
  it("a namespace member", () => {
    expect(kinds(`import * as schema from "@shared/schema";\nawait db.insert(schema.certificateVerification).values({});`)).toEqual(["table-write"]);
  });
  it("raw SQL", () => {
    expect(kinds("await db.execute(sql`INSERT INTO certificate_verification (verification_hash) VALUES (${h})`);")).toEqual(["sql-write"]);
  });
  it("the email subject in a template", () => {
    expect(kinds("const subject = `Certificate Issued: ${title}`;")).toEqual(["email-literal"]);
  });
  it("a static and a dynamic import of a course-completion job", () => {
    expect(kinds(`import { run } from "./courseCompletionCheck";\nconst m = await import("../jobs/courseCompletionCheck");`)).toEqual([
      "job-module-import",
      "job-module-import",
    ]);
  });
  it("comments and reads are not findings", () => {
    expect(
      kinds(
        `// db.insert(certificateVerification) — "Certificate Issued" — import("./courseCompletionCheck")\n` +
          `import { certificateVerification } from "@shared/schema";\n` +
          `const rows = await db.select().from(certificateVerification);`,
      ),
    ).toEqual([]);
  });
  it("an unrelated table's write is not a finding", () => {
    expect(kinds(`import { certificateVerification, leads } from "@shared/schema";\nawait db.insert(leads).values({});`)).toEqual([]);
  });
});
