/**
 * A consumer of an agent-data resolver reads only keys that resolver returns.
 *
 * `resolveAgentData("<agent>")` returns a plain `Record<string, any>`, so the
 * type checker accepts any key. A consumer that reads a key the resolver never
 * produces gets `undefined`, and `|| 0` turns that into a measurement nobody
 * took. Measured 2026-12-18: the founder morning briefing read
 * `sentinelData.healthyJobs` / `failedJobs` while the sentinel resolver returns
 * `jobsHealthy` / `jobsFailed`, so it printed "All 0 jobs healthy", failed jobs
 * were always 0, and `allClear` / `healthScore` could never see a failure.
 *
 * founderMrrIsNeverNotePayments.test.ts (d) holds this for `forge_revenue`.
 * This gate holds it for EVERY resolver, over a derived population:
 *
 *   RESOLVERS — parsed from agentDataResolvers.ts: the registry is the one
 *     identifier the file assigns functions onto (`resolvers.x = async …`),
 *     and every reference to it must be a shape this gate understands. Each
 *     resolver's declared keys are the union over EVERY `return` in its own
 *     body (nested functions excluded); a return that is not an object
 *     literal, or a spread/computed key, makes the resolver undeclarable and
 *     fails. Keys the accessor itself can return (`resolverError`) are
 *     declared for every resolver.
 *
 *   CONSUMERS — every call to an exported accessor (any exported function
 *     that indexes the registry), under any local alias (`import { x as y }`,
 *     `const { x: y } = await import(…)`), plus any wrapper that forwards its
 *     parameter to an accessor (`getLiveData(c) { return resolveAgentData(c) }`)
 *     — across server/ and client/src, by TypeScript parse. Each call's result
 *     is followed through `.catch`, `await`, `as`, a `Promise.all` slot,
 *     aliases and destructuring to every property read.
 *
 * Where the result leaves the analysable scope (stored on another object,
 * passed to a function, spread), the site is COUNTED as unfollowed and
 * printed; that count may only shrink. A site the probe reads nothing from
 * fails — a follower that silently stops matching reads like a clean tree.
 * Canary fixtures below hide an undeclared key in every shape the follower
 * relies on and assert each one goes red.
 */
import { describe, it, expect, vi } from "vitest";
import ts from "typescript";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { REPO_ROOT, listServerSources, rel } from "../helpers/serverPopulation";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const RESOLVER_FILE = "server/services/agentDataResolvers.ts";

// ── Parsing ─────────────────────────────────────────────────────────────────

