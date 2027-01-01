/**
 * Every page that draws the app shell gives it a name: a `label`, or a title
 * set in the same component, in one that draws it, or in one it draws. Without one the top bar is blank and the browser
 * tab shows only the product's tagline. The phone version of Leads had neither.
 *
 * Population: every `<PageShell` in client/src, found by parsing, so a page
 * added anywhere is read. An embedded shell is a tab; its host names the page.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const SRC = path.resolve(__dirname, "../../client/src");
const NAMES = new Set(["useDocumentTitle", "usePageMeta"]);

function tsxFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? tsxFiles(full) : e.name.endsWith(".tsx") ? [full] : [];
  });
}

/** The component a node belongs to, past any callback it sits in. */
function outermostFunction(node: ts.Node): ts.Node {
  let found: ts.Node = node.getSourceFile();
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n)) found = n;
  }
  return found;
}

function readShells(name: string, text: string) {
  const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const shells: { at: string; named: boolean }[] = [];
  const titled = new Set<ts.Node>();
  /** component -> the same file's components it draws */
  const draws = new Map<ts.Node, Set<string>>();
  const walk = (node: ts.Node, visit: (n: ts.Node) => void) => {
    visit(node);
    ts.forEachChild(node, (child) => walk(child, visit));
  };
  walk(file, (n) => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && NAMES.has(n.expression.text)) titled.add(outermostFunction(n));
  });
  walk(file, (n) => {
    if (!(ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n))) return;
    const owner = outermostFunction(n);
    draws.set(owner, (draws.get(owner) ?? new Set()).add(n.tagName.getText()));
  });
  const nameOf = (fn: ts.Node) =>
    (ts.isFunctionDeclaration(fn) ? fn.name?.text : ts.isVariableDeclaration(fn.parent) ? fn.parent.name.getText() : undefined) ?? "";
  const isTitled = (fn: ts.Node) =>
    titled.has(fn) ||
    [...titled].some((t) => draws.get(t)?.has(nameOf(fn)) || draws.get(fn)?.has(nameOf(t)));
  walk(file, (n) => {
    if (!(ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) || n.tagName.getText() !== "PageShell") return;
    const attrs = n.attributes.properties.filter(ts.isJsxAttribute);
    const has = (key: string) => attrs.find((a) => a.name.getText() === key);
    // `embedded` alone is always a tab; `embedded={x}` may also be a page.
    const alwaysTab = has("embedded") !== undefined && has("embedded")!.initializer === undefined;
    shells.push({
      at: `${name}:${file.getLineAndCharacterOfPosition(n.getStart()).line + 1}`,
      named: alwaysTab || has("label") !== undefined || isTitled(outermostFunction(n)),
    });
  });
  return shells;
}

describe("every page names itself", () => {
  it("no shell in the app is left without a name", () => {
    const shells = tsxFiles(SRC).flatMap((f) => readShells(path.relative(SRC, f), fs.readFileSync(f, "utf8")));
    expect(shells.length, "the scan stopped finding pages").toBeGreaterThan(150);
    expect(shells.filter((s) => !s.named).map((s) => s.at)).toEqual([]);
  });

  it("the scan sees a nameless shell beside a named one in the same file", () => {
    const text = `
      function Desktop() { useDocumentTitle("Leads"); return <PageShell><p/></PageShell>; }
      function Phone({ embedded }) { return <PageShell embedded={embedded}><p/></PageShell>; }
      function Tab() { return <PageShell embedded><p/></PageShell>; }
      function Labelled() { return <PageShell label="Deals"><p/></PageShell>; }
      function Page() { useDocumentTitle("Lead"); return <Body />; }
      function Body() { return <PageShell><p/></PageShell>; }
      function Cost() { return <PageShell><CostContent /></PageShell>; }
      const CostContent = () => { useDocumentTitle("Cost"); return <p/>; };
    `;
    expect(readShells("x.tsx", text).map((s) => s.named)).toEqual([true, false, true, true, true, true]);
  });
});
