/**
 * The closing gate's population: every place under `server/` that can write a
 * deal's stage. `closingGateHoldsEveryClose.realdb.test.ts` drives the known
 * doors; this fails when somebody adds a door.
 *
 * A UNIT is one write of the `deals` table, found by parsing (never by
 * scanning text, so a comment naming a write is not one):
 *  - `<db>.update<anything>(deals, …)`, whatever local name `deals` was
 *    imported under, and `schema.deals`;
 *  - `insert(deals)…onConflictDoUpdate(…)`;
 *  - an `UPDATE deals` statement inside a string or template.
 * A unit is harmless when its `.set({…})` is a plain object that either leaves
 * `status` alone or writes one fixed value other than "closed". Every other
 * unit could close a deal, so the function holding it must ask
 * `dealsBlockedFromClosing` and throw `DealClosingItemsOpenError` first.
 * A `.set(…)` that cannot be read counts as able to close.
 */
import fs from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { listServerSources, parseSource, rel } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

interface Writer {
  at: string;
  canClose: boolean;
  gated: boolean;
}

const RAW_UPDATE = /\bupdate\s+(?:only\s+)?(?:"?public"?\.)?"?deals"?\s+(?:as\s+)?(?:\w+\s+)?set\b/i;

function dealsNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const visit = (n: ts.Node) => {
    // import { deals, deals as d } …
    if (ts.isImportSpecifier(n) && (n.propertyName ?? n.name).text === "deals") names.add(n.name.text);
    // const { deals: d } = await import(…)
    if (ts.isBindingElement(n) && ts.isIdentifier(n.name) && ((n.propertyName && ts.isIdentifier(n.propertyName) ? n.propertyName : n.name).text === "deals")) names.add(n.name.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return names;
}

function enclosingFunction(n: ts.Node): ts.Node {
  // The outermost function below the module: a gate asked before a
  // transaction callback opens still covers the write inside it.
  let out: ts.Node = n.getSourceFile();
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (ts.isFunctionLike(p)) out = p;
  }
  return out;
}

function isGatedBefore(write: ts.Node): boolean {
  let asked = -1;
  let thrown = -1;
  const visit = (n: ts.Node) => {
    if (n.getStart() < write.getStart()) {
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "dealsBlockedFromClosing") asked = n.getStart();
      if (ts.isThrowStatement(n) && ts.isNewExpression(n.expression) && ts.isIdentifier(n.expression.expression) && n.expression.expression.text === "DealClosingItemsOpenError") thrown = n.getStart();
    }
    ts.forEachChild(n, visit);
  };
  visit(enclosingFunction(write));
  return asked >= 0 && thrown > asked;
}

/** The argument of the `.set(…)` / `.onConflictDoUpdate({ set })` chained on `call`. */
function chainedArg(call: ts.Node, method: string): ts.Expression | undefined {
  let n: ts.Node = call;
  while (n.parent && ts.isPropertyAccessExpression(n.parent) && n.parent.parent && ts.isCallExpression(n.parent.parent)) {
    if (n.parent.name.text === method) return n.parent.parent.arguments[0];
    n = n.parent.parent;
  }
  return undefined;
}

function setCannotClose(arg: ts.Expression | undefined): boolean {
  if (!arg || !ts.isObjectLiteralExpression(arg)) return false;
  for (const p of arg.properties) {
    if (ts.isSpreadAssignment(p)) return false;
    if (p.name && ts.isComputedPropertyName(p.name)) return false;
    const name = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) ? p.name.text : null;
    if (name === "status" && !(ts.isPropertyAssignment(p) && ts.isStringLiteralLike(p.initializer) && p.initializer.text !== "closed")) return false;
  }
  return true;
}