function parseText(name: string, text: string): ts.SourceFile {
  return ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, name.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

function visit(node: ts.Node, fn: (n: ts.Node) => void | "skip") {
  if (fn(node) === "skip") return;
  node.forEachChild((c) => visit(c, fn));
}

const lineOf = (sf: ts.SourceFile, n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

const isWrapper = (n: ts.Node): n is ts.ParenthesizedExpression | ts.AsExpression | ts.NonNullExpression | ts.SatisfiesExpression | ts.TypeAssertion =>
  ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isSatisfiesExpression(n) || ts.isTypeAssertionExpression(n);

const unwrap = (e: ts.Expression): ts.Expression => {
  let x = e;
  while (isWrapper(x)) x = x.expression;
  return x;
};

/** Climb from `n` through TS-only wrappers to the outermost expression that is still the same value. */
function climbWrappers(n: ts.Node): ts.Node {
  let x = n;
  while (x.parent && isWrapper(x.parent) && x.parent.expression === x) x = x.parent;
  return x;
}

function enclosingFunction(n: ts.Node): ts.Node {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) if (ts.isFunctionLike(p)) return p;
  return n.getSourceFile();
}

const keyText = (name: ts.PropertyName | undefined): string | null =>
  name && (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) ? name.text : null;

// ── Resolver population ─────────────────────────────────────────────────────

interface Resolver {
  name: string;
  line: number;
  keys: Set<string>;
  problems: string[];
}

interface ResolverModel {
  registry: string;
  accessors: string[];
  resolvers: Map<string, Resolver>;
  /** Keys every accessor may return regardless of resolver (`resolverError`). */
  universalKeys: Set<string>;
  problems: string[];
}

/** Return statements that belong to `fn` itself — not to a function nested in it. */
function ownReturnExpressions(fn: ts.SignatureDeclaration): Array<ts.Expression | null> {
  const body = (fn as ts.FunctionLikeDeclaration).body;
  if (!body) return [];
  if (!ts.isBlock(body)) return [body as ts.Expression];
  const out: Array<ts.Expression | null> = [];
  visit(body, (n) => {
    if (n !== body && ts.isFunctionLike(n)) return "skip";
    if (ts.isReturnStatement(n)) out.push(n.expression ?? null);
  });
  return out;
}

function declaredKeysOf(fn: ts.SignatureDeclaration, sf: ts.SourceFile): { keys: Set<string>; problems: string[] } {
  const keys = new Set<string>();
  const problems: string[] = [];
  const returns = ownReturnExpressions(fn);
  if (returns.length === 0) problems.push("has no return statement");
  for (const r of returns) {
    const e = r && unwrap(r);
    if (!e || !ts.isObjectLiteralExpression(e)) {
      problems.push(`line ${lineOf(sf, r ?? fn)}: returns something other than an object literal (${r ? r.getText(sf).slice(0, 60) : "nothing"})`);
      continue;
    }
    for (const p of e.properties) {
      const k = ts.isSpreadAssignment(p) ? null : keyText(p.name);
      if (k === null) problems.push(`line ${lineOf(sf, p)}: key not statically known (${p.getText(sf).slice(0, 60)})`);
      else keys.add(k);
    }
  }
  return { keys, problems };
}

function deriveResolvers(sf: ts.SourceFile): ResolverModel {
  const problems: string[] = [];

  // The registry: the identifier that top-level statements assign functions onto.
  const targets = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isExpressionStatement(st)) continue;
    const e = st.expression;
    if (!ts.isBinaryExpression(e) || e.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
    const left = e.left;
    if ((ts.isPropertyAccessExpression(left) || ts.isElementAccessExpression(left)) && ts.isIdentifier(left.expression) && ts.isFunctionLike(unwrap(e.right))) {
      targets.add(left.expression.text);
    }
  }
  if (targets.size !== 1) problems.push(`expected exactly one registry identifier, found [${[...targets].join(", ")}]`);
  const registry = [...targets][0] ?? "";

  const resolvers = new Map<string, Resolver>();
  const add = (name: string | null, fn: ts.Node, at: ts.Node) => {
    if (!name) { problems.push(`line ${lineOf(sf, at)}: a resolver registered under a non-literal name`); return; }
    if (!ts.isFunctionLike(fn)) { problems.push(`line ${lineOf(sf, at)}: resolver ${name} is not a function literal`); return; }
    const { keys, problems: p } = declaredKeysOf(fn, sf);
    resolvers.set(name, { name, line: lineOf(sf, at), keys, problems: p });
  };

  // Every reference to the registry must be a shape this gate reads.
  const accessors: string[] = [];
  const universalKeys = new Set<string>();
  visit(sf, (n) => {
    if (!ts.isIdentifier(n) || n.text !== registry) return;
    const p = n.parent;
    // declaration: `const resolvers: … = { … }`
    if (ts.isVariableDeclaration(p) && p.name === n) {
      const init = p.initializer && unwrap(p.initializer);
      if (!init || !ts.isObjectLiteralExpression(init)) { problems.push(`registry ${registry} is not initialised with an object literal`); return; }
      for (const prop of init.properties) {
        if (ts.isPropertyAssignment(prop)) add(keyText(prop.name), unwrap(prop.initializer), prop);
        else if (ts.isMethodDeclaration(prop)) add(keyText(prop.name), prop, prop);
        else problems.push(`line ${lineOf(sf, prop)}: registry initialiser holds an unreadable member (${prop.getText(sf).slice(0, 60)})`);
      }
      return;
    }
    // registration: `resolvers.x = fn` / `resolvers["x"] = fn`
    if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === n) {
      const asg = p.parent;
      if (ts.isBinaryExpression(asg) && asg.left === p && asg.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const name = ts.isPropertyAccessExpression(p) ? p.name.text : ts.isStringLiteralLike(p.argumentExpression) ? p.argumentExpression.text : null;
        add(name, unwrap(asg.right), asg);
        return;
      }
      // lookup inside an exported accessor: `resolvers[codename]`
      if (ts.isElementAccessExpression(p)) {
        let fn: ts.Node | undefined = p.parent;
        while (fn && !ts.isFunctionDeclaration(fn)) fn = fn.parent;
        if (fn && ts.isFunctionDeclaration(fn) && fn.name && fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) {
          if (!accessors.includes(fn.name.text)) accessors.push(fn.name.text);
          for (const r of ownReturnExpressions(fn)) {
            const e = r && unwrap(r);
            if (e && ts.isObjectLiteralExpression(e)) for (const prop of e.properties) {
              const k = ts.isSpreadAssignment(prop) ? null : keyText(prop.name);
              if (k) universalKeys.add(k);
            }
          }
          return;
        }
      }
    }
    // membership test: `codename in resolvers` (hasResolver — returns a boolean, not data)
    if (ts.isBinaryExpression(p) && p.right === n && p.operatorToken.kind === ts.SyntaxKind.InKeyword) return;
    problems.push(`line ${lineOf(sf, n)}: unrecognised use of the registry (${p.getText(sf).slice(0, 80)}) — a resolver may be added or read in a way this gate cannot see`);
  });

  return { registry, accessors, resolvers, universalKeys, problems };
}

