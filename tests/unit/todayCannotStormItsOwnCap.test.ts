/**
 * Today cannot storm its own rate limit.
 *
 * ── THE DEFECT (staging walk, 2026-12-05, build 5317b6f0) ───────────────────
 * Opening Today three times inside a minute left the app on its loading
 * splash under a "Slow down — you're moving too fast" toast, and it stayed
 * there: 204 requests to /api/today in 30 seconds, 191 of them refused. Three
 * separate faults stacked:
 *
 *   1. THE REMOUNT. The /today route passed an inline arrow function as the
 *      guard's `component`. A function written inline is a new component type
 *      on every render, so every re-render of the route unmounted the whole
 *      Today page and mounted a fresh one. A fresh page stamps a new
 *      last-visit time, which is part of its request key — so every
 *      re-render was a new request. Once the cap tripped, the refusal's toast
 *      re-rendered the route, which remounted the page, which asked again.
 *
 *   2. THE SECOND READ. The cash strip ran its own query on the bare
 *      ["/api/today"] key, believing it shared the page's cache. The page's
 *      key carries a second element, so it was a second full request.
 *
 *   3. THE CAP'S POPULATION. The 10-a-minute Today cap was mounted on the
 *      whole /api/today prefix, so it was also spent by the first-deal and
 *      first-offer reads and by every queue resolve. One visit cost three of
 *      the ten; clearing a ten-item queue was refused half-way.
 *
 * ── WHAT THIS PINS ──────────────────────────────────────────────────────────
 * Each fault as a rule over its whole population, read from the syntax tree
 * (a comment describing the old shape can never satisfy or trip it), with a
 * canary per shape so a parser that stops matching reads as red, not clean.
 */

import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const CLIENT = path.join(ROOT, "client/src");
const SERVER = path.join(ROOT, "server");

function walk(dir: string, exts: RegExp): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (e.isDirectory()) return e.name === "node_modules" ? [] : walk(path.join(dir, e.name), exts);
    return exts.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [path.join(dir, e.name)] : [];
  });
}
const parse = (file: string, src: string) =>
  ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, /\.tsx$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
const rel = (f: string) => path.relative(ROOT, f);

// ─────────────────────────────────────────────────────────────────────
// 1. No route hands a guard an inline component.
// ─────────────────────────────────────────────────────────────────────

/**
 * Every `component={…}` JSX attribute in a source text: does its value have a
 * stable identity across renders?
 *
 * Stable means a plain name (or `Namespace.Name`) that is NOT declared inside
 * a function that encloses the JSX. Everything else is a new component type
 * per render, however it is spelled: an inline arrow or function expression,
 * a wrapper CALLED in render (`component={withGate(Page)}`), a conditional, or
 * a name bound to any of those a few lines up inside the same component.
 */
function componentAttributes(file: string, src: string): Array<{ line: number; inline: boolean; text: string }> {
  const sf = parse(file, src);
  const out: Array<{ line: number; inline: boolean; text: string }> = [];
  /** Is `name` declared (const/let/var/function) inside a function that encloses `from`? Parameters are a pass-through and do not count. */
  const declaredInEnclosingFunction = (name: string, from: ts.Node): boolean => {
    for (let p: ts.Node | undefined = from.parent; p; p = p.parent) {
      if (!ts.isFunctionLike(p) || !("body" in p) || !p.body) continue;
      let found = false;
      const scan = (n: ts.Node) => {
        if (found) return;
        if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name) found = true;
        else if (ts.isFunctionDeclaration(n) && n.name?.text === name) found = true;
        else ts.forEachChild(n, scan);
      };
      scan(p.body);
      if (found) return true;
    }
    return false;
  };
  const visit = (n: ts.Node) => {
    if (ts.isJsxAttribute(n) && n.name.getText(sf) === "component" && n.initializer && ts.isJsxExpression(n.initializer) && n.initializer.expression) {
      let e: ts.Expression = n.initializer.expression;
      while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e)) e = e.expression;
      const plainName = ts.isIdentifier(e) || (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression));
      const rootName = ts.isIdentifier(e) ? e.text : ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.expression) ? e.expression.text : "";
      out.push({
        line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
        inline: !plainName || declaredInEnclosingFunction(rootName, n),
        text: e.getText(sf).slice(0, 60),
      });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

