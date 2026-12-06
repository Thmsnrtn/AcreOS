/**
 * Per-QUERY error-consumption analysis (TypeScript AST, not a substring scan).
 *
 * THE DEFECT CLASS: "failed is not empty". A page that reads `data` from a
 * query and renders an empty state ("You're all caught up", "$0", "no deals")
 * without ever looking at `isError` / `error` tells a customer their book is
 * empty when the truth is that AcreOS could not read it. A per-FILE check
 * ("this file mentions QueryErrorState") cannot see it: one query in a file can
 * be guarded while its sibling is not.
 *
 * WHAT THIS MEASURES, per query call in a component:
 *   - is the result's DATA read (a query nobody reads data from is not at risk)?
 *   - is its ERROR consumed — `isError` / `error` / `isLoadingError` /
 *     `isRefetchError` / `status` — in the SAME function that made the call, or
 *     is the whole result handed on (delegated)?
 *
 * WHAT COUNTS AS A QUERY CALL:
 *   - the react-query primitives (`useQuery`, `useInfiniteQuery`,
 *     `useSuspenseQuery`), and
 *   - any wrapper hook that returns one. Wrappers are DERIVED from the hook
 *     files (not listed by hand): a hook whose every return is a query call
 *     (or a result bound from one) is "direct" and exposes the full result; a
 *     hook that returns its own object is "derived" and exposes the error only
 *     if that object carries an error key. A derived hook that drops the error
 *     is itself a finding (`hookDropsError`): every consumer of it is blind.
 *
 * EXTRACTION SHAPES, each with a canary in failedIsNotEmpty.test.ts:
 *   destructure · renamed destructure · rest (delegated) · identifier +
 *   member access · identifier passed on (delegated) · inline `.data` ·
 *   returned (a hook's own pass-through) · array destructure / anything else
 *   (UNDETERMINED).
 *
 * A walker that cannot classify a call must COUNT it, never skip it: every
 * call that is not understood lands in `undetermined`, and the surfaces
 * assert that list is empty. Nothing here is a regex over source.
 */
import ts from "typescript";

export const QUERY_PRIMITIVES: ReadonlySet<string> = new Set(["useQuery", "useInfiniteQuery", "useSuspenseQuery"]);

/** Result keys that mean "the failure was looked at". */
export const ERROR_KEYS: ReadonlySet<string> = new Set(["isError", "error", "isLoadingError", "isRefetchError", "status"]);

/** Result keys that mean "the payload was read". */
const DATA_KEYS: ReadonlySet<string> = new Set(["data", "pages"]);
/** Keys of a query result that carry no payload: reading them is not reading data. */
const STATE_KEYS: ReadonlySet<string> = new Set([
  "isLoading", "isFetching", "isPending", "isSuccess", "isFetched", "isRefetching", "isPlaceholderData",
  "isStale", "fetchStatus", "refetch", "isInitialLoading", "isPaused", "dataUpdatedAt", "errorUpdatedAt",
  "failureCount", "failureReason", "errorUpdateCount",
]);
/** A derived hook returns its own object, so any key that is neither error nor state is payload. */
const isPayloadKey = (key: string, anyKeyIsData: boolean): boolean =>
  anyKeyIsData ? !ERROR_KEYS.has(key) && !STATE_KEYS.has(key) : DATA_KEYS.has(key);

export interface HookInfo {
  name: string;
  file: string;
  kind: "direct" | "derived";
  /** direct: always true. derived: true only when the returned object carries an error key. */
  exposesError: boolean;
}

export interface QueryUse {
  file: string;
  line: number;
  /** The enclosing function (the component or hook) that made the call. */
  fn: string;
  callee: string;
  shape: "destructure" | "identifier" | "inline" | "returned" | "delegated-arg";
  dataRead: boolean;
  /** Error consumed, or the whole result handed on. */
  errorConsumed: boolean;
  /** How the error was handled when consumed. */
  via: "key" | "delegated" | "none";
  /** The callee is a derived hook that never exposes an error. */
  blindHook: boolean;
}

export interface Undetermined {
  file: string;
  line: number;
  callee: string;
  why: string;
}

export interface Analysis {
  uses: QueryUse[];
  undetermined: Undetermined[];
}

const parse = (text: string, fileName: string) =>
  ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

type FnLike = ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration;
const isFnLike = (n: ts.Node): n is FnLike =>
  ts.isFunctionDeclaration(n) || ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isMethodDeclaration(n);

function calleeName(call: ts.CallExpression): string | null {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.name)) return e.name.text; // ns.useQuery
  return null;
}

function enclosingFn(node: ts.Node): FnLike | null {
  for (let p = node.parent; p; p = p.parent) if (isFnLike(p)) return p;
  return null;
}

function fnName(fn: FnLike | null, sf: ts.SourceFile): string {
  if (!fn) return "<module>";
  if ((ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn)) && fn.name) return fn.name.text;
  const p = fn.parent;
  if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) return p.name.text;
  if (p && ts.isCallExpression(p)) return `${calleeName(p) ?? "call"}(…)`; // forwardRef(...), memo(...)
  return `<anonymous@${sf.getLineAndCharacterOfPosition(fn.getStart(sf)).line + 1}>`;
}