// ── Consumer population ─────────────────────────────────────────────────────

interface Read { key: string; line: number; at: string }

interface Site {
  file: string;
  line: number;
  via: string;
  /** Resolver codename, or null when the call's argument is not a string literal. */
  resolver: string | null;
  reads: Read[];
  /** Whole-object generic renders (JSON.stringify, Object.entries, truthiness) — read no named key. */
  opaque: string[];
  /** Places the result left the analysable scope; reads beyond them are not followed. */
  unfollowed: string[];
  /** This call is the body of a wrapper accessor; its callers are sites in their own right. */
  forwardedAs: string | null;
}

const GENERIC_RENDERERS = new Set(["JSON.stringify", "Object.entries", "Object.keys", "Object.values"]);

/** Names a file binds an accessor to: the accessor's own name, and any alias. */
function localAccessorNames(sf: ts.SourceFile, accessors: Set<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const a of accessors) out.set(a, a);
  visit(sf, (n) => {
    if (ts.isImportSpecifier(n)) {
      const orig = (n.propertyName ?? n.name).text;
      if (accessors.has(orig)) out.set(n.name.text, orig);
    }
    if (ts.isBindingElement(n) && ts.isObjectBindingPattern(n.parent) && ts.isIdentifier(n.name)) {
      const orig = n.propertyName ? keyText(n.propertyName) : n.name.text;
      if (orig && accessors.has(orig)) out.set(n.name.text, orig);
    }
  });
  return out;
}

/** The accessor a call targets: `name(…)` under a local alias, or `obj.name(…)`. */
function calledAccessor(call: ts.CallExpression, local: Map<string, string>, accessors: Set<string>): string | null {
  const callee = unwrap(call.expression);
  if (ts.isIdentifier(callee)) return local.get(callee.text) ?? null;
  if (ts.isPropertyAccessExpression(callee) && accessors.has(callee.name.text)) return callee.name.text;
  return null;
}

/** Climb from a call to the expression that carries its awaited value: `.catch(…)`, `await`, `as`, parens. */
function climbValue(call: ts.Node): ts.Node {
  let expr = call;
  for (;;) {
    const p = expr.parent;
    if (!p) return expr;
    if (ts.isPropertyAccessExpression(p) && p.expression === expr && (p.name.text === "catch" || p.name.text === "finally") &&
        ts.isCallExpression(p.parent) && p.parent.expression === p) { expr = p.parent; continue; }
    if (ts.isAwaitExpression(p) || (isWrapper(p) && p.expression === expr)) { expr = p; continue; }
    return expr;
  }
}