describe("no route hands its guard a component written inline", () => {
  it("the detector flags every inline shape, and passes a named component (canaries)", () => {
    const flagged = (jsx: string) => componentAttributes("x.tsx", `const a = ${jsx};`).filter((c) => c.inline).length;
    expect(flagged(`<ProtectedRoute component={() => <Page />} />`)).toBe(1);
    expect(flagged(`<ProtectedRoute component={(() => (<Gate><Page /></Gate>))} />`)).toBe(1);
    expect(flagged(`<ProtectedRoute component={function () { return <Page />; }} />`)).toBe(1);
    expect(flagged(`<Route path="/x" component={(props) => <Page {...props} />} />`)).toBe(1);
    // The same defect through an equivalent representation: a wrapper called
    // in render, a conditional, and a local name bound to an inline function.
    expect(flagged(`<ProtectedRoute component={withGate(Page)} />`)).toBe(1);
    expect(flagged(`<ProtectedRoute component={flag ? A : B} />`)).toBe(1);
    const local = `function Routes() { const Gated = () => <Gate><Page /></Gate>; return <ProtectedRoute component={Gated} />; }`;
    expect(componentAttributes("x.tsx", local).filter((c) => c.inline)).toHaveLength(1);
    // Stable: a module-level name, a namespaced name, and a prop passed straight through.
    expect(flagged(`<ProtectedRoute component={Page} />`)).toBe(0);
    expect(flagged(`<ProtectedRoute component={Pages.Today} />`)).toBe(0);
    const passThrough = `function Guard({ component: Component }: P) { return <Inner component={Component} />; }`;
    expect(componentAttributes("x.tsx", passThrough).filter((c) => c.inline)).toHaveLength(0);
    // A comment that describes the forbidden shape is not the shape.
    expect(flagged(`/* component={() => <Page />} */ <ProtectedRoute component={Page} />`)).toBe(0);
  });

  it("holds across every client file, and the population is really read", () => {
    const files = walk(CLIENT, /\.tsx$/);
    expect(files.length, "the client file walk has gone vacuous").toBeGreaterThan(300);
    const offenders: string[] = [];
    let seen = 0;
    const perFile = new Map<string, number>();
    for (const f of files) {
      const attrs = componentAttributes(f, fs.readFileSync(f, "utf8"));
      if (attrs.length) perFile.set(rel(f), attrs.length);
      seen += attrs.length;
      for (const a of attrs) if (a.inline) offenders.push(`${rel(f)}:${a.line}  component={${a.text}…}`);
    }
    // Vacuity: the router file alone declares hundreds of guarded routes.
    expect(perFile.get("client/src/App.tsx") ?? 0, "App.tsx route guards were not read").toBeGreaterThan(100);
    expect(seen).toBeGreaterThan(100);
    expect(
      offenders,
      "a route passes `component` something other than a module-level name (an inline function, a wrapper called in " +
        "render, a conditional, or a local bound to one). That is a new component type on every render, so React " +
        "unmounts and remounts the whole page each time the route re-renders. Declare the wrapper once at module level.",
    ).toEqual([]);
  });

  it("the Today route uses one module-level component", () => {
    const file = path.join(CLIENT, "App.tsx");
    const sf = parse(file, fs.readFileSync(file, "utf8"));
    const topLevel = sf.statements.some((s) => ts.isFunctionDeclaration(s) && s.name?.text === "TodayRoute");
    expect(topLevel, "TodayRoute must be declared at module level, not inside another component").toBe(true);
    const uses = componentAttributes(file, fs.readFileSync(file, "utf8")).filter((c) => c.text === "TodayRoute");
    expect(uses.length).toBe(1);
  });
});

// ─────────────────────────────────────────────────────────────────────
// 2. One Today read per visit: nothing queries the bare key.
// ─────────────────────────────────────────────────────────────────────

