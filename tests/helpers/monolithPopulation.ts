/**
 * monolithPopulation.ts — derives, BY PARSE, the two populations the monolith
 * splits must preserve:
 *
 *   1. SCHEDULER — every job registration reachable from `runScheduledJobs()`.
 *      The walk starts at that function's body and follows every identifier
 *      that resolves to a function: a top-level function in the same file, a
 *      static `import { x } from "./y"`, or a `import("./y").then(({ x }) => …)`
 *      destructure — descending into any target under server/jobs/. Everything
 *      it reads is recorded:
 *        - `trackInterval(cb, ms)`               → interval + the locks inside cb
 *        - `scheduleSelfRescheduling({ name, intervalMs, initialDelayMs })`
 *        - `withJobLock("<name>", ttl, …)`       → lock name + TTL
 *        - `setTimeout(cb, ms)` / `setInterval`  → delay
 *        - a call to a function imported from OUTSIDE server/jobs (a service's
 *          `startX`, say) → `ext:<name>`, so dropping one is visible too
 *        - every reached function NAME → `fn:<name>`
 *      Numeric arguments are EVALUATED (literals, arithmetic, and `const`s in
 *      enclosing scope), so moving `const THIRTY_MINUTES = 30 * 60 * 1000` along
 *      with its job is neutral while changing the number is not.
 *
 *      A start function moved into a module the scheduler never calls is simply
 *      not reached — its registrations leave the population. That is the
 *      "built but unwired" defect this exists to catch.
 *
 *   2. STORAGE FACADE — every method on `DatabaseStorage.prototype`: the class's
 *      own methods plus every member of every repo object passed to the
 *      `Object.assign(DatabaseStorage.prototype, …)` call (each repo file parsed
 *      for its `export const <name> = { … }`), and every member declared on
 *      `IStorage` (including the interfaces it extends from server/storage/*).
 *
 * The parser never visits a comment, so prose naming a job or method cannot be
 * read as one (CLAUDE.md, "a gate reads its own documentation as the defect").
 */
import ts from "typescript";
import { existsSync, readFileSync } from "fs";
import { dirname, relative, resolve } from "path";

export const REPO_ROOT = resolve(__dirname, "../..");
const JOBS_DIR = resolve(REPO_ROOT, "server/jobs");

const sfCache = new Map<string, ts.SourceFile>();
function parse(abs: string): ts.SourceFile {
  let sf = sfCache.get(abs);
  if (!sf) {
    sf = ts.createSourceFile(abs, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    sfCache.set(abs, sf);
  }
  return sf;
}

function resolveModule(fromFile: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = resolve(dirname(fromFile), spec);
  for (const cand of [base + ".ts", base + ".tsx", resolve(base, "index.ts"), base]) {
    if (existsSync(cand) && cand.endsWith(".ts")) return cand;
  }
  return null;
}

function underJobs(abs: string | null): abs is string {
  return !!abs && abs.startsWith(JOBS_DIR + "/");
}

/** Top-level function-like declaration named `name` in `sf`. */
function findTopLevelFunction(sf: ts.SourceFile, name: string): ts.Node | null {
  for (const st of sf.statements) {
    if (ts.isFunctionDeclaration(st) && st.name?.text === name && st.body) return st;
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (
          ts.isIdentifier(d.name) && d.name.text === name && d.initializer &&
          (ts.isArrowFunction(d.initializer) || ts.isFunctionExpression(d.initializer))
        ) return d.initializer;
      }
    }
  }
  return null;
}

/** `name` is declared at top level as something other than a function (const value, type, interface, class, enum). */
function declaresNonFunction(sf: ts.SourceFile, name: string): boolean {
  for (const st of sf.statements) {
    if ((ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) && st.name?.text === name) return true;
    if (ts.isVariableStatement(st) && st.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name)) return true;
  }
  return false;
}

/** Static named imports of `sf`: local name → { module, imported name }. */
function staticImports(sf: ts.SourceFile): Map<string, { spec: string; name: string }> {
  const out = new Map<string, { spec: string; name: string }>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const spec = st.moduleSpecifier.text;
    const nb = st.importClause.namedBindings;
    if (nb && ts.isNamedImports(nb)) {
      for (const el of nb.elements) {
        out.set(el.name.text, { spec, name: (el.propertyName ?? el.name).text });
      }
    }
  }
  return out;
}