function functionLabel(fn: ts.Node): string | null {
  if ((ts.isFunctionDeclaration(fn) || ts.isMethodDeclaration(fn)) && fn.name && ts.isIdentifier(fn.name)) return fn.name.text;
  if ((ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && ts.isVariableDeclaration(fn.parent) && ts.isIdentifier(fn.parent.name)) return fn.parent.name.text;
  if ((ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) && ts.isPropertyAssignment(fn.parent)) return keyText(fn.parent.name);
  return null;
}

function analyseFile(file: string, sf: ts.SourceFile, accessors: Map<string, number>): Site[] {
  const names = new Set(accessors.keys());
  const local = localAccessorNames(sf, names);
  const sites: Site[] = [];

  visit(sf, (n) => {
    if (!ts.isCallExpression(n)) return;
    const via = calledAccessor(n, local, names);
    if (!via) return;
    const argIdx = accessors.get(via)!;
    const arg = n.arguments[argIdx];
    const site: Site = {
      file, line: lineOf(sf, n), via,
      resolver: arg && ts.isStringLiteralLike(arg) ? arg.text : null,
      reads: [], opaque: [], unfollowed: [], forwardedAs: null,
    };
    sites.push(site);

    const scope = enclosingFunction(n);
    const value = climbValue(n);
    const parent = value.parent;

    // a wrapper accessor: `getLiveData(c) { return resolveAgentData(c) }`
    if ((ts.isReturnStatement(parent) || (ts.isArrowFunction(parent) && parent.body === value)) && ts.isFunctionLike(scope)) {
      const params = (scope as ts.SignatureDeclaration).parameters;
      const pIdx = arg && ts.isIdentifier(unwrap(arg)) ? params.findIndex((p) => ts.isIdentifier(p.name) && p.name.text === (unwrap(arg) as ts.Identifier).text) : -1;
      const label = functionLabel(scope);
      if (pIdx >= 0 && label) { site.forwardedAs = `${label}#${pIdx}`; return; }
    }
    bindValue(sf, value, scope, site, new Set());
  });
  return sites;
}

/** Bind whatever slot `value` lands in, then follow it. */
function bindValue(sf: ts.SourceFile, value: ts.Node, scope: ts.Node, site: Site, seen: Set<string>) {
  const parent = value.parent;
  if (ts.isVariableDeclaration(parent) && parent.initializer === value) return bindName(sf, parent.name, scope, site, seen);

  // `const [a, b] = await Promise.all([resolveAgentData("x"), …])`
  if (ts.isArrayLiteralExpression(parent)) {
    const idx = parent.elements.indexOf(value as ts.Expression);
    const arr = climbWrappers(parent);
    const all = arr.parent;
    if (ts.isCallExpression(all) && all.arguments[0] === arr && all.expression.getText(sf) === "Promise.all") {
      const v = climbValue(all);
      const decl = v.parent;
      if (ts.isVariableDeclaration(decl) && decl.initializer === v && ts.isArrayBindingPattern(decl.name)) {
        const el = decl.name.elements[idx];
        if (el && ts.isBindingElement(el) && !el.dotDotDotToken) return bindName(sf, el.name, scope, site, seen);
      }
    }
    site.unfollowed.push(`line ${lineOf(sf, value)}: array element not bound through Promise.all`);
    return;
  }
  useOf(sf, value, scope, site, seen);
}

function bindName(sf: ts.SourceFile, name: ts.BindingName, scope: ts.Node, site: Site, seen: Set<string>) {
  if (ts.isObjectBindingPattern(name)) return destructure(sf, name, site);
  if (ts.isArrayBindingPattern(name)) { site.unfollowed.push(`line ${lineOf(sf, name)}: array destructuring of a resolver result`); return; }
  if (seen.has(name.text)) return;
  seen.add(name.text);
  let refs = 0;
  visit(scope, (n) => {
    if (!ts.isIdentifier(n) || n.text !== name.text || n === name) return;
    const p = n.parent;
    if (ts.isPropertyAccessExpression(p) && p.name === n) return;
    if ((ts.isPropertyAssignment(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p)) && p.name === n) return;
    if (ts.isBindingElement(p) && p.propertyName === n) return;
    if ((ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p) || ts.isFunctionDeclaration(p)) && p.name === n) return;
    if (ts.isImportSpecifier(p) || ts.isImportClause(p)) return;
    refs++;
    useOf(sf, n, scope, site, seen);
  });
  if (refs === 0) site.unfollowed.push(`line ${lineOf(sf, name)}: \`${name.text}\` is bound but never referenced in its scope`);
}

