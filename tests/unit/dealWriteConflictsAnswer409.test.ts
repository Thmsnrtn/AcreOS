/**
 * DEFECT-0276 (2): every route that writes a deal through the repository
 * answers a lost race with 409, through ONE helper.
 *
 * The repository refuses a write when the deal moved on under it
 * (`DealVersionConflictError`, `DealTransitionRefusedError`). A route that
 * lets either reach its generic catch answers 500 ("that's on us") or 400
 * with raw error text, when the truth is "someone else moved this deal
 * first; reload". Before this, PUT matched the old plain Error by its text
 * and answered 400; every other deal-writing route answered 500.
 *
 * Population: every call of `storage.updateDeal(` or
 * `storage.bulkUpdateDeals(` anywhere under `server/`, parsed with the
 * TypeScript compiler (a parse never reads a comment). A call lexically
 * inside an Express route registration (`app|api|router.<verb>("/…", …)`) is
 * IN the rule (2026-12-21: any path, not only "/api/…", which missed the
 * mounted router's `/deals/update` and its 500): its nearest enclosing `try`
 * inside that handler must have a catch whose FIRST statement is
 * `if (answerDealWriteRefusal(res, <catch var>)) return;`. A call outside
 * a route (services, workflows, Pax tools) answers no HTTP request and is
 * counted, not judged; the count is pinned so a new caller is seen.
 *
 * The behaviour is driven on a real database in
 * `dealWriteConflicts.realdb.test.ts`. This gate is the population half: it
 * fails when a new route writes a deal without the answer.
 */
import fs from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { listServerSources, parseSource, rel } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
// This file walks the server source tree; its cost scales with the repo, and
// under the coverage run it does not fit the suite's 30s default.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const WRITERS = new Set(["updateDeal", "bulkUpdateDeals"]);
const VERBS = new Set(["get", "post", "put", "patch", "delete"]);

/**
 * A route call site that answers a lost race some other honest way. Keyed
 * by file + route path; each entry must still match a real call site.
 */
const EXEMPT: Record<string, string> = {
  // The undo loop restores each deal on its own and reports per-deal
  // failures in a 207 body ({ id, error }); a refused deal is one of those
  // entries carrying the repository's sentence, never a 500.
  "server/routes.ts POST /api/deals/bulk-stage-undo": "per-deal 207 errors",
};

interface Site {
  file: string;
  route: string | null;
  line: number;
  ok: boolean;
  why: string;
}

function routeOf(node: ts.Node): { route: string; handler: ts.Node } | null {
  let n: ts.Node | undefined = node.parent;
  let lastFn: ts.Node | null = null;
  while (n) {
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) lastFn = n;
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && VERBS.has(n.expression.name.text)) {
      const target = n.expression.expression;
      const first = n.arguments[0];
      if (ts.isIdentifier(target) && /^(app|api|router)$/.test(target.text) && first && ts.isStringLiteralLike(first) && first.text.startsWith("/")) {
        return { route: `${n.expression.name.text.toUpperCase()} ${first.text}`, handler: lastFn ?? n };
      }
    }
    n = n.parent;
  }
  return null;
}

function judge(call: ts.CallExpression, handler: ts.Node): { ok: boolean; why: string } {
  let n: ts.Node | undefined = call.parent;
  while (n && n !== handler) {
    if (ts.isTryStatement(n) && n.catchClause && call.pos >= n.tryBlock.pos && call.end <= n.tryBlock.end) {
      const cc = n.catchClause;
      const v = cc.variableDeclaration && ts.isIdentifier(cc.variableDeclaration.name) ? cc.variableDeclaration.name.text : null;
      const first = cc.block.statements[0];
      if (!v) return { ok: false, why: "catch binds no variable" };
      if (
        first &&
        ts.isIfStatement(first) &&
        ts.isCallExpression(first.expression) &&
        ts.isIdentifier(first.expression.expression) &&
        first.expression.expression.text === "answerDealWriteRefusal" &&
        first.expression.arguments.length === 2 &&
        ts.isIdentifier(first.expression.arguments[0]) &&
        first.expression.arguments[0].text === "res" &&
        ts.isIdentifier(first.expression.arguments[1]) &&
        first.expression.arguments[1].text === v &&
        (ts.isReturnStatement(first.thenStatement) ||
          (ts.isBlock(first.thenStatement) && first.thenStatement.statements.length === 1 && ts.isReturnStatement(first.thenStatement.statements[0])))
      ) {
        return { ok: true, why: "answers through answerDealWriteRefusal" };
      }
      return { ok: false, why: "nearest catch does not open with answerDealWriteRefusal(res, err)" };
    }
    n = n.parent;
  }
  return { ok: false, why: "no enclosing try inside the handler" };
}