const skipParens = (n: ts.Node): ts.Node => {
  let cur = n;
  while (ts.isParenthesizedExpression(cur.parent) || ts.isAsExpression(cur.parent) || ts.isNonNullExpression(cur.parent)) cur = cur.parent;
  return cur;
};

/** Identifier references to `local` inside `scope`, excluding the declaration itself and property-name positions. */
function referencesTo(scope: ts.Node, local: string, decl: ts.Node): ts.Identifier[] {
  const out: ts.Identifier[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n) && n.text === local && n !== decl) {
      const p = n.parent;
      const isMemberName = ts.isPropertyAccessExpression(p) && p.name === n;
      const isKey = (ts.isPropertyAssignment(p) && p.name === n) || (ts.isBindingElement(p) && p.propertyName === n);
      const isOwnBinding = ts.isBindingElement(p) && p.name === n && p === decl.parent;
      if (!isMemberName && !isKey && !isOwnBinding) out.push(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(scope);
  return out;
}

/** Classify one query call that is the initializer of a variable declaration. */
function classifyDeclared(
  call: ts.CallExpression,
  decl: ts.VariableDeclaration,
  scope: ts.Node,
  /** A derived hook returns its own object, so ANY key it hands back is payload, not just `data`. */
  anyKeyIsData: boolean,
): Pick<QueryUse, "shape" | "dataRead" | "errorConsumed" | "via"> | null {
  if (ts.isObjectBindingPattern(decl.name)) {
    let dataRead = false;
    let consumed = false;
    let delegated = false;
    for (const el of decl.name.elements) {
      if (el.dotDotDotToken) {
        delegated = true; // `...rest` hands everything on
        dataRead = true;
        continue;
      }
      const key = ts.isIdentifier(el.propertyName ?? el.name) ? (el.propertyName ?? el.name).getText() : null;
      const local = ts.isIdentifier(el.name) ? el.name.text : null;
      if (key === null) continue;
      // A nested/aliased pattern binding is read if its local name is referenced.
      const used = local === null ? true : referencesTo(scope, local, el.name).length > 0;
      if (isPayloadKey(key, anyKeyIsData) && used) dataRead = true;
      if (ERROR_KEYS.has(key) && used) consumed = true;
    }
    return {
      shape: "destructure",
      dataRead,
      errorConsumed: consumed || delegated,
      via: consumed ? "key" : delegated ? "delegated" : "none",
    };
  }
  if (ts.isIdentifier(decl.name)) {
    const refs = referencesTo(scope, decl.name.text, decl.name);
    let dataRead = false;
    let consumed = false;
    let delegated = false;
    for (const r of refs) {
      const p = r.parent;
      if (ts.isPropertyAccessExpression(p) && p.expression === r) {
        if (isPayloadKey(p.name.text, anyKeyIsData)) dataRead = true;
        if (ERROR_KEYS.has(p.name.text)) consumed = true;
      } else {
        // Passed as an argument, a JSX attribute, spread, returned, aliased...
        delegated = true;
        dataRead = true;
      }
    }
    return { shape: "identifier", dataRead, errorConsumed: consumed || delegated, via: consumed ? "key" : delegated ? "delegated" : "none" };
  }
  return null; // array pattern etc.
}

export function analyzeSource(text: string, fileName: string, hooks: ReadonlyMap<string, HookInfo>): Analysis {
  const sf = parse(text, fileName);
  const uses: QueryUse[] = [];
  const undetermined: Undetermined[] = [];

  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node);
      const hook = name ? hooks.get(name) : undefined;
      if (name && (QUERY_PRIMITIVES.has(name) || hook)) {
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const fn = enclosingFn(node);
        const scope: ts.Node = fn ?? sf;
        const where = skipParens(node);
        const parent = where.parent;
        const base = { file: fileName, line, fn: fnName(fn, sf), callee: name, blindHook: hook ? !hook.exposesError : false };

        if (ts.isVariableDeclaration(parent) && parent.initializer === where) {
          const c = classifyDeclared(node, parent, scope, hook?.kind === "derived");
          if (c === null) undetermined.push({ file: fileName, line, callee: name, why: "result bound to a pattern this analysis does not read (array/nested)" });
          else uses.push({ ...base, ...c, errorConsumed: base.blindHook ? false : c.errorConsumed, via: base.blindHook ? "none" : c.via });
        } else if (ts.isPropertyAccessExpression(parent) && parent.expression === where) {
          const key = parent.name.text;
          uses.push({
            ...base,
            shape: "inline",
            dataRead: isPayloadKey(key, hook?.kind === "derived"),
            errorConsumed: !base.blindHook && ERROR_KEYS.has(key),
            via: !base.blindHook && ERROR_KEYS.has(key) ? "key" : "none",
          });
        } else if (ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === where)) {
          uses.push({ ...base, shape: "returned", dataRead: false, errorConsumed: true, via: "delegated" });
        } else if (ts.isCallExpression(parent) || ts.isJsxExpression(parent) || ts.isPropertyAssignment(parent) || ts.isSpreadElement(parent)) {
          uses.push({ ...base, shape: "delegated-arg", dataRead: true, errorConsumed: !base.blindHook, via: base.blindHook ? "none" : "delegated" });
        } else if (ts.isExpressionStatement(parent)) {
          uses.push({ ...base, shape: "inline", dataRead: false, errorConsumed: true, via: "delegated" }); // result discarded: nothing is rendered from it
        } else {
          undetermined.push({ file: fileName, line, callee: name, why: `call appears in an unrecognized position (${ts.SyntaxKind[parent.kind]})` });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { uses, undetermined };
}

/** Violations: the payload is read but the error is never looked at. */
/** A read whose error is consumed nowhere, through a hook that CAN expose it. */
export const violationsOf = (a: Analysis): QueryUse[] => a.uses.filter((u) => u.dataRead && !u.errorConsumed && !u.blindHook);

/**
 * A read through a hook that DROPS the error: the caller cannot consume what it is never handed.
 * Counted on its own (never skipped) so the fix is the hook, and pinned down-only by the ratchet.
 */
export const blindReadsOf = (a: Analysis): QueryUse[] => a.uses.filter((u) => u.dataRead && u.blindHook);

// ── Wrapper hooks, derived from the hook files ────────────────────────────

function returnedExpressions(fn: FnLike): ts.Expression[] {
  const out: ts.Expression[] = [];
  if (fn.body && !ts.isBlock(fn.body)) return [fn.body];
  const visit = (n: ts.Node) => {
    if (n !== fn && isFnLike(n)) return; // a nested function's returns are not this hook's
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
    ts.forEachChild(n, visit);
  };
  if (fn.body) visit(fn.body);
  return out;
}

const unwrap = (e: ts.Expression): ts.Expression => {
  let cur: ts.Expression = e;
  while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur)) cur = cur.expression;
  return cur;
};