function destructure(sf: ts.SourceFile, pat: ts.ObjectBindingPattern, site: Site) {
  for (const el of pat.elements) {
    if (el.dotDotDotToken) { site.unfollowed.push(`line ${lineOf(sf, el)}: rest element \`${el.getText(sf)}\``); continue; }
    const k = el.propertyName ? keyText(el.propertyName) : ts.isIdentifier(el.name) ? el.name.text : null;
    if (k === null) site.unfollowed.push(`line ${lineOf(sf, el)}: computed destructuring key`);
    else site.reads.push({ key: k, line: lineOf(sf, el), at: el.getText(sf) });
  }
}

/** Classify one use of a value that holds a resolver result. */
function useOf(sf: ts.SourceFile, node: ts.Node, scope: ts.Node, site: Site, seen: Set<string>) {
  const n = climbWrappers(node);
  const p = n.parent;
  const at = `line ${lineOf(sf, n)}`;
  if (ts.isPropertyAccessExpression(p) && p.expression === n) { site.reads.push({ key: p.name.text, line: lineOf(sf, p), at: p.getText(sf) }); return; }
  if (ts.isElementAccessExpression(p) && p.expression === n) {
    if (ts.isStringLiteralLike(p.argumentExpression)) site.reads.push({ key: p.argumentExpression.text, line: lineOf(sf, p), at: p.getText(sf) });
    else site.unfollowed.push(`${at}: computed key \`${p.getText(sf).slice(0, 60)}\``);
    return;
  }
  if (ts.isVariableDeclaration(p) && p.initializer === n) return bindName(sf, p.name, scope, site, seen);
  if (ts.isCallExpression(p) && p.arguments.includes(n as ts.Expression) && GENERIC_RENDERERS.has(p.expression.getText(sf))) {
    site.opaque.push(`${at}: ${p.expression.getText(sf)}`);
    return;
  }
  if (ts.isBinaryExpression(p) && p.left === n && (p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken || p.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
    site.opaque.push(`${at}: truthiness`);
    return;
  }
  if (ts.isIfStatement(p) || ts.isPrefixUnaryExpression(p)) { site.opaque.push(`${at}: truthiness`); return; }
  const how =
    ts.isSpreadAssignment(p) || ts.isSpreadElement(p) ? "spread into another object" :
    ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p) ? `stored as property \`${p.getText(sf).slice(0, 60)}\`` :
    ts.isCallExpression(p) || ts.isNewExpression(p) ? `passed to \`${p.expression.getText(sf).slice(0, 60)}\`` :
    ts.isReturnStatement(p) || (ts.isArrowFunction(p) && p.body === n) ? "returned" :
    ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.EqualsToken ? `assigned to \`${p.left.getText(sf).slice(0, 60)}\`` :
    ts.SyntaxKind[p.kind];
  site.unfollowed.push(`${at}: ${how}`);
}

/** All sites across `files`, including callers of wrapper accessors, to a fixpoint. */
function analyse(files: Array<{ file: string; sf: ts.SourceFile; text: string }>, exported: string[]): Site[] {
  const accessors = new Map<string, number>(exported.map((a) => [a, 0]));
  for (;;) {
    const names = [...accessors.keys()];
    const all: Site[] = [];
    for (const f of files) {
      if (!names.some((a) => f.text.includes(a))) continue;
      all.push(...analyseFile(f.file, f.sf, accessors));
    }
    let grew = false;
    for (const s of all) {
      if (!s.forwardedAs) continue;
      const [label, idx] = s.forwardedAs.split("#");
      if (!accessors.has(label)) { accessors.set(label, Number(idx)); grew = true; }
    }
    if (!grew) return all;
  }
}

interface Verdict { undeclared: string[]; unknownResolver: string[]; vacuous: string[] }

