/**
 * Bar (g), tax_lien_deed, claims pass T-2: "bring in your certificates".
 *
 * The onboarding data step for a tax investor tells them to "Load sample data
 * to see the workspace live, then bring in your certificates". The Tax (g)
 * re-pass of 2026-12-18 found the capability true — bulk CSV import landed as
 * #1468 — but no register line in scripts/audit-public-claims.ts traced the
 * sentence, so Tax (g) could not be graded PROVEN.
 *
 * This pin does not stop at "the line exists". The truth engine credits a
 * claim token to the FIRST source that contains it anywhere, so the audit's
 * own OK for this claim is satisfied by unrelated paragraphs (the /trust
 * arbitration source supplies "bring"). Here the claim is verified against
 * the T-2 source ALONE, and each scope statement in that source is checked
 * against the code it describes: the row cap, CSV only, owner/admin only,
 * the shared decision, all-or-nothing, and the refused columns.
 */
import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { verifyClaim } from "../../server/services/truth-engine";
import { TAX_CERT_IMPORT_MAX_ROWS } from "../../server/services/tax/createTaxCertificate";
import { REDEMPTION_CLOCK_ROLES } from "../../server/services/tax/certificateClock";
import { stripComments } from "../helpers/stripComments";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => readFileSync(path.join(ROOT, rel), "utf8");
const AUDIT = "scripts/audit-public-claims.ts";
const SURFACE = "client/src/data/onboarding-verticals-data.ts";
const ANCHOR = "bring in your certificates";
const ROUTES = "server/routes-tax-certificates.ts";
const SERVICE = "server/services/tax/createTaxCertificate.ts";
const DIALOG = "client/src/components/tax/ImportCertificatesDialog.tsx";
const IMPORT_TEST = "tests/unit/taxCertificateImport.test.ts";

/** Every string a file renders: literals and template pieces, whitespace-normalised. */
function literals(rel: string): string[] {
  const kind = rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(rel, read(rel), ts.ScriptTarget.Latest, true, kind);
  const out: string[] = [];
  sf.forEachChild(function walk(n): void {
    if (ts.isStringLiteralLike(n)) out.push(n.text);
    else if (ts.isTemplateExpression(n)) {
      out.push(n.head.text);
      for (const s of n.templateSpans) out.push(s.literal.text);
    } else if (ts.isJsxText(n)) out.push(n.text);
    ts.forEachChild(n, walk);
  });
  return out.map((l) => l.replace(/\s+/g, " "));
}

