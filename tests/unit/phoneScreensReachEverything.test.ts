/**
 * Nothing on a customer page may sit past a phone's right edge for good.
 *
 * Found 2026-12-30 by walking the app at 390px with real records: the page
 * clips what is wider than the screen, so "Import notes", "Add tenant" and
 * "End lease" were drawn off the edge and could not be scrolled to. Two shapes
 * caused it: a title row that never wraps, and a plain table with no box of
 * its own to scroll in. Both are looked for here by parsing every customer
 * component, so a page added later is read too.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const CLIENT = path.resolve(__dirname, "../../client/src");
const files = (fs.readdirSync(CLIENT, { recursive: true }) as string[]).filter((f) => f.endsWith(".tsx") && !/founder/i.test(f));

const classOf = (el: ts.JsxOpeningElement) => {
  for (const a of el.attributes.properties) {
    if (ts.isJsxAttribute(a) && a.name.getText() === "className") return a.initializer?.getText() ?? "";
  }
  return "";
};
const SCROLLS = /overflow-(x-)?(auto|scroll)/;
const SCROLL_BOXES = new Set(["TableScroll", "ScrollArea"]);
const CONTROL = /<(Button|Select|Input|Link|Tabs|button|a)\b/;

function read(name: string, code: string) {
  const src = ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const tables: string[] = [];
  const rows: string[] = [];
  let seenTables = 0;
  let seenRows = 0;
  const where = (n: ts.Node) => `${name}:${src.getLineAndCharacterOfPosition(n.getStart()).line + 1}`;
  const visit = (n: ts.Node, scrolls: boolean): void => {
    let inside = scrolls;
    if (ts.isJsxElement(n)) {
      const tag = n.openingElement.tagName.getText();
      const cls = classOf(n.openingElement);
      if (tag === "table") {
        seenTables++;
        if (!scrolls) tables.push(where(n));
      }
      if (SCROLLS.test(cls) || SCROLL_BOXES.has(tag)) inside = true;
      if (/\bflex\b/.test(cls) && /justify-between/.test(cls)) {
        const kids = n.children.filter((k) => !(ts.isJsxText(k) && !k.text.trim()));
        const title = kids.findIndex((k) => /<h1\b/.test(k.getText()));
        if (title >= 0 && kids.some((k, i) => i !== title && CONTROL.test(k.getText()))) {
          seenRows++;
          if (!/flex-wrap|flex-col/.test(cls)) rows.push(where(n));
        }
      }
    }
    ts.forEachChild(n, (k) => visit(k, inside));
  };
  visit(src, false);
  return { tables, rows, seenTables, seenRows };
}

const all = files.map((f) => read(f, fs.readFileSync(path.join(CLIENT, f), "utf8")));

describe("a customer page on a phone", () => {
  it("gives every plain table a box to scroll in", () => {
    expect(all.flatMap((r) => r.tables)).toEqual([]);
  });

  it("lets a title row wrap when it also holds buttons", () => {
    expect(all.flatMap((r) => r.rows)).toEqual([]);
  });

  it("read the pages it speaks for", () => {
    expect(files).toEqual(expect.arrayContaining(["pages/leases.tsx", "pages/notes.tsx", "components/rehabs/draws-section.tsx"]));
    expect(all.reduce((n, r) => n + r.seenTables, 0)).toBeGreaterThan(50);
    expect(all.reduce((n, r) => n + r.seenRows, 0)).toBeGreaterThan(20);
  });

  it("notices each shape", () => {
    const table = read("a.tsx", `const A = () => <Card className="p-0">{ok ? <table className="w-full"><tbody /></table> : null}</Card>;`);
    expect(table.tables).toEqual(["a.tsx:1"]);
    expect(read("b.tsx", `const B = () => <TableScroll><table /><table></table></TableScroll>;`).tables).toEqual([]);
    const row = (cls: string) => read("c.tsx", `const C = () => <div className="${cls}"><div><h1>Notes</h1></div><div><Button>Import</Button></div></div>;`).rows;
    expect(row("flex items-start justify-between gap-4")).toEqual(["c.tsx:1"]);
    expect(row("flex flex-wrap justify-between")).toEqual([]);
  });

  it("the inbox is no wider than the screen its tabs scroll in", () => {
    // It draws its own frame, not PageShell's: without min-w-0 its tab strip
    // sets the width of the whole page and pushes the search box off the edge.
    expect(fs.readFileSync(path.join(CLIENT, "pages/inbox.tsx"), "utf8")).toMatch(/<main id="main-content" className=\{`flex-1 min-w-0 /);
  });

  it("the deal strip names only the current stage until there is room for six", () => {
    expect(fs.readFileSync(path.join(CLIENT, "components/ui/deal-journey.tsx"), "utf8")).toMatch(/!current && "hidden sm:block",/);
  });
});