function judge(sites: Site[], model: ResolverModel): Verdict {
  const union = new Set<string>(model.universalKeys);
  for (const r of model.resolvers.values()) for (const k of r.keys) union.add(k);
  const v: Verdict = { undeclared: [], unknownResolver: [], vacuous: [] };
  for (const s of sites) {
    if (s.forwardedAs) continue;
    const where = `${s.file}:${s.line}`;
    if (s.reads.length + s.opaque.length + s.unfollowed.length === 0) v.vacuous.push(`${where} (${s.via}) — no use of the result was found`);
    if (s.resolver !== null && !model.resolvers.has(s.resolver)) { v.unknownResolver.push(`${where}: "${s.resolver}" names no resolver — it always returns {}`); continue; }
    const declared = s.resolver === null ? union : new Set([...model.resolvers.get(s.resolver)!.keys, ...model.universalKeys]);
    for (const r of s.reads) {
      if (!declared.has(r.key)) v.undeclared.push(`${s.file}:${r.line} reads \`${r.key}\` off ${s.resolver ?? "a dynamically named resolver"} (${r.at})`);
    }
  }
  return v;
}

// ── The real tree ───────────────────────────────────────────────────────────

function clientSources(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === "node_modules") continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== "__tests__") walk(p); }
      else if (/\.tsx?$/.test(e.name) && !/\.(test|spec)\.tsx?$/.test(e.name) && !e.name.endsWith(".d.ts")) out.push(p);
    }
  };
  walk(join(REPO_ROOT, "client/src"));
  return out.sort();
}

/** Measured 2026-12-18: 1,801 server and 1,016 client files. Falling means the walk stopped descending. */
const SERVER_FILE_FLOOR = 1_750;
const CLIENT_FILE_FLOOR = 1_000;
/** Measured 2026-12-18: 10 resolvers (atlas, sophie, forge, beacon, sentinel, ledger, shield, oracle, compass, crucible). */
const RESOLVER_FLOOR = 10;
/** Measured 2026-12-18: 25 accessor call sites (24 consumers + 1 wrapper body). */
const SITE_FLOOR = 25;
/** Measured 2026-12-18: 11 named-resolver sites the follower reads named keys from. */
const SITES_WITH_KEY_READS_FLOOR = 11;
/**
 * Sites whose result leaves the analysable scope (stored on an object, passed
 * on, spread). Their downstream reads are NOT checked. Measured 2026-12-18: 12
 * (the five morning-briefing slots handed to the AI briefing writer, three
 * proactive-engine checks handing `data` to their `act`, and four dynamic
 * sites that store or spread the result).
 * It may only shrink — lower it when one is made followable.
 */
const UNFOLLOWED_SITE_CEILING = 12;

const model = deriveResolvers(parseText(RESOLVER_FILE, readFileSync(join(REPO_ROOT, RESOLVER_FILE), "utf8")));

const serverFiles = listServerSources();
const clientFiles = clientSources();
const population = [...serverFiles, ...clientFiles].map((abs) => {
  const text = readFileSync(abs, "utf8");
  const file = rel(abs);
  return { file, text, get sf() { return parseText(file, text); } };
});

describe("agent-data resolvers: the resolver population", () => {
  it("is derived from the registry, with every registry use understood", () => {
    expect(model.problems, "agentDataResolvers.ts registers or reads resolvers in a shape this gate cannot see").toEqual([]);
    expect(model.registry).not.toBe("");
    expect(model.resolvers.size, "fewer resolvers than measured — the registration probe stopped matching").toBeGreaterThanOrEqual(RESOLVER_FLOOR);
    expect(model.accessors, "no exported accessor indexes the registry — the consumer population would be empty").toContain("resolveAgentData");
    expect(model.universalKeys, "the accessor's own error object was not read").toContain("resolverError");
  });

  it("every resolver declares its keys in object-literal returns (each one non-empty)", () => {
    for (const r of model.resolvers.values()) {
      expect(r.problems, `resolver ${r.name} (line ${r.line}) cannot be declared`).toEqual([]);
      expect(r.keys.size, `resolver ${r.name} declared no keys — the return probe read nothing`).toBeGreaterThan(0);
    }
    // The resolver this gate was written for, read through the derivation.
    expect(model.resolvers.get("sentinel_devops")?.keys).toContain("jobsFailed");
  });
});