function hookFunctions(sf: ts.SourceFile): Array<{ name: string; fn: FnLike }> {
  const out: Array<{ name: string; fn: FnLike }> = [];
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name && /^use[A-Z]/.test(st.name.text)) out.push({ name: st.name.text, fn: st });
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name) && /^use[A-Z]/.test(d.name.text) && d.initializer) {
          const init = unwrap(d.initializer);
          if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) out.push({ name: d.name.text, fn: init });
        }
      }
    }
  }
  return out;
}

/**
 * Derive the query-wrapper hooks from hook source files. Iterates to a
 * fixpoint so a wrapper of a wrapper is found.
 */
export function collectQueryHooks(files: ReadonlyArray<{ path: string; text: string }>): Map<string, HookInfo> {
  const parsed = files.map((f) => ({ path: f.path, sf: parse(f.text, f.path) }));
  const found = new Map<string, HookInfo>();

  for (let round = 0; round < 6; round++) {
    let changed = false;
    for (const { path, sf } of parsed) {
      for (const { name, fn } of hookFunctions(sf)) {
        if (found.has(name)) continue;
        const isQueryCall = (c: ts.Node): c is ts.CallExpression => {
          if (!ts.isCallExpression(c)) return false;
          const n = calleeName(c);
          return !!n && (QUERY_PRIMITIVES.has(n) || found.has(n));
        };
        // Locals bound from a query call, to follow `const q = useQuery(...); return q;`.
        const boundFromQuery = new Set<string>();
        const scan = (n: ts.Node) => {
          if (n !== fn && isFnLike(n)) return;
          if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && isQueryCall(unwrap(n.initializer))) boundFromQuery.add(n.name.text);
          ts.forEachChild(n, scan);
        };
        if (fn.body) scan(fn.body);
        const hasAnyQuery = (() => {
          let any = false;
          const s = (n: ts.Node) => {
            if (n !== fn && isFnLike(n)) return;
            if (isQueryCall(n)) any = true;
            ts.forEachChild(n, s);
          };
          if (fn.body) s(fn.body);
          return any;
        })();
        if (!hasAnyQuery) continue;

        const rets = returnedExpressions(fn).map(unwrap);
        if (rets.length === 0) continue;
        const direct = rets.every((r) => isQueryCall(r) || (ts.isIdentifier(r) && boundFromQuery.has(r.text)));
        if (direct) {
          found.set(name, { name, file: path, kind: "direct", exposesError: true });
          changed = true;
          continue;
        }
        // Derived: returns its own object. It exposes the error only if some key says so.
        const objs = rets.filter(ts.isObjectLiteralExpression);
        if (objs.length === 0) continue; // returns something else (a mutation hook, a callback...) — not a query hook
        const keyed = (o: ts.ObjectLiteralExpression) =>
          o.properties.some((p) => {
            if (ts.isSpreadAssignment(p)) {
              const e = unwrap(p.expression);
              return ts.isIdentifier(e) && boundFromQuery.has(e.text); // `...query` carries the error
            }
            const nm = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null;
            return nm !== null && ERROR_KEYS.has(nm);
          });
        found.set(name, { name, file: path, kind: "derived", exposesError: objs.every(keyed) });
        changed = true;
      }
    }
    if (!changed) break;
  }
  return found;
}
