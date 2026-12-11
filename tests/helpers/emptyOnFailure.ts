/**
 * Empty-on-failure: a client read whose FAILURE path yields a literal.
 *
 * THE DEFECT (DEFECT-0281). A read that fails and answers anyway — `[]`, `0`,
 * `false`, `{ items: [] }`, `500000` — hands its caller a value that renders
 * exactly like a real answer about the customer's own data. "You have none",
 * "not configured", "$0" are claims; a failed read has no business making them.
 * The regex ratchet `scripts/ratchets/empty-on-failure.json` reads one
 * spelling of this (`if (!x.ok) return <empty>` and the `.ok ? .json() : <empty>`
 * ternary). This walker reads the defect, parsed with the TypeScript compiler,
 * so a comment that names a shape is never read.
 *
 * THE POPULATION — a READ is:
 *   - a call to `fetch` (bare or `<x>.fetch`), `apiRequest`, `fetchJsonArray`,
 *     `contractRequest` or `strictFetch` — EXCEPT a write (a literal non-GET
 *     method) outside a queryFn, which is not a read; and
 *   - the body of any `queryFn` — a queryFn is a read by definition, whatever
 *     it calls.
 *
 * THE FAILURE PATHS, one SHAPE each (every shape has a red canary in the gate):
 *   - `not-ok-branch`   `if (!r.ok) return LIT` / `{ …; return LIT }`,
 *                       `if (r.ok) … else return LIT`, `!r.ok || x` conditions,
 *                       `r.ok === false`, and a setter call `setX(LIT)` there.
 *   - `not-ok-ternary`  `r.ok ? … : LIT` and `!r.ok ? LIT : …`.
 *   - `catch-handler`   `<read chain>.catch(h)` or `.then(ok, h)` whose `h`
 *                       yields LIT — when the chain's value is USED (a bare
 *                       `.catch(() => {})` statement discards it and yields
 *                       nothing to anyone).
 *   - `try-catch`       a `try` holding a read, whose `catch` returns LIT or
 *                       calls a setter with LIT.
 *   - `unchecked-fallback` `x ?? LIT` / `x || LIT` over a value parsed from a
 *                       read that has NO ok-check on its path (a 500 body parses
 *                       fine and the fallback answers for it — DEFECT-0280's
 *                       `|| 500000` shape).
 *
 * KEEP, BY STRUCTURE (green canaries): an error-body parse — `.json()` /
 * `.text()` with a `.catch(LIT)` inside a not-ok branch or a `catch` clause —
 * is reading the error, not answering the question.
 *
 * LIT is: `[]`, `{}`, an array/object literal of LITs, `null`, `undefined`,
 * `void 0`, a boolean, number or string literal, `new Map()` / `new Set()`
 * with no arguments, any of those under `as` / `satisfies` / parentheses, and an
 * identifier bound at module level to one (a named default).
 *
 * A walker that cannot place a node must COUNT it, never skip it: every read is
 * returned (`reads`), so the gate can hold a floor on the population.
 */
import ts from "typescript";

export type Shape = "not-ok-branch" | "not-ok-ternary" | "catch-handler" | "try-catch" | "unchecked-fallback";
export const SHAPES: readonly Shape[] = ["not-ok-branch", "not-ok-ternary", "catch-handler", "try-catch", "unchecked-fallback"];

export interface Site {
  file: string;
  line: number;
  shape: Shape;
  /** The nearest named function — the unit an allowlist row names. */
  where: string;
  /** The literal the failure path yields, as written. */
  yields: string;
}

export interface ScanResult {
  sites: Site[];
  /** Read calls found (writes outside a queryFn excluded). */
  reads: number;
  /** queryFn bodies found. */
  queryFns: number;
  /** Writes excluded from the population (literal non-GET outside a queryFn). */
  writes: number;
  parseErrors: number;
}

const READ_CALLEES = new Set(["fetch", "apiRequest", "fetchJsonArray", "contractRequest", "strictFetch"]);
/** Reads that throw on a non-ok response themselves. */
const SELF_CHECKING = new Set(["apiRequest", "fetchJsonArray", "contractRequest", "strictFetch"]);
const CHECKERS = new Set(["okOrThrow", "nullOn404", "throwIfResNotOk"]);
const SETTER = /^set[A-Z]/;