/** The register, read by parse: CLAIMS entries and buildSources() entries, as property maps. */
function register(): { claims: Record<string, string>[]; sources: Record<string, string>[] } {
  const sf = ts.createSourceFile(AUDIT, read(AUDIT), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const props = (o: ts.ObjectLiteralExpression) => {
    const m: Record<string, string> = {};
    for (const p of o.properties) {
      if (!ts.isPropertyAssignment(p) || !ts.isIdentifier(p.name)) continue;
      const v = p.initializer;
      if (ts.isStringLiteralLike(v)) m[p.name.text] = v.text;
    }
    return m;
  };
  const claims: Record<string, string>[] = [];
  const sources: Record<string, string>[] = [];
  sf.forEachChild(function walk(n): void {
    if (ts.isVariableDeclaration(n) && n.name.getText() === "CLAIMS" && n.initializer && ts.isArrayLiteralExpression(n.initializer)) {
      for (const e of n.initializer.elements) if (ts.isObjectLiteralExpression(e)) claims.push(props(e));
    }
    if (ts.isFunctionDeclaration(n) && n.name?.text === "buildSources") {
      n.forEachChild(function inner(m): void {
        if (ts.isObjectLiteralExpression(m) && m.properties.some((p) => p.name?.getText() === "ref")) sources.push(props(m));
        ts.forEachChild(m, inner);
      });
    }
    ts.forEachChild(n, walk);
  });
  return { claims, sources };
}

/** One route registration's argument list, by path literal, read by parse. */
function routeArgs(routePath: string): ts.NodeArray<ts.Expression> | undefined {
  const sf = ts.createSourceFile(ROUTES, read(ROUTES), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found: ts.NodeArray<ts.Expression> | undefined;
  sf.forEachChild(function walk(n): void {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      n.expression.name.text === "post" &&
      n.arguments[0] &&
      ts.isStringLiteralLike(n.arguments[0]) &&
      n.arguments[0].text === routePath
    ) {
      found = n.arguments;
    }
    ts.forEachChild(n, walk);
  });
  return found;
}

const norm = (s: string) => s.replace(/\s+/g, " ");

describe("tax_lien_deed (g) T-2: 'bring in your certificates' is a register line", () => {
  const { claims, sources } = register();
  const entry = claims.find((c) => c.anchor === ANCHOR);
  const t2 = sources.filter((s) => /\bT-2\b/.test(s.name ?? ""));

  it("the register parses (vacuity)", () => {
    expect(claims.length).toBeGreaterThan(25);
    expect(sources.length).toBeGreaterThan(25);
  });

  it("the line is registered as in-app copy, and the onboarding step renders its anchor", () => {
    expect(entry, "no register line carries this anchor").toBeDefined();
    expect(entry!.surface).toBe("inapp");
    expect(literals(SURFACE).some((l) => l.includes(ANCHOR)), `anchor not rendered by ${SURFACE}`).toBe(true);
  });

  it("exactly one T-2 source backs it, and every file it cites exists", () => {
    expect(t2.length).toBe(1);
    const files = t2[0].ref.match(/[\w./-]+\.(?:ts|tsx)\b/g) ?? [];
    expect(files.length, "the T-2 source cites no file").toBeGreaterThanOrEqual(5);
    for (const f of files) {
      const rel = f.includes("/") ? f : `tests/unit/${f}`;
      expect(existsSync(path.join(ROOT, rel)), `cites missing ${rel}`).toBe(true);
    }
  });

  it("the claim verifies against the T-2 source ALONE, not on borrowed tokens", async () => {
    const r = await verifyClaim(entry!.claim, [{ name: t2[0].name, ref: t2[0].ref, content: t2[0].content }]);
    expect(r.unmatchedTokens).toEqual([]);
    expect(r.verified).toBe(true);
  });
});

describe("tax_lien_deed (g) T-2: what the source states is what the code does", () => {
  const content = norm(register().sources.find((s) => /\bT-2\b/.test(s.name ?? ""))?.content ?? "");
  const routes = stripComments(read(ROUTES));
  const service = stripComments(read(SERVICE));

  it("the row cap the source states is the cap the import enforces", () => {
    expect(content).toContain(`at most ${TAX_CERT_IMPORT_MAX_ROWS.toLocaleString("en-US")} rows per import`);
    expect(routes).toMatch(/rows\.length > TAX_CERT_IMPORT_MAX_ROWS/);
  });

  it("CSV only: the dialog accepts nothing else", () => {
    expect(content).toContain("CSV only");
    const accepts = literals(DIALOG).filter((l) => /^\.csv/.test(l));
    expect(accepts).toEqual([".csv,text/csv"]);
  });

  it("owner or admin only: both import routes carry the redemption-clock role guard", () => {
    expect(content).toContain("owner or admin only");
    expect([...REDEMPTION_CLOCK_ROLES].sort()).toEqual(["admin", "owner"]);
    expect(routes).toMatch(/const ownerOrAdmin = requireRole\(\[\.\.\.REDEMPTION_CLOCK_ROLES\]\)/);
    for (const p of ["/api/tax-certificates/import/preview", "/api/tax-certificates/import"]) {
      const args = routeArgs(p);
      expect(args, `${p} is not registered`).toBeDefined();
      expect(args!.map((a) => a.getText()), p).toContain("ownerOrAdmin");
    }
  });

  it("the preview and the import go through the shared service, and every row through the one decision", () => {
    expect(routeArgs("/api/tax-certificates/import/preview")!.map((a) => a.getText()).join("\n")).toMatch(/validateTaxCertificateImport\(/);
    expect(routeArgs("/api/tax-certificates/import")!.map((a) => a.getText()).join("\n")).toMatch(/importTaxCertificates\(/);
    expect(service).toMatch(/function prepareTaxCertificate[\s\S]*?decideTaxCertificate\(organizationId/);
    expect(service).toMatch(/function prepareImportedTaxCertificateRow[\s\S]*?decideTaxCertificate\(organizationId, parsed\.data\)/);
  });

  it("all of them or none: a file with any bad row is refused before the one transaction", () => {
    expect(content).toContain("writes all of them or none");
    expect(service).toMatch(/nothing is imported partially/);
    expect(service).toMatch(/status: "refused"[\s\S]*?db\.transaction\(/);
  });

  it("the refused columns are refused by name: the import row schema is strict", () => {
    expect(content).toContain("refused by name");
    expect(service).toMatch(/importTaxCertificateRowSchema[\s\S]*?\.strict\(\)/);
  });

  it("the proof the source cites is still there", () => {
    const pin = read(IMPORT_TEST);
    expect(pin).toContain("judges every row, writes nothing");
    expect(pin).toContain("one bad row refuses the whole file");
    expect(pin).toContain("in ONE transaction");
  });
});
