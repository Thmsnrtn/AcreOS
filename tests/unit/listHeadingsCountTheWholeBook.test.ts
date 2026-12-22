/**
 * DEFECT-0171 (client half) — a list heading that names a count names the
 * whole book, not the page the browser happens to hold.
 *
 * The Leads and Properties pages fetch one server page at a time (25 rows by
 * default) and receive the book's `total` alongside it. Both headings read
 * `rows.length`, so an operator with 3,187 leads was told "25 leads" and one
 * with 400 parcels was told "25 properties across your portfolio". The
 * paginator under each list already used the server total; the heading did not.
 *
 * Parsed with the TypeScript compiler rather than scanned, so a comment that
 * records the old expression cannot satisfy or trip the pin.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const ROOT = path.resolve(__dirname, "../..");

function parse(rel: string): ts.SourceFile {
  const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function walk(node: ts.Node, visit: (n: ts.Node) => void): void {
  visit(node);
  node.forEachChild((c) => walk(c, visit));
}

/** Every `.length` read inside an expression. */
function lengthReads(node: ts.Node): string[] {
  const out: string[] = [];
  walk(node, (n) => {
    if (ts.isPropertyAccessExpression(n) && n.name.text === "length") out.push(n.getText());
  });
  return out;
}

function identifiers(node: ts.Node): Set<string> {
  const out = new Set<string>();
  walk(node, (n) => {
    if (ts.isIdentifier(n)) out.add(n.text);
  });
  return out;
}

/** The initializer of the single `const <name> = …` in the file. */
function initializerOf(sf: ts.SourceFile, name: string): string {
  const found: string[] = [];
  walk(sf, (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.initializer) {
      found.push(n.initializer.getText());
    }
  });
  expect(found, `exactly one declaration of ${name}`).toHaveLength(1);
  return found[0];
}

describe("list headings count the whole book", () => {
  it("the Leads heading names the server's total, guarded by it", () => {
    const sf = parse("client/src/pages/leads.tsx");
    expect(initializerOf(sf, "serverTotal").replace(/\s+/g, "")).toBe("leadsResponse?.total??0");

    const calls: ts.CallExpression[] = [];
    walk(sf, (n) => {
      if (
        ts.isCallExpression(n) &&
        ts.isIdentifier(n.expression) &&
        n.expression.text === "plural" &&
        n.arguments.length >= 2 &&
        ts.isStringLiteral(n.arguments[1]) &&
        n.arguments[1].text === "lead"
      ) {
        calls.push(n);
      }
    });
    // Vacuity: the heading's count is rendered through plural(…, "lead").
    expect(calls.length).toBeGreaterThanOrEqual(1);

    for (const call of calls) {
      const count = call.arguments[0];
      expect(lengthReads(count), `count ${count.getText()}`).toEqual([]);
      expect(ts.isIdentifier(count) && count.text === "serverTotal", `count ${count.getText()}`).toBe(true);

      // The branch that renders it must be chosen by the same figure: a
      // heading guarded by the page's length says "No leads yet." on an
      // empty page of a book that is not empty.
      let p: ts.Node | undefined = call.parent;
      while (p && !ts.isConditionalExpression(p)) p = p.parent;
      expect(p, "the heading is a conditional branch").toBeTruthy();
      const cond = (p as ts.ConditionalExpression).condition;
      expect(lengthReads(cond), `guard ${cond.getText()}`).toEqual([]);
      expect(identifiers(cond).has("serverTotal"), `guard ${cond.getText()}`).toBe(true);
    }
  });

  it("the Properties heading names the server's total", () => {
    const sf = parse("client/src/pages/properties.tsx");
    expect(initializerOf(sf, "serverTotal").replace(/\s+/g, "")).toBe("propertiesResponse?.total??0");

    const headings: ts.JsxAttribute[] = [];
    walk(sf, (n) => {
      if (
        (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) &&
        n.tagName.getText() === "PropertyListHeading"
      ) {
        for (const a of n.attributes.properties) {
          if (ts.isJsxAttribute(a) && a.name.getText() === "count") headings.push(a);
        }
      }
    });
    expect(headings).toHaveLength(1);

    const init = headings[0].initializer;
    expect(init && ts.isJsxExpression(init) && init.expression).toBeTruthy();
    const expr = (init as ts.JsxExpression).expression!;
    expect(lengthReads(expr), `count ${expr.getText()}`).toEqual([]);
    expect(identifiers(expr).has("serverTotal"), `count ${expr.getText()}`).toBe(true);
  });
});
