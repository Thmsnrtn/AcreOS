/**
 * The founder setup wizard's Launch step is where the Sentry check is reached:
 * a button that posts to `validate/sentry` through the same handler every other
 * Test button uses, and a line that shows what came back.
 *
 * Parsed with the TypeScript compiler rather than scanned as text, so a
 * comment naming the button, or a button for another service, cannot satisfy
 * it (CLAUDE.md, "a gate reads its own documentation as the defect").
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";

const FILE = resolve(__dirname, "../../client/src/components/founder-setup-wizard.tsx");
const sf = ts.createSourceFile(FILE, readFileSync(FILE, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

type Jsx = ts.JsxElement | ts.JsxSelfClosingElement;
const tagOf = (n: Jsx) => (ts.isJsxElement(n) ? n.openingElement : n).tagName.getText(sf);
const attrsOf = (n: Jsx) => (ts.isJsxElement(n) ? n.openingElement : n).attributes.properties;
function attr(n: Jsx, name: string): string | undefined {
  for (const p of attrsOf(n)) {
    if (!ts.isJsxAttribute(p) || p.name.getText(sf) !== name || !p.initializer) continue;
    if (ts.isStringLiteral(p.initializer)) return p.initializer.text;
    if (ts.isJsxExpression(p.initializer) && p.initializer.expression) return p.initializer.expression.getText(sf);
  }
  return undefined;
}
function all(root: ts.Node): Jsx[] {
  const out: Jsx[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n)) out.push(n);
    ts.forEachChild(n, visit);
  };
  visit(root);
  return out;
}

describe("the Launch step reaches the Sentry check", () => {
  const block = all(sf).find((n) => attr(n, "data-testid") === "launch-sentry-check");

  it("the Launch step block exists (vacuity floor)", () => {
    expect(block, "data-testid=launch-sentry-check").toBeTruthy();
  });

  it("holds a ValidateButton for sentry wired to the shared validate handler", () => {
    const buttons = all(block!).filter((n) => tagOf(n) === "ValidateButton");
    const sentryButton = buttons.find((b) => attr(b, "service") === "sentry");
    expect(sentryButton, "ValidateButton service=sentry").toBeTruthy();
    expect(attr(sentryButton!, "onValidate")).toBe("handleValidate");
  });

  it("shows the sentry result, not another service's", () => {
    const lines = all(block!).filter((n) => tagOf(n) === "ValidationResultText");
    expect(lines.map((l) => attr(l, "result"))).toContain('validations["sentry"]');
  });

  it("the shared handler posts to validate/<service>", () => {
    const src = sf.getFullText();
    const handler = src.slice(src.indexOf("const handleValidate"), src.indexOf("const handleWire"));
    expect(handler).toContain("/api/founder/setup/validate/${service}");
  });
});
