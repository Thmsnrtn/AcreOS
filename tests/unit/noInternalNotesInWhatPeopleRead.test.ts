/**
 * No text the product writes carries a note to ourselves.
 *
 * Every borrower's statement email used to end "physical address pending LLC
 * formation (#154)". The population is every string, template and piece of
 * page text in the app's source (server, shared, client), read by the
 * TypeScript parser, so a comment explaining an old note is never mistaken for
 * one and a note split by `${…}` is still read whole.
 *
 * Legal pages are left out: their wording is the founder's to change.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = join(__dirname, "../..");
/** A company that does not exist yet, or one of our own ticket numbers. */
const NOTES_TO_SELF: RegExp[] = [/\b(?:LLC|entity|company)\s+(?:formation|is formed|being formed)\b/i, /\bpending\s+(?:LLC|incorporation|entity)\b/i, /\baddress\s+(?:is\s+)?(?:pending|to follow|TBD)\b/i, /\(#\d{1,4}\)/];
/** Only these files are parsed, to keep the sweep quick. Wider than the rule: one word of any note is enough. */
const COULD_MATCH = /formation|formed|pending|to follow|TBD|#\d{1,4}\)/i;
const LEGAL_PAGES = /^client\/src\/pages\/(?:terms|privacy|legal)|^client\/src\/pages\/legal\//;
/** Read by other code and by us, never by a customer or a borrower: which reader uses each job's output. */
const INTERNAL = new Set(["server/jobs/jobOutputReaders.ts"]);

const isJoin = (n: ts.Node): n is ts.BinaryExpression => ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken;

/** What a piece of text says: joined strings and `${"…"}` are read through; any other value is a space. */
function said(node: ts.Expression): string {
  if (ts.isParenthesizedExpression(node)) return said(node.expression);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((t) => said(t.expression) + t.literal.text).join("");
  if (isJoin(node)) return said(node.left) + said(node.right);
  return " ";
}

/** Every piece of text a file's code holds. */
function textIn(source: string, file: string): Array<{ line: number; text: string }> {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const found: Array<{ line: number; text: string }> = [];
  const add = (node: ts.Node, text: string) => found.push({ line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1, text });
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) add(node, node.text);
    else if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node) || isJoin(node)) {
      // Read whole, once: its pieces are part of it.
      add(node, said(node));
      const inner = (n: ts.Node): void => (ts.isStringLiteralLike(n) || ts.isTemplateExpression(n) || isJoin(n) || ts.isParenthesizedExpression(n) || ts.isTemplateSpan(n) ? ts.forEachChild(n, inner) : visit(n));
      ts.forEachChild(node, inner);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}
const notesIn = (source: string, file: string) => textIn(source, file).filter((t) => NOTES_TO_SELF.some((n) => n.test(t.text)));

function sources(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { withFileTypes: true }).flatMap((e) => {
    const path = `${dir}/${e.name}`;
    if (e.isDirectory()) return e.name === "node_modules" ? [] : sources(path);
    return /\.tsx?$/.test(e.name) && !/\.(?:test|spec|d)\.tsx?$/.test(e.name) ? [path] : [];
  });
}

describe("no notes to ourselves in what people read", () => {
  const files = ["server", "shared", "client/src"].flatMap(sources);

  it("reads every source file of the app, the statement email among them", () => {
    expect(files.length).toBeGreaterThan(2_500);
    expect(files).toContain("server/services/periodicStatements/delivery.ts");
    expect(files).toContain("server/services/emailService.ts");
    expect(files.some((f) => f.startsWith("client/src/components/borrower/"))).toBe(true);
  });

  it("none of them holds one", () => {
    const found = files
      .filter((f) => !LEGAL_PAGES.test(f) && !INTERNAL.has(f))
      .flatMap((f) => {
        const source = readFileSync(join(ROOT, f), "utf8");
        return COULD_MATCH.test(source) ? notesIn(source, f).map((n) => `${f}:${n.line} ${n.text.trim().slice(0, 140)}`) : [];
      });
    expect(found).toEqual([]);
  });

  it("sees one however it is written, and not in a comment", () => {
    const seen = (code: string, file = "a.ts") => notesIn(code, file).length;
    expect(seen("const a = 'address pending LLC formation';")).toBe(1);
    expect(seen("const a = [`Sent by ${org}`, `${brand} address (#154).`];")).toBe(1);
    expect(seen("const a = `<p>until the LLC is formed ${x}</p>`;")).toBe(1);
    expect(seen('const a = `address pending ${"LLC"} formation`;')).toBe(1);
    expect(seen("const a = 'until the LLC ' + 'is formed';")).toBe(1);
    expect(seen("const a = 'Hi ' + names.map((n) => 'see (#154)').join();")).toBe(1);
    expect(seen("const a = 'Hi ' + (name || 'see (#154)');")).toBe(1);
    expect(seen("const A = () => <p>Address pending LLC formation</p>;", "a.tsx")).toBe(1);
    expect(seen("// address pending LLC formation (#154)\n/* (#154) */ const a = 'Sent by your lender';")).toBe(0);
    for (const code of ["address pending LLC formation", "see (#154)", "the LLC is formed"]) expect(COULD_MATCH.test(code)).toBe(true);
  });
});