function scan(sources: Array<{ file: string; text: string }>): Site[] {
  const out: Site[] = [];
  for (const { file, text } of sources) {
    const sf = parseSource(file, text);
    const visit = (node: ts.Node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        WRITERS.has(node.expression.name.text) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "storage"
      ) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        const r = routeOf(node);
        if (!r) out.push({ file, route: null, line, ok: true, why: "not inside a route" });
        else out.push({ file, route: r.route, line, ...judge(node, r.handler) });
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return out;
}

const sources = listServerSources().map((p) => ({ file: rel(p), text: fs.readFileSync(p, "utf8") }));
const sites = scan(sources);
const routeSites = sites.filter((s) => s.route !== null);

describe("every route that writes a deal answers a lost race 409 (DEFECT-0276 (2))", () => {
  it("reads the whole server population, and finds the known route writers", () => {
    expect(sources.length).toBeGreaterThan(800);
    // PUT, enrich (2), stage, advance-stage, bulk update, dual-agency,
    // assignment, bulk stage, bulk undo. A drop means the parse stopped
    // seeing one.
    expect(routeSites.length).toBeGreaterThanOrEqual(11);
    const routes = new Set(routeSites.map((s) => `${s.file} ${s.route}`));
    for (const r of [
      "server/routes-deals.ts PUT /api/deals/:id",
      "server/routes-deals.ts PATCH /api/deals/:id/stage",
      "server/routes-deals.ts POST /api/deals/:id/advance-stage",
      "server/routes-deals.ts POST /api/deals/bulk-update",
      "server/routes-deals.ts POST /api/deals/:id/enrich",
      "server/routes-deals.ts PUT /api/deals/:id/dual-agency",
      "server/routes-deals.ts PUT /api/deals/:id/assignment",
      "server/routes.ts POST /api/deals/bulk-stage-update",
      "server/routes.ts POST /api/deals/bulk-stage-undo",
      "server/routes-bulk.ts POST /deals/update",
    ]) {
      expect(routes, r).toContain(r);
    }
  });

  it("counts the callers that answer no request, so a new one is seen", () => {
    // Services, workflows, Pax tools and voice-call updates. Raise only with
    // the new caller named in the commit; a route caller never counts here.
    // 9 -> 8 on 2026-12-21: routes-bulk's `/deals/update` was miscounted here.
    expect(sites.filter((s) => s.route === null).length).toBe(8);
  });

  it("every route writer opens its catch with answerDealWriteRefusal(res, err)", () => {
    const bad = routeSites
      .filter((s) => !s.ok && !EXEMPT[`${s.file} ${s.route}`])
      .map((s) => `${s.file}:${s.line} ${s.route}: ${s.why}`);
    expect(bad).toEqual([]);
  });

  it("each exemption still names a real route writer that is not already compliant", () => {
    for (const key of Object.keys(EXEMPT)) {
      const hit = routeSites.filter((s) => `${s.file} ${s.route}` === key);
      expect(hit.length, key).toBeGreaterThan(0);
      expect(hit.every((s) => !s.ok), key).toBe(true);
    }
  });

  it("canaries: the rule goes red on each shape it must catch", () => {
    const wrap = (body: string) => `app.post("/api/deals/:id/x", async (req, res) => {\n${body}\n});`;
    const cases: Array<[string, string, boolean]> = [
      ["helper first", `try { await storage.updateDeal(1, {}); } catch (err) { if (answerDealWriteRefusal(res, err)) return; Errors.internal(res, err); }`, true],
      ["no helper", `try { await storage.updateDeal(1, {}); } catch (err) { Errors.internal(res, err); }`, false],
      ["helper not first", `try { await storage.updateDeal(1, {}); } catch (err) { logger.error("x"); if (answerDealWriteRefusal(res, err)) return; }`, false],
      ["helper on another variable", `try { await storage.updateDeal(1, {}); } catch (err) { if (answerDealWriteRefusal(res, other)) return; }`, false],
      ["no try", `await storage.bulkUpdateDeals(1, [1], {});`, false],
      ["helper without return", `try { await storage.updateDeal(1, {}); } catch (err) { if (answerDealWriteRefusal(res, err)) logger.warn("x"); }`, false],
      ["nested try: inner catch is nearest", `try { try { await storage.updateDeal(1, {}); } catch (e) { throw e; } } catch (err) { if (answerDealWriteRefusal(res, err)) return; }`, false],
      ["helper in a comment only", `try { await storage.updateDeal(1, {}); } catch (err) { // if (answerDealWriteRefusal(res, err)) return;\n Errors.internal(res, err); }`, false],
    ];
    for (const [name, body, ok] of cases) {
      const got = scan([{ file: "canary.ts", text: wrap(body) }]);
      expect(got.length, name).toBe(1);
      expect(got[0].route, name).toBe("POST /api/deals/:id/x");
      expect(got[0].ok, name).toBe(ok);
    }
    // Outside a route: counted, not judged.
    const out = scan([{ file: "svc.ts", text: `async function f() { await storage.updateDeal(1, {}); }` }]);
    expect(out).toHaveLength(1);
    expect(out[0].route).toBeNull();
  });
});