const isFn = (n: ts.Node): n is ts.FunctionLikeDeclaration =>
  ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n) ||
  ts.isGetAccessorDeclaration(n) || ts.isConstructorDeclaration(n);

const strip = (e: ts.Expression): ts.Expression => {
  let x = e;
  for (;;) {
    if (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isSatisfiesExpression(x) || ts.isNonNullExpression(x) || ts.isTypeAssertionExpression(x)) x = x.expression;
    else return x;
  }
};

function calleeName(call: ts.CallExpression): string | null {
  const c = strip(call.expression);
  if (ts.isIdentifier(c)) return c.text;
  if (ts.isPropertyAccessExpression(c)) return c.name.text;
  return null;
}

/** The nearest named function around a node. */
export function enclosing(node: ts.Node): string {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name) return n.name.getText();
    if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isVariableDeclaration(n.parent)) return n.parent.name.getText();
  }
  return "<module>";
}

export function scanEmptyOnFailure(file: string, src: string): ScanResult {
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, /\.[jt]sx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const sites: Site[] = [];
  const seen = new Set<string>();
  const hit = (node: ts.Node, shape: Shape, lit: ts.Node) => {
    const line = sf.getLineAndCharacterOfPosition(node.getStart()).line + 1;
    const k = `${node.getStart()}:${shape}`;
    if (seen.has(k)) return;
    seen.add(k);
    sites.push({ file, line, shape, where: enclosing(node), yields: lit.getText().replace(/\s+/g, " ").slice(0, 60) });
  };

  // ── module-level named defaults ────────────────────────────────────────────
  const moduleDefaults = new Set<string>();
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st) && st.declarationList.flags & ts.NodeFlags.Const) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && d.initializer && isLitBase(d.initializer)) moduleDefaults.add(d.name.text);
      }
    }
  }
  function isLitBase(e0: ts.Expression): boolean {
    const e = strip(e0);
    switch (e.kind) {
      case ts.SyntaxKind.NullKeyword: case ts.SyntaxKind.TrueKeyword: case ts.SyntaxKind.FalseKeyword:
      case ts.SyntaxKind.NumericLiteral: case ts.SyntaxKind.StringLiteral: case ts.SyntaxKind.NoSubstitutionTemplateLiteral:
        return true;
    }
    if (ts.isIdentifier(e)) return e.text === "undefined";
    if (ts.isVoidExpression(e)) return true;
    if (ts.isPrefixUnaryExpression(e)) return e.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(e.operand);
    if (ts.isArrayLiteralExpression(e)) return e.elements.every((x) => isLitBase(x));
    if (ts.isObjectLiteralExpression(e)) return e.properties.every((p) => ts.isPropertyAssignment(p) && isLitBase(p.initializer));
    if (ts.isNewExpression(e)) return ts.isIdentifier(e.expression) && /^(Map|Set)$/.test(e.expression.text) && !(e.arguments && e.arguments.length);
    return false;
  }
  const isLit = (e: ts.Expression | undefined): boolean => {
    if (!e) return false;
    const s = strip(e);
    return isLitBase(s) || (ts.isIdentifier(s) && moduleDefaults.has(s.text));
  };

  /** What a statement / handler yields as a literal, if it does: a return, an expression body, or a setter call. */
  function yieldedLit(body: ts.Node | undefined): ts.Node | null {
    if (!body) return null;
    if (ts.isBlock(body)) {
      let found: ts.Node | null = null;
      const walk = (n: ts.Node) => {
        if (found || isFn(n)) return;
        if (ts.isReturnStatement(n) && isLit(n.expression)) found = n.expression!;
        else if (ts.isThrowStatement(n)) return;
        else if (ts.isExpressionStatement(n)) {
          const ex = strip(n.expression);
          if (ts.isCallExpression(ex) && SETTER.test(calleeName(ex) ?? "") && ex.arguments.length === 1 && isLit(ex.arguments[0])) found = ex.arguments[0];
        }
        ts.forEachChild(n, walk);
      };
      ts.forEachChild(body, walk);
      return found;
    }
    if (ts.isReturnStatement(body)) return isLit(body.expression) ? body.expression! : null;
    if (ts.isExpressionStatement(body)) return wrapExpr(body.expression);
    if (ts.isExpression(body)) return wrapExpr(body);
    return null;
  }
  function wrapExpr(e: ts.Expression): ts.Node | null {
    if (isLit(e)) return e;
    const s = strip(e);
    if (ts.isCallExpression(s) && SETTER.test(calleeName(s) ?? "") && s.arguments.length === 1 && isLit(s.arguments[0])) return s.arguments[0];
    return null;
  }
  /** A handler function's yield. An empty block yields `undefined` (implicit). */
  function handlerLit(h: ts.Expression | undefined): ts.Node | null {
    if (!h) return null;
    const f = strip(h);
    if (!(ts.isArrowFunction(f) || ts.isFunctionExpression(f))) return null;
    if (ts.isBlock(f.body) && f.body.statements.length === 0) return f.body;
    return yieldedLit(f.body);
  }

  /** Only a setter call `setX(LIT)` in a handler — what reaches the UI when the return value is discarded. */
  function handlerSetterLit(h: ts.Expression | undefined): ts.Node | null {
    if (!h) return null;
    const f = strip(h);
    if (!(ts.isArrowFunction(f) || ts.isFunctionExpression(f))) return null;
    if (!ts.isBlock(f.body)) {
      const b = strip(f.body);
      return ts.isCallExpression(b) && SETTER.test(calleeName(b) ?? "") && b.arguments.length === 1 && isLit(b.arguments[0]) ? b.arguments[0] : null;
    }
    let found: ts.Node | null = null;
    const walk = (n: ts.Node) => {
      if (found || isFn(n)) return;
      if (ts.isExpressionStatement(n)) {
        const ex = strip(n.expression);
        if (ts.isCallExpression(ex) && SETTER.test(calleeName(ex) ?? "") && ex.arguments.length === 1 && isLit(ex.arguments[0])) found = ex.arguments[0];
      }
      ts.forEachChild(n, walk);
    };
    ts.forEachChild(f.body, walk);
    return found;
  }

  // ── population: reads and queryFns ─────────────────────────────────────────
  const queryFnBodies: ts.Node[] = [];
  const readCalls: ts.CallExpression[] = [];
  let writes = 0;
  const inQueryFn = (n: ts.Node) => queryFnBodies.some((q) => n.pos >= q.pos && n.end <= q.end);
  const collect = (n: ts.Node) => {
    if (ts.isPropertyAssignment(n) && propName(n.name) === "queryFn") queryFnBodies.push(n.initializer);
    if (ts.isMethodDeclaration(n) && propName(n.name) === "queryFn") queryFnBodies.push(n);
    ts.forEachChild(n, collect);
  };
  collect(sf);
  const collectReads = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const name = calleeName(n);
      if (name && READ_CALLEES.has(name)) {
        if (isWrite(n, name) && !inQueryFn(n)) writes++;
        else readCalls.push(n);
      }
    }
    ts.forEachChild(n, collectReads);
  };
  collectReads(sf);
  function isWrite(call: ts.CallExpression, name: string): boolean {
    if (name === "apiRequest") {
      const m = call.arguments[0];
      return !!m && ts.isStringLiteralLike(m) && m.text.toUpperCase() !== "GET";
    }
    if (name === "fetch") {
      const opts = call.arguments[1] && strip(call.arguments[1]);
      if (opts && ts.isObjectLiteralExpression(opts)) {
        for (const p of opts.properties) {
          if (ts.isPropertyAssignment(p) && propName(p.name) === "method" && ts.isStringLiteralLike(p.initializer)) return p.initializer.text.toUpperCase() !== "GET";
        }
      }
    }
    return false;
  }

  // ── response / body bindings ───────────────────────────────────────────────
  // name → { checked: does this read throw on not-ok on its path? }
  interface Binding { checked: boolean; fn: ts.Node | undefined }
  const responses = new Map<string, Binding[]>();
  const bodies = new Map<string, Binding[]>();
  const fnOf = (n: ts.Node) => { for (let p = n.parent; p; p = p.parent) if (isFn(p)) return p; return undefined; };
  const add = (m: Map<string, Binding[]>, k: string, b: Binding) => { const a = m.get(k) ?? []; a.push(b); m.set(k, a); };

  /** Walk outward from a read call through `.then/.catch/.json` and `await`, returning the outermost expression. */
  function chainTop(call: ts.Expression): ts.Expression {
    let e: ts.Expression = call;
    for (;;) {
      const p = e.parent;
      if (p && (ts.isParenthesizedExpression(p) || ts.isAwaitExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p))) { e = p; continue; }
      if (p && ts.isPropertyAccessExpression(p) && p.expression === e && p.parent && ts.isCallExpression(p.parent) && p.parent.expression === p) { e = p.parent; continue; }
      return e;
    }
  }
  /** Every call in a chain from the read outward. */
  function chainCalls(read: ts.CallExpression): ts.CallExpression[] {
    const out: ts.CallExpression[] = [];
    let e: ts.Expression = read;
    for (;;) {
      const p = e.parent;
      if (p && (ts.isParenthesizedExpression(p) || ts.isAwaitExpression(p) || ts.isAsExpression(p) || ts.isNonNullExpression(p))) { e = p; continue; }
      if (p && ts.isPropertyAccessExpression(p) && p.expression === e && p.parent && ts.isCallExpression(p.parent) && p.parent.expression === p) { e = p.parent; out.push(p.parent); continue; }
      return out;
    }
  }
  const mentionsOk = (n: ts.Node): boolean => {
    let y = false;
    const w = (x: ts.Node) => { if (y) return; if (ts.isPropertyAccessExpression(x) && x.name.text === "ok") y = true; else if (ts.isCallExpression(x) && CHECKERS.has(calleeName(x) ?? "")) y = true; else ts.forEachChild(x, w); };
    w(n);
    return y;
  };

  for (const read of readCalls) {
    const name = calleeName(read)!;
    const calls = chainCalls(read);
    // `.then(okOrThrow)` passes the checker by reference; `.then((r) => okOrThrow(r))` / `r.ok` inline.
    const selfChecked = SELF_CHECKING.has(name) || calls.some((c) => c.arguments.some((a) => mentionsOk(a) || (ts.isIdentifier(strip(a)) && CHECKERS.has((strip(a) as ts.Identifier).text))));
    const top = chainTop(read);
    const decl = top.parent;
    const parsed = calls.some((c) => /^(json|text)$/.test(calleeName(c) ?? "") || ((calleeName(c) === "then") && c.arguments[0] && mentionsJson(c.arguments[0])));
    if (decl && ts.isVariableDeclaration(decl) && decl.initializer === top && ts.isIdentifier(decl.name)) {
      add(parsed ? bodies : responses, decl.name.text, { checked: selfChecked, fn: fnOf(decl) });
    } else if (decl && ts.isBinaryExpression(decl) && decl.operatorToken.kind === ts.SyntaxKind.EqualsToken && decl.right === top && ts.isIdentifier(decl.left)) {
      add(parsed ? bodies : responses, decl.left.text, { checked: selfChecked, fn: fnOf(decl) });
    }
    // `.then((r) => …)` directly on a raw fetch binds a response.
    for (const c of calls) {
      if (calleeName(c) === "then" && c.arguments[0]) {
        const f = strip(c.arguments[0]);
        if ((ts.isArrowFunction(f) || ts.isFunctionExpression(f)) && f.parameters[0] && ts.isIdentifier(f.parameters[0].name)) {
          const idx = calls.indexOf(c);
          const afterParse = calls.slice(0, idx).some((x) => /^(json|text)$/.test(calleeName(x) ?? "") || (calleeName(x) === "then" && x.arguments[0] && mentionsJson(x.arguments[0])));
          add(afterParse ? bodies : responses, f.parameters[0].name.text, { checked: selfChecked, fn: f });
        }
      }
    }
  }
  function mentionsJson(n: ts.Node): boolean {
    let y = false;
    const w = (x: ts.Node) => { if (y) return; if (ts.isCallExpression(x) && /^(json|text)$/.test(calleeName(x) ?? "")) y = true; else ts.forEachChild(x, w); };
    w(n);
    return y;
  }
  // `const json = await res.json()` — a body parsed from a bound response.
  const collectBodies = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      const init = strip(n.initializer);
      const inner = ts.isAwaitExpression(init) ? strip(init.expression) : init;
      if (ts.isCallExpression(inner) && /^(json|text)$/.test(calleeName(inner) ?? "")) {
        const recv = strip(inner.expression);
        if (ts.isPropertyAccessExpression(recv) && ts.isIdentifier(strip(recv.expression))) {
          const rb = bindingFor(responses, (strip(recv.expression) as ts.Identifier).text, n);
          if (rb) add(bodies, n.name.text, { checked: rb.checked || responseCheckedIn(rb, (strip(recv.expression) as ts.Identifier).text), fn: fnOf(n) });
        }
      }
    }
    ts.forEachChild(n, collectBodies);
  };
  function bindingFor(m: Map<string, Binding[]>, name: string, at: ts.Node): Binding | undefined {
    const list = m.get(name);
    if (!list) return undefined;
    for (let p: ts.Node | undefined = at; p; p = p.parent) {
      const b = list.find((x) => x.fn === p);
      if (b) return b;
    }
    return list.find((x) => x.fn === undefined);
  }
  /** Does the response's own function check it (`.ok` read, or a checker called on it)? */
  function responseCheckedIn(b: Binding, name: string): boolean {
    const root = b.fn ?? sf;
    let y = false;
    const w = (x: ts.Node) => {
      if (y) return;
      if (ts.isPropertyAccessExpression(x) && x.name.text === "ok" && ts.isIdentifier(strip(x.expression)) && (strip(x.expression) as ts.Identifier).text === name) y = true;
      else if (ts.isPropertyAccessExpression(x) && x.name.text === "status" && ts.isIdentifier(strip(x.expression)) && (strip(x.expression) as ts.Identifier).text === name) y = true;
      else if (ts.isCallExpression(x) && CHECKERS.has(calleeName(x) ?? "") && x.arguments.some((a) => ts.isIdentifier(strip(a)) && (strip(a) as ts.Identifier).text === name)) y = true;
      else ts.forEachChild(x, w);
    };
    w(root);
    return y;
  }
  collectBodies(sf);

  // ── detection ──────────────────────────────────────────────────────────────
  /** Is `cond` a not-ok test (`!x.ok`, `x.ok === false`, `!x.ok || …`)? Returns the polarity: true = the consequent is the failure. */
  function okTest(cond0: ts.Expression): boolean | null {
    const cond = strip(cond0);
    const isOk = (e: ts.Expression) => { const s = strip(e); return ts.isPropertyAccessExpression(s) && s.name.text === "ok"; };
    if (ts.isPrefixUnaryExpression(cond) && cond.operator === ts.SyntaxKind.ExclamationToken && isOk(cond.operand)) return true;
    if (isOk(cond)) return false;
    if (ts.isBinaryExpression(cond)) {
      const k = cond.operatorToken.kind;
      if ((k === ts.SyntaxKind.EqualsEqualsEqualsToken || k === ts.SyntaxKind.EqualsEqualsToken) && isOk(cond.left) && cond.right.kind === ts.SyntaxKind.FalseKeyword) return true;
      if (k === ts.SyntaxKind.BarBarToken) { const l = okTest(cond.left); if (l === true) return true; const r = okTest(cond.right); if (r === true) return true; }
      if (k === ts.SyntaxKind.AmpersandAmpersandToken) { const l = okTest(cond.left); if (l === false) return false; }
    }
    return null;
  }

  /** `r.status === 404`, `r.status >= 400`, `r.status === 429` — a branch on a failure status. */
  function statusFailure(cond0: ts.Expression): boolean {
    const cond = strip(cond0);
    if (!ts.isBinaryExpression(cond)) return false;
    const k = cond.operatorToken.kind;
    if (k === ts.SyntaxKind.BarBarToken || k === ts.SyntaxKind.AmpersandAmpersandToken) return statusFailure(cond.left) || statusFailure(cond.right);
    const l = strip(cond.left), r = strip(cond.right);
    const isStatus = ts.isPropertyAccessExpression(l) && l.name.text === "status";
    const n = ts.isNumericLiteral(r) ? Number(r.text) : NaN;
    if (!isStatus || !(n >= 400)) return false;
    return k === ts.SyntaxKind.EqualsEqualsEqualsToken || k === ts.SyntaxKind.EqualsEqualsToken || k === ts.SyntaxKind.GreaterThanEqualsToken || k === ts.SyntaxKind.GreaterThanToken;
  }
  /** Inside a not-ok branch or a catch clause: reading the error, not answering. */
  function inErrorContext(n: ts.Node): boolean {
    for (let p: ts.Node | undefined = n.parent, c: ts.Node = n; p; c = p, p = p.parent) {
      if (ts.isCatchClause(p)) return true;
      if (ts.isIfStatement(p) && c === p.thenStatement && statusFailure(p.expression)) return true;
      if (ts.isIfStatement(p) && c === p.thenStatement && okTest(p.expression) === true) return true;
      if (ts.isIfStatement(p) && c === p.elseStatement && okTest(p.expression) === false) return true;
      if (ts.isConditionalExpression(p) && ((c === p.whenTrue && okTest(p.condition) === true) || (c === p.whenFalse && okTest(p.condition) === false))) return true;
      if (ts.isCallExpression(p) && calleeName(p) === "Error") return true;
      if (ts.isThrowStatement(p) || ts.isNewExpression(p)) return true;
    }
    return false;
  }
  /** Is the node part of the read population (a read chain, a read's function, or a queryFn body)? */
  // The function that made the read, and every callback in the read's own
  // chain (`fetch(u).then((r) => r.ok ? … : [])` decides inside the callback).
  const readFns = new Set<ts.Node | undefined>(readCalls.map((r) => fnOf(r)));
  for (const r of readCalls) {
    for (const c of chainCalls(r)) for (const a of c.arguments) { const f = strip(a); if (ts.isArrowFunction(f) || ts.isFunctionExpression(f)) readFns.add(f); }
  }
  const inReadScope = (n: ts.Node) => inQueryFn(n) || readFns.has(fnOf(n));

  const visit = (n: ts.Node) => {
    // not-ok branch
    if (ts.isIfStatement(n) && inReadScope(n)) {
      const pol = okTest(n.expression);
      if (pol !== null) {
        const fail = pol ? n.thenStatement : n.elseStatement;
        const lit = fail && yieldedLit(fail);
        if (lit && !inErrorContext(n)) hit(n, "not-ok-branch", lit);
      }
    }
    // not-ok ternary
    if (ts.isConditionalExpression(n) && inReadScope(n)) {
      const pol = okTest(n.condition);
      if (pol !== null) {
        const fail = pol ? n.whenTrue : n.whenFalse;
        if (isLit(fail)) hit(n, "not-ok-ternary", fail);
      }
    }
    // catch handler on a read chain (or anywhere in a queryFn)
    if (ts.isCallExpression(n)) {
      const nm = calleeName(n);
      const handler = nm === "catch" ? n.arguments[0] : nm === "then" ? n.arguments[1] : undefined;
      if (handler && ts.isPropertyAccessExpression(strip(n.expression))) {
        const recv = (strip(n.expression) as ts.PropertyAccessExpression).expression;
        const onRead = chainHasRead(recv) || inQueryFn(n);
        if (onRead && !errorBodyParse(recv, n)) {
          // A returned literal reaches someone only if the chain's value is
          // used; a setter call delivers it to the renderer either way.
          const lit = valueUsed(n) ? handlerLit(handler) : handlerSetterLit(handler);
          if (lit) hit(n, "catch-handler", lit);
        }
      }
    }
    // try/catch around a read
    if (ts.isTryStatement(n) && n.catchClause && (blockHasRead(n.tryBlock) || inQueryFn(n)) && !inErrorContext(n)) {
      const lit = yieldedLit(n.catchClause.block);
      if (lit) hit(n, "try-catch", lit);
    }
    // unchecked fallback
    if (ts.isBinaryExpression(n) && (n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || n.operatorToken.kind === ts.SyntaxKind.BarBarToken) && isLit(n.right)) {
      const root = rootIdent(n.left);
      if (root) {
        const b = bindingFor(bodies, root, n) ?? bindingFor(responses, root, n);
        if (b && !b.checked && !inErrorContext(n)) {
          const rb = bindingFor(responses, root, n);
          if (!(rb && responseCheckedIn(rb, root))) hit(n, "unchecked-fallback", n.right);
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  function rootIdent(e0: ts.Expression): string | null {
    let e = strip(e0);
    for (;;) {
      if (ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e)) e = strip(e.expression);
      else if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(strip(e.expression))) e = strip((strip(e.expression) as ts.PropertyAccessExpression).expression);
      else break;
    }
    return ts.isIdentifier(e) ? e.text : null;
  }
  function chainHasRead(e0: ts.Expression): boolean {
    let e = strip(e0);
    for (;;) {
      if (ts.isAwaitExpression(e)) { e = strip(e.expression); continue; }
      if (ts.isCallExpression(e)) {
        if (READ_CALLEES.has(calleeName(e) ?? "") && readCalls.includes(e)) return true;
        const c = strip(e.expression);
        if (ts.isPropertyAccessExpression(c)) { e = strip(c.expression); continue; }
        return false;
      }
      if (ts.isIdentifier(e)) return !!(bindingFor(responses, e.text, e) || bindingFor(bodies, e.text, e));
      return false;
    }
  }
  /** `.json()/.text()` caught inside a not-ok branch / catch clause: an error-body parse. */
  function errorBodyParse(recv: ts.Expression, at: ts.Node): boolean {
    const r = strip(recv);
    return ts.isCallExpression(r) && /^(json|text)$/.test(calleeName(r) ?? "") && inErrorContext(at);
  }
  /** Is a call's value used (returned, awaited into something, assigned, passed)? */
  function valueUsed(call: ts.Node): boolean {
    let e: ts.Node = call;
    while (e.parent && (ts.isParenthesizedExpression(e.parent) || ts.isAwaitExpression(e.parent) || ts.isAsExpression(e.parent))) e = e.parent;
    const p = e.parent;
    if (!p) return false;
    if (ts.isExpressionStatement(p)) return false;
    if (ts.isVoidExpression(p)) return false;
    if (ts.isArrowFunction(p) && p.body === e) return valueUsed(p) || !isEffectCallback(p);
    return true;
  }
  /** An arrow passed to useEffect / setInterval / setTimeout / an event handler: its return is discarded. */
  function isEffectCallback(f: ts.ArrowFunction): boolean {
    const p = f.parent;
    if (ts.isCallExpression(p)) return /^(useEffect|useLayoutEffect|setInterval|setTimeout|requestAnimationFrame|addEventListener|forEach)$/.test(calleeName(p) ?? "");
    if (ts.isJsxExpression(p) || ts.isJsxAttribute(p?.parent)) return true;
    return false;
  }
  function blockHasRead(b: ts.Block): boolean {
    let y = false;
    const w = (x: ts.Node) => { if (y) return; if (ts.isCallExpression(x) && readCalls.includes(x)) { y = true; return; } ts.forEachChild(x, w); };
    w(b);
    return y;
  }
  visit(sf);

  const parseErrors = (sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics?.length ?? 0;
  return { sites, reads: readCalls.length, queryFns: queryFnBodies.length, writes, parseErrors };
}

function propName(n: ts.PropertyName): string | null {
  if (ts.isIdentifier(n) || ts.isStringLiteralLike(n)) return n.text;
  return null;
}

export const keyOf = (s: Pick<Site, "file" | "where" | "shape">) => `${s.file}#${s.where}#${s.shape}`;