describe("agent-data resolvers: every consumer reads only declared keys", () => {
  const sites = analyse(population, model.accessors);
  const consumers = sites.filter((s) => !s.forwardedAs);

  it("reads the whole population", () => {
    expect(serverFiles.length, "the server walk shrank").toBeGreaterThanOrEqual(SERVER_FILE_FLOOR);
    expect(clientFiles.length, "the client walk shrank").toBeGreaterThanOrEqual(CLIENT_FILE_FLOOR);
    expect(sites.length, "fewer accessor call sites than measured — the call probe stopped matching").toBeGreaterThanOrEqual(SITE_FLOOR);
    const withReads = consumers.filter((s) => s.resolver !== null && s.reads.length > 0);
    expect(withReads.length, "fewer named-key consumers than measured — the binding follower stopped reading").toBeGreaterThanOrEqual(SITES_WITH_KEY_READS_FLOOR);
  });

  it("each consumer site yields at least one classified use, and names a real resolver", () => {
    const v = judge(sites, model);
    expect(v.vacuous, "the follower found no use of these results — it read nothing, which reads like clean").toEqual([]);
    expect(v.unknownResolver).toEqual([]);
  });

  it("every resolver with a consumer has that consumer followed", () => {
    const byResolver = new Map<string, Site[]>();
    for (const s of consumers) if (s.resolver) byResolver.set(s.resolver, [...(byResolver.get(s.resolver) ?? []), s]);
    for (const [name, list] of byResolver) {
      const uses = list.reduce((a, s) => a + s.reads.length + s.opaque.length + s.unfollowed.length, 0);
      expect(uses, `${name}: ${list.length} consumer site(s), none followed`).toBeGreaterThan(0);
    }
  });

  it("no consumer reads a key its resolver does not return", () => {
    const v = judge(sites, model);
    expect(
      v.undeclared,
      "these read a key the resolver never returns — it is always undefined, and `|| 0` / a template turns it into a measurement nobody took",
    ).toEqual([]);
  });

  it("unfollowed consumers are counted and reported — the count may only shrink", () => {
    const unfollowed = consumers.filter((s) => s.unfollowed.length > 0);
    const report = [
      `resolvers: ${model.resolvers.size}; accessor call sites: ${sites.length} (${sites.filter((s) => s.forwardedAs).length} wrapper bodies)`,
      ...[...model.resolvers.keys()].sort().map((name) => {
        const list = consumers.filter((s) => s.resolver === name);
        return `  ${name}: ${list.length} named site(s), ${list.reduce((a, s) => a + s.reads.length, 0)} key read(s), ${list.filter((s) => s.unfollowed.length).length} unfollowed`;
      }),
      `  (dynamic codename): ${consumers.filter((s) => s.resolver === null).length} site(s) — reads checked against the union of all resolvers`,
      `unfollowed sites (${unfollowed.length}):`,
      ...unfollowed.map((s) => `  ${s.file}:${s.line} [${s.resolver ?? "dynamic"}] ${s.unfollowed.join("; ")}`),
    ].join("\n");
    console.info(report);
    expect(unfollowed.length, `more resolver results escape analysis than measured:\n${report}`).toBeLessThanOrEqual(UNFOLLOWED_SITE_CEILING);
  });
});

// ── Canaries: one per shape the follower relies on ──────────────────────────