/** `useQuery({ queryKey: ["/api/today"] … })` calls whose key is exactly the one-element bare key. */
function bareTodayQueries(file: string, src: string): number[] {
  const sf = parse(file, src);
  const lines: number[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && /^use(Suspense)?Quer(y|ies)$/.test(n.expression.getText(sf).replace(/<.*$/, ""))) {
      // Only the query's OWN key: a direct property of its options object. A
      // nested call inside the options (the page's placeholderData looks up
      // cached entries by prefix) is not a query on that key.
      const opts = n.arguments[0];
      if (opts && ts.isObjectLiteralExpression(opts)) {
        for (const m of opts.properties) {
          if (ts.isPropertyAssignment(m) && m.name.getText(sf) === "queryKey" && ts.isArrayLiteralExpression(m.initializer)) {
            const els = m.initializer.elements;
            if (els.length === 1 && ts.isStringLiteralLike(els[0]) && els[0].text === "/api/today") {
              lines.push(sf.getLineAndCharacterOfPosition(m.getStart(sf)).line + 1);
            }
          }
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return lines;
}

describe("a visit to Today reads /api/today once", () => {
  it("the detector sees the bare key in a query and ignores invalidation (canaries)", () => {
    expect(bareTodayQueries("x.tsx", `const q = useQuery({ queryKey: ["/api/today"], enabled: true });`)).toHaveLength(1);
    expect(bareTodayQueries("x.tsx", `const q = useQuery<T>({ queryKey: ["/api/today"] });`)).toHaveLength(1);
    expect(bareTodayQueries("x.tsx", `const q = useQuery({ queryKey: ["/api/today", params] });`)).toHaveLength(0);
    expect(bareTodayQueries("x.tsx", `queryClient.invalidateQueries({ queryKey: ["/api/today"] });`)).toHaveLength(0);
    expect(bareTodayQueries("x.tsx", `// useQuery({ queryKey: ["/api/today"] })\nconst a = 1;`)).toHaveLength(0);
    expect(
      bareTodayQueries("x.tsx", `const q = useQuery({ queryKey: k, placeholderData: () => qc.getQueryCache().findAll({ queryKey: ["/api/today"] }) });`),
    ).toHaveLength(0);
  });

  it("no client file queries the bare key — the page's keyed read is the only one", () => {
    const files = walk(CLIENT, /\.tsx?$/);
    const offenders = files.flatMap((f) => bareTodayQueries(f, fs.readFileSync(f, "utf8")).map((l) => `${rel(f)}:${l}`));
    expect(
      offenders,
      'a component runs its own query on ["/api/today"]. The page reads ["/api/today", "?since=…&tz=…"] — a different ' +
        "cache entry — so this is a second full Today request per visit. Take the data as props from the page's read.",
    ).toEqual([]);
    // Vacuity: the page's own keyed read exists and is found by the same walk.
    const today = fs.readFileSync(path.join(CLIENT, "pages/today.tsx"), "utf8");
    expect(today).toContain('return ["/api/today", `?since=${since}&tz=${tz}`] as const;');
  });

  it("the cash strip draws its sparklines from what the page hands it", () => {
    const file = path.join(CLIENT, "components/today/CashStrip.tsx");
    const sf = parse(file, fs.readFileSync(file, "utf8"));
    let queries = 0;
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && /^use\w*Quer/.test(n.expression.getText(sf))) queries += 1;
      ts.forEachChild(n, visit);
    };
    visit(sf);
    expect(queries, "CashStrip must not fetch — it is fed by the page").toBe(0);
    // …and the page actually feeds it.
    const page = path.join(CLIENT, "pages/today.tsx");
    const psf = parse(page, fs.readFileSync(page, "utf8"));
    let passesHistory = false;
    const v2 = (n: ts.Node) => {
      if ((ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) && n.tagName.getText(psf) === "CashStrip") {
        passesHistory ||= n.attributes.properties.some((a) => ts.isJsxAttribute(a) && a.name.getText(psf) === "history");
      }
      ts.forEachChild(n, v2);
    };
    v2(psf);
    expect(passesHistory, "today.tsx must pass `history` to CashStrip or the sparklines go blank").toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────────────
// 3. The Today cap is spent only by the read it was sized for.
// ─────────────────────────────────────────────────────────────────────

interface Registration { file: string; line: number; method: string; path: string; guarded: boolean }

/** Every `app.<verb>|use("/api/today…")` and, inside routes-today.ts, every `router.<verb>(…)`. */
function todayRegistrations(): Registration[] {
  const out: Registration[] = [];
  for (const f of walk(SERVER, /\.ts$/)) {
    const src = fs.readFileSync(f, "utf8");
    if (!src.includes("/api/today") && path.basename(f) !== "routes-today.ts") continue;
    const sf = parse(f, src);
    const isTodayRouter = path.basename(f) === "routes-today.ts";
    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
        const obj = n.expression.expression.getText(sf);
        const method = n.expression.name.text;
        const first = n.arguments[0];
        if (/^(get|post|put|patch|delete|use|all)$/.test(method) && first && ts.isStringLiteralLike(first)) {
          const viaApp = obj === "app" && first.text.startsWith("/api/today");
          const viaRouter = isTodayRouter && obj === "router";
          if (viaApp || viaRouter) {
            out.push({
              file: rel(f),
              line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
              method,
              path: viaRouter ? `/api/today${first.text === "/" ? "" : first.text}` : first.text,
              guarded: n.arguments.some((a) => ts.isIdentifier(a) && a.text === "todayGuard"),
            });
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

describe("the Today burst cap meters the consolidated read and nothing else", () => {
  const regs = todayRegistrations();

  it("finds the whole population under /api/today", () => {
    const seen = regs.map((r) => `${r.method} ${r.path}`).sort();
    // Vacuity, per member: every route a Today visit or a queue tap reaches.
    for (const must of [
      "get /api/today",
      "patch /api/today/queue/:id",
      "post /api/today/queue/clear",
      "get /api/today/first-deal",
      "get /api/today/first-offer",
      "get /api/today/first-value",
      "use /api/today",
      "use /api/today/briefs",
    ]) {
      expect(seen, `${must} was not found — the walk no longer reads it`).toContain(must);
    }
  });

  it("exactly one registration carries the cap: GET /api/today", () => {
    const guarded = regs.filter((r) => r.guarded).map((r) => `${r.method} ${r.path}`);
    expect(
      guarded,
      "todayGuard is on something other than the consolidated read. On a prefix mount it also meters the first-deal " +
        "and first-offer reads and every queue resolve, so one visit spends several of the ten a minute.",
    ).toEqual(["get /api/today"]);
  });

  it("the guard is still a real import in the router that uses it", () => {
    const src = fs.readFileSync(path.join(SERVER, "routes-today.ts"), "utf8");
    const sf = parse("routes-today.ts", src);
    const imported = sf.statements.some(
      (s) => ts.isImportDeclaration(s) && /expensiveEndpointGuard/.test(s.moduleSpecifier.getText(sf)) && /\btodayGuard\b/.test(s.getText(sf)),
    );
    expect(imported).toBe(true);
  });
});