/** `import("<spec>").then(({ a, b: c }) => …)` → binds a→a, c→b inside the arrow. */
function dynamicImportBindings(call: ts.CallExpression): { spec: string; binds: Map<string, string>; body: ts.Node } | null {
  const callee = call.expression;
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "then") return null;
  const inner = callee.expression;
  if (!ts.isCallExpression(inner) || inner.expression.kind !== ts.SyntaxKind.ImportKeyword) return null;
  const arg0 = inner.arguments[0];
  if (!arg0 || !ts.isStringLiteralLike(arg0)) return null;
  const fn = call.arguments[0];
  if (!fn || !(ts.isArrowFunction(fn) || ts.isFunctionExpression(fn))) return null;
  const binds = new Map<string, string>();
  const p = fn.parameters[0];
  if (p && ts.isObjectBindingPattern(p.name)) {
    for (const el of p.name.elements) {
      if (ts.isIdentifier(el.name)) {
        const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
        binds.set(el.name.text, imported);
      }
    }
  }
  return { spec: arg0.text, binds, body: fn };
}

/** `const { a, b: c } = await import("<spec>")` → spec + bindings. */
function awaitImportBindings(d: ts.VariableDeclaration): { spec: string; binds: Map<string, string> } | null {
  let init = d.initializer;
  if (!init || !ts.isObjectBindingPattern(d.name)) return null;
  if (ts.isAwaitExpression(init)) init = init.expression;
  while (ts.isParenthesizedExpression(init)) init = init.expression;
  if (!ts.isCallExpression(init) || init.expression.kind !== ts.SyntaxKind.ImportKeyword) return null;
  const a0 = init.arguments[0];
  if (!a0 || !ts.isStringLiteralLike(a0)) return null;
  const binds = new Map<string, string>();
  for (const el of d.name.elements) {
    if (ts.isIdentifier(el.name)) {
      binds.set(el.name.text, el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text);
    }
  }
  return { spec: a0.text, binds };
}

/** Find `const NAME = <init>` visible from `at` (enclosing blocks / function bodies / file). */
function findConstInit(at: ts.Node, name: string): ts.Expression | null {
  let n: ts.Node | undefined = at;
  while (n) {
    const stmts: readonly ts.Statement[] | undefined =
      ts.isBlock(n) || ts.isSourceFile(n) ? n.statements : undefined;
    if (stmts) {
      for (const st of stmts) {
        if (!ts.isVariableStatement(st)) continue;
        for (const d of st.declarationList.declarations) {
          if (ts.isIdentifier(d.name) && d.name.text === name && d.initializer) return d.initializer;
        }
      }
    }
    n = n.parent;
  }
  return null;
}

/** Evaluate a numeric schedule expression; falls back to its source text. */
export function evalNum(e: ts.Expression | undefined, depth = 0): string {
  if (!e) return "∅";
  const v = evalInner(e, depth);
  return typeof v === "number" ? String(v) : v;
}
function evalInner(e: ts.Expression, depth: number): number | string {
  if (depth > 20) return e.getText();
  if (ts.isNumericLiteral(e)) return Number(e.text);
  if (ts.isParenthesizedExpression(e)) return evalInner(e.expression, depth + 1);
  if (ts.isAsExpression(e) || ts.isSatisfiesExpression?.(e)) return evalInner((e as ts.AsExpression).expression, depth + 1);
  if (ts.isPrefixUnaryExpression(e) && e.operator === ts.SyntaxKind.MinusToken) {
    const v = evalInner(e.operand, depth + 1);
    return typeof v === "number" ? -v : e.getText();
  }
  if (ts.isBinaryExpression(e)) {
    const l = evalInner(e.left, depth + 1);
    const r = evalInner(e.right, depth + 1);
    if (typeof l === "number" && typeof r === "number") {
      switch (e.operatorToken.kind) {
        case ts.SyntaxKind.AsteriskToken: return l * r;
        case ts.SyntaxKind.PlusToken: return l + r;
        case ts.SyntaxKind.MinusToken: return l - r;
        case ts.SyntaxKind.SlashToken: return l / r;
      }
    }
    return `${typeof l === "number" ? l : l} ${e.operatorToken.getText()} ${typeof r === "number" ? r : r}`;
  }
  if (ts.isIdentifier(e)) {
    const init = findConstInit(e, e.text);
    if (init) return evalInner(init, depth + 1);
    return e.text;
  }
  return e.getText().replace(/\s+/g, " ");
}