function scan(sources: Array<{ file: string; text: string }>): Writer[] {
  const out: Writer[] = [];
  for (const { file, text } of sources) {
    const sf = parseSource(file, text);
    const names = dealsNames(sf);
    const isDeals = (e: ts.Expression | undefined) =>
      !!e && ((ts.isIdentifier(e) && names.has(e.text)) || (ts.isPropertyAccessExpression(e) && e.name.text === "deals"));
    const push = (n: ts.Node, canClose: boolean) =>
      out.push({ at: `${file}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1}`, canClose, gated: isGatedBefore(n) });
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && isDeals(n.arguments[0])) {
        const method = n.expression.name.text;
        if (/^update/i.test(method)) push(n, !setCannotClose(chainedArg(n, "set") ?? n.arguments[n.arguments.length - 1]));
        if (/^insert/i.test(method) && chainedArg(n, "onConflictDoUpdate")) push(n, true);
      }
      if ((ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) && RAW_UPDATE.test(n.text)) push(n, true);
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

const sources = listServerSources().map((p) => ({ file: rel(p), text: fs.readFileSync(p, "utf8") }));
const writers = scan(sources);

describe("every write that can close a deal asks the closing gate", () => {
  it("reads the whole server and finds the repository's writers", () => {
    expect(sources.length).toBeGreaterThan(800);
    // 2027-01-01: updateDeal (1), bulkUpdateDeals (3), and the one delete the
    // three deletes share, so the floor of six became the writers by file.
    expect(writers.map((w) => w.at.split(":")[0]).sort()).toEqual([
      ...Array(4).fill("server/storage/dealRepo.ts"), "server/storage/deleteDeals.ts",
    ]);
    expect(writers.filter((w) => w.canClose).length).toBeGreaterThanOrEqual(3);
  });

  it("no writer that could close a deal goes round it", () => {
    expect(writers.filter((w) => w.canClose && !w.gated).map((w) => w.at)).toEqual([]);
  });

  const one = (text: string) => scan([{ file: "fixture.ts", text }]);
  const imp = `import { deals } from "@shared/schema";\n`;
  it.each([
    ["a direct close", `${imp}async function f() { await db.update(deals).set({ status: "closed" }).where(x); }`],
    ["a status from a variable", `${imp}const f = async (s) => { await db.update(deals).set({ status: s }).where(x); };`],
    ["a spread", `${imp}async function f(u) { await tx.update(deals).set({ ...u }).where(x); }`],
    ["a variable payload", `${imp}async function f(u) { await tx.update(deals).set(u).where(x); }`],
    ["a renamed import", `import { deals as d } from "@shared/schema";\nasync function f(u) { await db.update(d).set(u); }`],
    ["a dynamic import", `async function f(u) { const { deals } = await import("@shared/schema"); await db.update(deals).set(u); }`],
    ["a namespace import", `import * as schema from "@shared/schema";\nasync function f(u) { await db.update(schema.deals).set(u); }`],
    ["the org-scoped helper", `${imp}async function f(u) { await forOrg(1).updateById(deals, 2, u); }`],
    ["an upsert", `${imp}async function f(u) { await db.insert(deals).values(u).onConflictDoUpdate({ target: deals.id, set: u }); }`],
    ["raw SQL", "async function f(s) { await db.execute(sql`UPDATE deals SET status = ${s} WHERE id = 1`); }"],
    ["a gate asked after the write", `${imp}async function f(u) { await db.update(deals).set(u); const b = await dealsBlockedFromClosing(s, 1, [2]); if (b.length) throw new DealClosingItemsOpenError(b); }`],
    ["a gate whose answer is ignored", `${imp}async function f(u) { await dealsBlockedFromClosing(s, 1, [2]); await db.update(deals).set(u); }`],
  ])("sees %s with no gate", (_name, text) => {
    expect(one(text)).toEqual([expect.objectContaining({ canClose: true, gated: false })]);
  });

  it("accepts a gated writer, and one that cannot close", () => {
    expect(one(`${imp}async function f(u) { const b = await dealsBlockedFromClosing(s, 1, [2]); if (b.length) throw new DealClosingItemsOpenError(b); await db.transaction(async (tx) => { await tx.update(deals).set(u); }); }`))
      .toEqual([expect.objectContaining({ canClose: true, gated: true })]);
    expect(one(`${imp}async function f() { await db.update(deals).set({ status: "deleted", updatedAt: now() }); }`))
      .toEqual([expect.objectContaining({ canClose: false })]);
  });
});