describe("canaries: an undeclared key hidden in each shape goes red", () => {
  const run = (sources: Record<string, string>) =>
    judge(
      analyse(Object.entries(sources).map(([file, text]) => ({ file, text, sf: parseText(file, text) })), model.accessors),
      model,
    );
  const head = `import { resolveAgentData } from "./services/agentDataResolvers";\n`;

  const SHAPES: Record<string, string> = {
    "direct binding": `${head}async function f() { const d = await resolveAgentData("sentinel_devops"); return d.notAKey; }`,
    "catch + as any": `${head}async function f() { const d = await resolveAgentData("sentinel_devops").catch(() => ({})); return (d as any).notAKey || 0; }`,
    "Promise.all slot": `${head}async function f() { const [a, s] = await Promise.all([resolveAgentData("forge_revenue").catch(() => ({})), resolveAgentData("sentinel_devops").catch(() => ({}))]); return [a.listPriceMrrCents, (s as any).notAKey]; }`,
    "Promise.all slot destructured": `${head}async function f() { const [{ notAKey }] = await Promise.all([resolveAgentData("sentinel_devops")]); return notAKey; }`,
    "alias": `${head}async function f() { const d = await resolveAgentData("sentinel_devops"); const s = d as Record<string, unknown>; return s.notAKey; }`,
    "destructuring": `${head}async function f() { const { jobsFailed, notAKey } = await resolveAgentData("sentinel_devops"); return [jobsFailed, notAKey]; }`,
    "renamed destructuring": `${head}async function f() { const { notAKey: x } = await resolveAgentData("sentinel_devops"); return x; }`,
    "element access": `${head}async function f() { const d = await resolveAgentData("sentinel_devops"); return d["notAKey"]; }`,
    "dynamic import, renamed": `async function f() { const { resolveAgentData: rad } = await import("./agentDataResolvers"); const d = await rad("sentinel_devops"); return d.notAKey; }`,
    "import alias": `import { resolveAgentData as rad } from "./agentDataResolvers";\nasync function f() { const d = await rad("sentinel_devops"); return d.notAKey; }`,
    "dynamic codename": `${head}async function f(c: string) { const d = await resolveAgentData(c); return d.notAKey; }`,
  };

  for (const [shape, src] of Object.entries(SHAPES)) {
    it(`${shape}`, () => {
      const v = run({ "canary.ts": src });
      expect(v.undeclared.join("\n"), `the ${shape} shape hid an undeclared key`).toMatch(/notAKey/);
      expect(v.vacuous).toEqual([]);
    });
  }

  it("a wrapper accessor's callers are followed", () => {
    const v = run({
      "svc.ts": `${head}export class Svc { async getLiveData(codename: string) { return resolveAgentData(codename); } }`,
      "use.ts": `async function g(svc: any) { const d = await svc.getLiveData("sentinel_devops"); return d.notAKey; }`,
    });
    expect(v.undeclared.join("\n")).toMatch(/use\.ts.*notAKey/);
  });

  it("a codename that names no resolver is red", () => {
    const v = run({ "canary.ts": `${head}async function f() { const d = await resolveAgentData("sentinel_dev"); return d.jobsFailed; }` });
    expect(v.unknownResolver.join("\n")).toMatch(/sentinel_dev/);
  });

  it("a declared key, and the same undeclared key in a comment, stay green", () => {
    const v = run({
      "canary.ts": `${head}async function f() {\n  // d.notAKey used to be read here\n  /* (d as any).notAKey */\n  const d = await resolveAgentData("sentinel_devops");\n  return d.jobsFailed;\n}`,
    });
    expect(v).toEqual({ undeclared: [], unknownResolver: [], vacuous: [] });
  });

  it("a resolver result bound and never used is vacuity, not clean", () => {
    const sites = analyse([{ file: "c.ts", text: `${head}async function f() { const d = await resolveAgentData("sentinel_devops"); }`, sf: parseText("c.ts", `${head}async function f() { const d = await resolveAgentData("sentinel_devops"); }`) }], model.accessors);
    expect(sites).toHaveLength(1);
    expect(sites[0].unfollowed.join()).toMatch(/never referenced/);
  });

  it("the resolver derivation rejects a return it cannot declare", () => {
    const sf = parseText("r.ts", `const resolvers: Record<string, any> = {};\nresolvers.a = async () => { const x = { k: 1 }; return x; };\nresolvers.b = async () => ({ ...base, k: 1 });\nexport async function resolveAgentData(c: string) { const r = resolvers[c]; if (!r) return {}; return await r(); }`);
    const m = deriveResolvers(sf);
    expect(m.problems).toEqual([]);
    expect(m.resolvers.get("a")!.problems.join()).toMatch(/other than an object literal/);
    expect(m.resolvers.get("b")!.problems.join()).toMatch(/not statically known/);
  });

  it("the resolver derivation rejects a registry use it does not understand", () => {
    const sf = parseText("r.ts", `const resolvers: Record<string, any> = {};\nresolvers.a = async () => ({ k: 1 });\nObject.assign(resolvers, extra);\nexport async function resolveAgentData(c: string) { const r = resolvers[c]; return r ? await r() : {}; }`);
    expect(deriveResolvers(sf).problems.join()).toMatch(/unrecognised use of the registry/);
  });
});