function strArg(e: ts.Expression | undefined): string | null {
  return e && ts.isStringLiteralLike(e) ? e.text : null;
}

function objProp(o: ts.ObjectLiteralExpression, key: string): ts.Expression | undefined {
  for (const p of o.properties) {
    if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === key) {
      return p.initializer;
    }
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === key) return p.name;
  }
  return undefined;
}

function calleeName(call: ts.CallExpression): string | null {
  const c = call.expression;
  if (ts.isIdentifier(c)) return c.text;
  return null;
}

export interface SchedulerPopulation {
  /** every call in the entry function, in SOURCE ORDER, with its enclosing guards */
  entrySequence: string[];
  /** sorted multiset of registration records */
  registrations: string[];
  /** sorted set of reached function names */
  functions: string[];
  /** sorted set of out-of-jobs functions called from reached code */
  external: string[];
  /** files the walk read (repo-relative), for the report */
  files: string[];
}

export function schedulerPopulation(
  entryFile = resolve(REPO_ROOT, "server/jobs/runScheduledJobs.ts"),
  entryFn = "runScheduledJobs",
): SchedulerPopulation {
  const registrations: string[] = [];
  const functions = new Set<string>();
  const external = new Set<string>();
  const files = new Set<string>();
  const visited = new Set<string>();

  function visitFn(file: string, name: string): void {
    const key = `${file}#${name}`;
    if (visited.has(key)) return;
    visited.add(key);
    const sf = parse(file);
    const fn = findTopLevelFunction(sf, name);
    if (!fn) {
      // A constant, type or class export is not a function to descend into.
      // Anything else the module does not declare is recorded, never skipped
      // silently — a walker that cannot complete must COUNT the unit.
      if (!declaresNonFunction(sf, name)) registrations.push(`UNRESOLVED ${relative(REPO_ROOT, file)}#${name}`);
      return;
    }
    files.add(relative(REPO_ROOT, file));
    functions.add(name);
    walk(fn, file, sf, staticImports(sf), new Map());
  }

  type DynBinds = Map<string, { file: string | null; name: string }>;

  function resolveIdent(
    id: string, file: string, sf: ts.SourceFile,
    imports: Map<string, { spec: string; name: string }>, dyn: DynBinds,
  ): { kind: "jobs"; file: string; name: string } | { kind: "ext"; name: string } | null {
    const d = dyn.get(id);
    if (d) return underJobs(d.file) ? { kind: "jobs", file: d.file, name: d.name } : { kind: "ext", name: d.name };
    if (findTopLevelFunction(sf, id)) return { kind: "jobs", file, name: id };
    const imp = imports.get(id);
    if (imp) {
      const target = resolveModule(file, imp.spec);
      return underJobs(target) ? { kind: "jobs", file: target, name: imp.name } : { kind: "ext", name: imp.name };
    }
    return null;
  }

  function locksIn(node: ts.Node): string[] {
    const out: string[] = [];
    const go = (n: ts.Node) => {
      if (ts.isCallExpression(n) && calleeName(n) === "withJobLock") {
        const s = strArg(n.arguments[0]);
        out.push(s ?? `<${n.arguments[0]?.getText()}>`);
      }
      ts.forEachChild(n, go);
    };
    go(node);
    return out.sort();
  }

  function walk(
    node: ts.Node, file: string, sf: ts.SourceFile,
    imports: Map<string, { spec: string; name: string }>, dyn: DynBinds,
  ): void {
    // `const { x } = await import("./y")` binds x for the rest of its block.
    // Without this, a job body that calls into a service this way was dropped
    // from `external` SILENTLY (independent audit, 2026-12-06).
    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      let next: DynBinds | null = null;
      for (const st of node.statements) {
        if (!ts.isVariableStatement(st)) continue;
        for (const d of st.declarationList.declarations) {
          const b = awaitImportBindings(d);
          if (!b) continue;
          next ??= new Map(dyn);
          const target = resolveModule(file, b.spec);
          for (const [local, imported] of b.binds) next.set(local, { file: target, name: imported });
        }
      }
      if (next) dyn = next;
    }
    if (ts.isCallExpression(node)) {
      const dynImp = dynamicImportBindings(node);
      if (dynImp) {
        const target = resolveModule(file, dynImp.spec);
        const next: DynBinds = new Map(dyn);
        for (const [local, imported] of dynImp.binds) next.set(local, { file: target, name: imported });
        // walk the import() call itself and the callback with the new bindings
        walk(node.expression, file, sf, imports, dyn);
        for (const a of node.arguments) walk(a, file, sf, imports, next);
        return;
      }
      const cn = calleeName(node);
      if (cn === "trackInterval") {
        registrations.push(`trackInterval interval=${evalNum(node.arguments[1])} locks=[${locksIn(node.arguments[0] ?? node)}]`);
      } else if (cn === "scheduleSelfRescheduling") {
        const o = node.arguments[0];
        if (o && ts.isObjectLiteralExpression(o)) {
          const nm = objProp(o, "name");
          registrations.push(
            `selfRescheduling name=${strArg(nm) ?? `<${nm?.getText()}>`} interval=${evalNum(objProp(o, "intervalMs"))} initialDelay=${evalNum(objProp(o, "initialDelayMs"))}`,
          );
        } else {
          registrations.push(`selfRescheduling <${o?.getText()}>`);
        }
      } else if (cn === "withJobLock") {
        registrations.push(`withJobLock name=${strArg(node.arguments[0]) ?? `<${node.arguments[0]?.getText()}>`} ttl=${evalNum(node.arguments[1])}`);
      } else if (cn === "setTimeout" || cn === "setInterval") {
        registrations.push(`${cn} delay=${evalNum(node.arguments[1])}`);
      }
      if (cn) {
        const r = resolveIdent(cn, file, sf, imports, dyn);
        if (r?.kind === "ext") external.add(r.name);
      }
    }
    if (ts.isIdentifier(node)) {
      // Calls AND references (a process fn handed to withJobLock is a reference).
      const parent = node.parent;
      const isDeclName =
        (ts.isFunctionDeclaration(parent) || ts.isVariableDeclaration(parent) || ts.isParameter(parent) ||
          ts.isBindingElement(parent) || ts.isImportSpecifier(parent)) && (parent as { name?: ts.Node }).name === node;
      const isPropName =
        (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
        (ts.isPropertyAssignment(parent) && parent.name === node);
      if (!isDeclName && !isPropName) {
        const r = resolveIdent(node.text, file, sf, imports, dyn);
        if (r?.kind === "jobs") visitFn(r.file, r.name);
      }
    }
    ts.forEachChild(node, (c) => walk(c, file, sf, imports, dyn));
  }

  visitFn(entryFile, entryFn);

  // THE ENTRY SEQUENCE — ordered, NOT sorted, with the guards around each call.
  // The sets above are sorted, so on their own they cannot see a start call
  // moved behind `if (false)`, reordered, or duplicated (independent audit,
  // 2026-12-06: `if (false as boolean) startSoleneAuditJob();` stayed green).
  const entrySf = parse(entryFile);
  const entryNode = findTopLevelFunction(entrySf, entryFn);
  const entrySequence: string[] = [];
  const guardsOf = (n: ts.Node): string[] => {
    const g: string[] = [];
    let child: ts.Node = n;
    for (let p = n.parent; p && p !== entryNode; child = p, p = p.parent) {
      const t = (e: ts.Node) => e.getText().replace(/\s+/g, " ");
      if (ts.isIfStatement(p) && child !== p.expression) g.unshift(`${child === p.elseStatement ? "else" : "if"}(${t(p.expression)})`);
      else if (ts.isConditionalExpression(p) && child !== p.condition) g.unshift(`${child === p.whenFalse ? "else" : "if"}(${t(p.condition)})`);
      else if (ts.isBinaryExpression(p) && child === p.right &&
        [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(p.operatorToken.kind)) {
        g.unshift(`${p.operatorToken.getText()}(${t(p.left)})`);
      } else if (ts.isCatchClause(p)) g.unshift("catch");
      else if (ts.isFunctionLike(p)) g.unshift("fn");
    }
    return g;
  };
  const seq = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const c = n.expression;
      const name = ts.isIdentifier(c) ? c.text
        : c.kind === ts.SyntaxKind.ImportKeyword ? `import(${n.arguments[0]?.getText()})`
        : ts.isPropertyAccessExpression(c) ? `.${c.name.text}` : null;
      if (name) entrySequence.push([...guardsOf(n), name].join(" > "));
    }
    ts.forEachChild(n, seq);
  };
  if (entryNode) seq(entryNode);
  else entrySequence.push(`UNRESOLVED entry ${entryFn}`);

  return {
    entrySequence,
    registrations: registrations.sort(),
    functions: [...functions].sort(),
    external: [...external].sort(),
    files: [...files].sort(),
  };
}

// ── storage facade ──────────────────────────────────────────────────────────

function interfaceMembers(sf: ts.SourceFile, name: string, file: string, out: Set<string>, seen: Set<string>): boolean {
  const key = `${file}#${name}`;
  if (seen.has(key)) return true;
  seen.add(key);
  const imports = staticImports(sf);
  for (const st of sf.statements) {
    if (!ts.isInterfaceDeclaration(st) || st.name.text !== name) continue;
    for (const m of st.members) {
      if (m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name))) out.add(m.name.text);
    }
    for (const h of st.heritageClauses ?? []) {
      for (const t of h.types) {
        const base = t.expression.getText();
        if (interfaceMembers(sf, base, file, out, seen)) continue;
        const imp = imports.get(base);
        const target = imp ? resolveModule(file, imp.spec) : null;
        if (!target || !interfaceMembers(parse(target), imp!.name, target, out, seen)) {
          out.add(`UNRESOLVED_BASE ${base}`);
        }
      }
    }
    return true;
  }
  return false;
}

function objectLiteralMembers(o: ts.ObjectLiteralExpression): string[] {
  const out: string[] = [];
  for (const p of o.properties) {
    if ((ts.isMethodDeclaration(p) || ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
      p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) {
      out.push(p.name.text);
    } else if (ts.isGetAccessorDeclaration(p) && ts.isIdentifier(p.name)) {
      out.push(p.name.text);
    } else {
      out.push(`UNREADABLE_MEMBER ${p.getText().slice(0, 40)}`);
    }
  }
  return out;
}

export interface StoragePopulation {
  /** sorted set of methods on DatabaseStorage.prototype (class + mixed-in repos) */
  facade: string[];
  /** sorted set of members declared on IStorage (incl. extended interfaces) */
  iStorage: string[];
  /** repo objects mixed in, in Object.assign order */
  mixins: string[];
  /** members defined by the class AND/OR more than one mixin — a later one silently wins */
  shadowed: string[];
}

export function storagePopulation(file = resolve(REPO_ROOT, "server/storage.ts")): StoragePopulation {
  const sf = parse(file);
  const imports = staticImports(sf);
  const facade = new Set<string>();
  const iStorage = new Set<string>();
  const mixins: string[] = [];
  const definers = new Map<string, string[]>();
  const define = (m: string, by: string) => definers.set(m, [...(definers.get(m) ?? []), by]);

  interfaceMembers(sf, "IStorage", file, iStorage, new Set());

  for (const st of sf.statements) {
    if (ts.isClassDeclaration(st) && st.name?.text === "DatabaseStorage") {
      for (const m of st.members) {
        if (ts.isMethodDeclaration(m) && m.name && ts.isIdentifier(m.name)) {
          facade.add(m.name.text);
          define(m.name.text, "class");
        }
      }
    }
  }

  const visitAssign = (n: ts.Node) => {
    if (
      ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) &&
      n.expression.expression.getText() === "Object" && n.expression.name.text === "assign" &&
      n.arguments[0]?.getText() === "DatabaseStorage.prototype"
    ) {
      for (const a of n.arguments.slice(1)) {
        const nm = a.getText();
        mixins.push(nm);
        const imp = imports.get(nm);
        const target = imp ? resolveModule(file, imp.spec) : null;
        let found = false;
        if (target) {
          for (const s of parse(target).statements) {
            if (!ts.isVariableStatement(s)) continue;
            for (const d of s.declarationList.declarations) {
              let init = d.initializer;
              while (init && (ts.isAsExpression(init) || ts.isSatisfiesExpression?.(init))) init = (init as ts.AsExpression).expression;
              if (ts.isIdentifier(d.name) && d.name.text === imp!.name && init && ts.isObjectLiteralExpression(init)) {
                for (const m of objectLiteralMembers(init)) {
                  facade.add(m);
                  define(m, nm);
                }
                found = true;
              }
            }
          }
        }
        if (!found) facade.add(`UNRESOLVED_MIXIN ${nm}`);
      }
    }
    ts.forEachChild(n, visitAssign);
  };
  visitAssign(sf);

  const shadowed = [...definers].filter(([, by]) => by.length > 1).map(([m, by]) => `${m} <- ${by.join(", ")}`).sort();
  return { facade: [...facade].sort(), iStorage: [...iStorage].sort(), mixins, shadowed };
}
