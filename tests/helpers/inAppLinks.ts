/**
 * In-app links that carry a query parameter, and the pages that read them.
 *
 * PARSED, not scanned: every fact here comes from a TypeScript tree, so a link
 * named in a comment is not a link and a parameter named in a comment is not a
 * reader. Consumed by tests/unit/linkParametersAreRead.test.ts, which says why.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { ROUTE_TREE_FILES } from "./clientRoutes";

export const ROOT = path.resolve(__dirname, "../..");
const CLIENT_SRC = path.join(ROOT, "client/src");

/**
 * A part of a URL only known at run time is one private-use character, so the
 * text stays one character per hole and each hole still names its expression.
 */
const HOLE_START = 0xe000;
const HOLE = String.fromCharCode(HOLE_START);
const HOLES = "[\\uE000-\\uF8FF]";
const EVERY_HOLE = new RegExp(HOLES, "g");
const ANY_HOLE = new RegExp(HOLES);

/** Expressions that stand for this app's own address. */
const OUR_HOST = /APP_URL|appUrl|appOrigin|PUBLIC_BASE_URL|location\.origin|acreos\.(?:io|com|ai|app)/;
const MAX_VARIANTS = 32;

export function parse(file: string, source: string): ts.SourceFile {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

export function sourceFiles(dirs: string[]): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (!["node_modules", "dist", "__tests__"].includes(e.name)) walk(p);
      } else if (/\.tsx?$/.test(e.name) && !/\.d\.ts$|\.(test|spec)\.tsx?$/.test(e.name)) out.push(p);
    }
  };
  for (const d of dirs) walk(path.join(ROOT, d));
  return out;
}

function unwrap(e: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
  return e;
}

/** `name` → every initializer a variable of that name has in the file. */
function initializers(sf: ts.SourceFile): Map<string, ts.Expression[]> {
  const out = new Map<string, ts.Expression[]>();
  const visit = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
      out.set(n.name.text, [...(out.get(n.name.text) ?? []), n.initializer]);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const isNewSearchParams = (e: ts.Expression): e is ts.NewExpression =>
  ts.isNewExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === "URLSearchParams";

// ── Links ────────────────────────────────────────────────────────────────────

export interface LinkParam {
  /** `null` when the value is only known at run time. */
  value: string | null;
  name: string;
}
export interface InAppLink {
  file: string;
  line: number;
  /** The path with every run-time segment written `:x`. */
  path: string;
  params: LinkParam[];
  /** The query itself is built elsewhere and its names could not be read. */
  opaque: boolean;
  /**
   * The expression before the path (`${appUrl}/…`), or null when the path stands
   * alone. `host` says whose address that is, as far as the file can show.
   */
  base: string | null;
  host: "ours" | "unknown";
}

/**
 * A path followed by `?`, at the start of the text or after something that ends
 * a host or opens an attribute (`${appUrl}/x?…`, `href="/x?…`). An address on
 * somebody else's host has letters before the path and never matches; our own
 * hosts are named.
 */
const LINK = new RegExp(
  `(?:^|["'(\\s]|${HOLES}|https?://(?:[a-z-]+\\.)?acreos\\.(?:io|com|ai|app))(/(?!/)[A-Za-z][^?#\\s"'<>]*)\\?([^#\\s"'<>]*)`,
  "g",
);

export function linksInSource(file: string, source: string): InAppLink[] {
  if (!source.includes("?")) return [];
  const sf = parse(file, source);
  const inits = initializers(sf);
  const out: InAppLink[] = [];
  const holes: string[] = [""];
  const holeFor = (e: ts.Expression): string => {
    const text = e.getText(sf);
    let i = holes.indexOf(text);
    if (i < 0) { i = holes.length; holes.push(text); }
    return String.fromCharCode(HOLE_START + i);
  };
  const isOurs = (base: string, depth = 0): boolean =>
    OUR_HOST.test(base) || (depth < 3 && (inits.get(base) ?? []).some((i) => isOurs(i.getText(sf), depth + 1)));

  /** The names a URLSearchParams called `id` is given in this file, as query text. */
  const queryOf = (id: string): string | null => {
    const names = new Set<string>();
    let found = false;
    let copiesAddress = false;
    for (const init of inits.get(id) ?? []) {
      const visit = (n: ts.Node) => {
        if (ts.isExpression(n) && isNewSearchParams(n)) {
          found = true;
          const arg = n.arguments?.[0];
          if (arg && ts.isObjectLiteralExpression(arg)) {
            for (const p of arg.properties) if (p.name) names.add(p.name.getText(sf).replace(/["']/g, ""));
          } else if (arg) copiesAddress = true;
        }
        ts.forEachChild(n, visit);
      };
      visit(init);
    }
    if (!found) return null;
    const visit = (n: ts.Node) => {
      if (
        ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) &&
        ["set", "append"].includes(n.expression.name.text) &&
        n.expression.expression.getText(sf) === id && n.arguments[0] && ts.isStringLiteral(n.arguments[0])
      ) names.add(n.arguments[0].text);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    // A copy of the current address with names only taken away adds none.
    if (!names.size) return copiesAddress ? "" : null;
    return [...names].map((k) => `${k}=${HOLE}`).join("&");
  };

  /** Every text this expression can be, with run-time parts as HOLE. */
  const texts = (raw: ts.Expression, depth = 0): string[] => {
    const e = unwrap(raw);
    if (depth > 6) return [holeFor(e)];
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return [e.text];
    if (ts.isConditionalExpression(e)) return [...texts(e.whenTrue, depth + 1), ...texts(e.whenFalse, depth + 1)];
    if (ts.isTemplateExpression(e)) {
      let acc = [e.head.text];
      for (const span of e.templateSpans) {
        const built = acc.every((t) => t.endsWith("?")) ? queryBuiltBy(span.expression) : null;
        acc = join(join(acc, built === null ? texts(span.expression, depth + 1) : [built]), [span.literal.text]);
      }
      return acc;
    }
    if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return join(texts(e.left, depth + 1), texts(e.right, depth + 1));
    }
    if (ts.isIdentifier(e)) {
      const own = inits.get(e.text);
      if (own?.length === 1) {
        const init = unwrap(own[0]);
        if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init) || ts.isTemplateExpression(init) || ts.isConditionalExpression(init)) {
          return texts(init, depth + 1);
        }
      }
      const from = own?.length === 1 ? unwrap(own[0]) : null;
      if (from && ts.isCallExpression(from) && ts.isPropertyAccessExpression(from.expression) && from.expression.name.text === "toString") {
        return texts(from, depth + 1);
      }
      const q = queryOf(e.text);
      if (q !== null) return [q];
    }
    if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "toString") {
      const on = unwrap(e.expression.expression);
      if (ts.isIdentifier(on)) return [queryOf(on.text) ?? holeFor(e)];
      if (isNewSearchParams(on)) {
        const arg = on.arguments?.[0];
        if (arg && ts.isObjectLiteralExpression(arg)) {
          return [arg.properties.filter((p) => p.name).map((p) => `${p.name!.getText(sf).replace(/["']/g, "")}=${HOLE}`).join("&")];
        }
      }
    }
    return [holeFor(e)];
  };
  /** `/x?${buildQuery(…)}`: the names an imported builder sets. */
  const queryBuiltBy = (raw: ts.Expression): string | null => {
    const e = unwrap(raw);
    if (!ts.isCallExpression(e) || !ts.isIdentifier(e.expression)) return null;
    const fn = e.expression.text;
    const from = [...importsOf(sf, file)].find(([, names]) => names.includes(fn))?.[0];
    if (!from) return null;
    const names = new Set<string>();
    const lib = parse(from, fs.readFileSync(from, "utf8"));
    const visit = (n: ts.Node, inside: boolean) => {
      const here = inside || (ts.isFunctionDeclaration(n) && n.name?.text === fn);
      if (here && ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && ["set", "append"].includes(n.expression.name.text) && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) names.add(n.arguments[0].text);
      ts.forEachChild(n, (c) => visit(c, here));
    };
    visit(lib, false);
    return names.size ? [...names].map((k) => `${k}=${HOLE}`).join("&") : null;
  };
  const join = (a: string[], b: string[]): string[] => {
    const all = a.flatMap((x) => b.map((y) => x + y));
    return all.length > MAX_VARIANTS ? all.slice(0, MAX_VARIANTS) : all;
  };

  const isText = (n: ts.Node): n is ts.Expression =>
    ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n) ||
    (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.PlusToken);

  const visit = (n: ts.Node) => {
    if (isText(n)) {
      const seen = new Set<string>();
      for (const t of texts(n)) {
        for (const m of t.matchAll(LINK)) {
          const p = m[1].replace(EVERY_HOLE, ":x").replace(/&amp;$/, "");
          if (/^\/(?:api|webhooks?|assets|static|uploads)\//.test(p)) continue;
          const base = ANY_HOLE.test(m[0][0]) ? holes[m[0].charCodeAt(0) - HOLE_START] : null;
          const query = m[2].replace(/&amp;/g, "&");
          const key = `${base ?? ""}${p}?${query}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const params: LinkParam[] = [];
          let opaque = false;
          for (const part of query.split("&").filter(Boolean)) {
            const [name, ...rest] = part.split("=");
            if (!/^[A-Za-z_][\w-]*$/.test(name)) { opaque = true; continue; }
            const v = rest.join("=");
            params.push({ name, value: ANY_HOLE.test(v) ? null : v });
          }
          if (params.length || opaque) {
            out.push({ file: path.isAbsolute(file) ? path.relative(ROOT, file) : file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, path: p, params, opaque, base, host: base === null || isOurs(base) ? "ours" : "unknown" });
          }
        }
      }
      // A template or a sum has been read whole; its holes can still hold links
      // of their own only inside a call, and those are visited below.
      const inner = (c: ts.Node) => { if (isText(c)) ts.forEachChild(c, inner); else if (!ts.isTemplateSpan(c)) visit(c); else ts.forEachChild(c, inner); };
      ts.forEachChild(n, inner);
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

// ── Routes ───────────────────────────────────────────────────────────────────

export interface PageRoute {
  path: string;
  /** Files whose component the route renders; empty for a redirect. */
  pages: string[];
  /** Where the route sends the visitor, when it is only a redirect. */
  redirectTo: string | null;
}

export function resolveModule(from: string, spec: string): string | null {
  const base = spec.startsWith("@/") ? path.join(CLIENT_SRC, spec.slice(2)) : spec.startsWith("@shared/") ? path.join(ROOT, "shared", spec.slice(8)) : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : null;
  if (!base) return null;
  for (const c of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) {
    if (fs.existsSync(c) && fs.statSync(c).isFile()) return c;
  }
  return null;
}

/** Every module a file imports, lazily or not: `import … from`, `export … from`, `import("…")`. */
function importsOf(sf: ts.SourceFile, file: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const visit = (n: ts.Node, owner: string | null) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      if (n.importClause?.isTypeOnly) return;
      const to = resolveModule(file, n.moduleSpecifier.text);
      if (to) {
        const names: string[] = [];
        if (n.importClause?.name) names.push(n.importClause.name.text);
        const b = n.importClause?.namedBindings;
        if (b && ts.isNamedImports(b)) names.push(...b.elements.map((x) => x.name.text));
        out.set(to, [...(out.get(to) ?? []), ...names]);
      }
      return;
    }
    if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) {
      const to = resolveModule(file, n.moduleSpecifier.text);
      if (to) out.set(to, out.get(to) ?? []);
      return;
    }
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) {
      const to = resolveModule(file, n.arguments[0].text);
      if (to) out.set(to, [...(out.get(to) ?? []), ...(owner ? [owner] : [])]);
    }
    const next = ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) ? n.name.text : owner;
    ts.forEachChild(n, (c) => visit(c, next));
  };
  visit(sf, null);
  return out;
}

export function pageRoutes(files: readonly string[] = ROUTE_TREE_FILES, read = (f: string) => fs.readFileSync(f, "utf8")): PageRoute[] {
  const out: PageRoute[] = [];
  for (const file of files) {
    const sf = parse(file, read(file));
    const fileOf = new Map<string, string>();
    for (const [to, names] of importsOf(sf, file)) for (const n of names) fileOf.set(n, to);
    const functions = new Map<string, ts.FunctionDeclaration>();
    for (const s of sf.statements) if (ts.isFunctionDeclaration(s) && s.name) functions.set(s.name.text, s);
    const visit = (n: ts.Node) => {
      if ((ts.isJsxElement(n) || ts.isJsxSelfClosingElement(n))) {
        const open = ts.isJsxElement(n) ? n.openingElement : n;
        if (open.tagName.getText(sf) === "Route") {
          let p: string | null = null;
          for (const a of open.attributes.properties) {
            if (ts.isJsxAttribute(a) && a.name.getText(sf) === "path" && a.initializer && ts.isStringLiteral(a.initializer)) p = a.initializer.text;
          }
          if (p) {
            const pages = new Set<string>();
            let redirectTo: string | null = null;
            const inside = (c: ts.Node) => {
              if (ts.isIdentifier(c)) {
                const f = fileOf.get(c.text);
                if (f && f.startsWith(path.join(CLIENT_SRC, "pages"))) pages.add(f);
              }
              // `component={TodayRoute}`: a function of this file that renders the page.
              if (ts.isJsxAttribute(c) && c.name.getText(sf) === "component" && c.initializer && ts.isJsxExpression(c.initializer) && c.initializer.expression) {
                const local = functions.get(c.initializer.expression.getText(sf));
                if (local?.body) ts.forEachChild(local.body, inside);
              }
              if (ts.isJsxSelfClosingElement(c) && c.tagName.getText(sf) === "Redirect") {
                const to = c.attributes.properties.find((a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText(sf) === "to");
                redirectTo = to?.initializer ? (ts.isStringLiteral(to.initializer) ? to.initializer.text : to.initializer.getText(sf)) : "?";
              }
              ts.forEachChild(c, inside);
            };
            ts.forEachChild(n, inside);
            out.push({ path: p, pages: [...pages], redirectTo: pages.size ? null : redirectTo });
          }
          return;
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

/** The first declared route a path lands on, as wouter's Switch picks it. */
export function routeFor(target: string, routes: PageRoute[]): PageRoute | null {
  const want = target.split("/").filter(Boolean);
  return routes.find((r) => {
    const parts = r.path.split("/").filter(Boolean);
    return parts.length === want.length && parts.every((p, i) => p.startsWith(":") || p === want[i] || (want[i].startsWith(":") && p.startsWith(":")));
  }) ?? null;
}

// ── Readers ──────────────────────────────────────────────────────────────────

export interface ParamRead {
  name: string;
  file: string;
  line: number;
  /**
   * The only values the page acts on, when every use is a comparison with one
   * (`.get("x") === "1"`, or a const that is only ever compared); else null.
   */
  equals: string[] | null;
}

/** The query parameters a file reads out of the address. */
export function readsInSource(file: string, source: string): ParamRead[] {
  if (!/URLSearchParams|searchParams|useUrlState/.test(source)) return [];
  const sf = parse(file, source);
  const inits = initializers(sf);
  const typed = new Set<string>();
  const visitTypes = (n: ts.Node) => {
    if (ts.isParameter(n) && ts.isIdentifier(n.name) && n.type?.getText(sf) === "URLSearchParams") typed.add(n.name.text);
    ts.forEachChild(n, visitTypes);
  };
  visitTypes(sf);
  // `const [location] = useLocation()` is the path alone: a query looked for in
  // it is never there, so that is not a reader however it is parsed.
  const pathOnly = new Set<string>();
  const loops = new Map<string, ts.Expression>();
  const visitNames = (n: ts.Node) => {
    if (ts.isVariableDeclaration(n) && ts.isArrayBindingPattern(n.name) && n.initializer?.getText(sf) === "useLocation()") {
      const first = n.name.elements[0];
      if (first && ts.isBindingElement(first)) pathOnly.add(first.name.getText(sf));
    }
    if (ts.isForOfStatement(n) && ts.isVariableDeclarationList(n.initializer)) loops.set(n.initializer.declarations[0].name.getText(sf), n.expression);
    ts.forEachChild(n, visitNames);
  };
  visitNames(sf);
  const mentionsPathOnly = (e: ts.Node): boolean =>
    (ts.isIdentifier(e) && pathOnly.has(e.text) && !(ts.isPropertyAccessExpression(e.parent) && e.parent.name === e)) ||
    !!ts.forEachChild(e, (c) => mentionsPathOnly(c) || undefined);

  /** `new URLSearchParams(search)`: reading an address, not building one. */
  const readsAddress = (raw: ts.Expression): boolean => {
    const e = unwrap(raw);
    if (isNewSearchParams(e)) {
      const arg = e.arguments?.[0];
      return !!arg && !ts.isObjectLiteralExpression(arg) && !mentionsPathOnly(arg);
    }
    if (ts.isPropertyAccessExpression(e)) return e.name.text === "searchParams";
    if (ts.isIdentifier(e)) return typed.has(e.text) || (inits.get(e.text) ?? []).some((i) => i !== raw && readsAddressInit(i));
    return false;
  };
  const readsAddressInit = (i: ts.Expression): boolean => {
    const e = unwrap(i);
    return (isNewSearchParams(e) || ts.isPropertyAccessExpression(e)) && readsAddress(e);
  };
  const keyTexts = (e: ts.Expression | undefined): string[] => {
    if (!e) return [];
    if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return [e.text];
    if (ts.isIdentifier(e)) {
      const over = loops.get(e.text);
      const own = over ? [over] : inits.get(e.text);
      if (own?.length !== 1) return [];
      const i = unwrap(own[0]);
      if (ts.isStringLiteral(i)) return [i.text];
      const list = ts.isIdentifier(i) && over ? (inits.get(i.text) ?? []).map(unwrap)[0] : i;
      if (over && list && ts.isArrayLiteralExpression(list)) return list.elements.filter(ts.isStringLiteral).map((s) => s.text);
    }
    return [];
  };
  const comparedWith = (n: ts.Node): string | null => {
    const up = n.parent;
    return ts.isBinaryExpression(up) && up.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken && up.left === n && ts.isStringLiteral(up.right) ? up.right.text : null;
  };
  const valuesActedOn = (n: ts.CallExpression): string[] | null => {
    const spot = comparedWith(n);
    if (spot !== null) return [spot];
    const decl = n.parent;
    if (!ts.isVariableDeclaration(decl) || !ts.isIdentifier(decl.name)) return null;
    const name = decl.name.text;
    const values: string[] = [];
    let only = true;
    const uses = (c: ts.Node) => {
      // A dependency array names the value without acting on it.
      if (ts.isIdentifier(c) && c.text === name && c !== decl.name && !ts.isArrayLiteralExpression(c.parent)) {
        const v = comparedWith(c);
        if (v === null) only = false; else values.push(v);
      }
      ts.forEachChild(c, uses);
    };
    uses(sf);
    return only && values.length ? values : null;
  };

  const out: ParamRead[] = [];
  const add = (name: string, n: ts.Node, equals: string[] | null) =>
    out.push({ name, file: path.isAbsolute(file) ? path.relative(ROOT, file) : file, line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, equals });
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      if (ts.isPropertyAccessExpression(n.expression) && ["get", "getAll", "has"].includes(n.expression.name.text) && readsAddress(n.expression.expression)) {
        for (const k of keyTexts(n.arguments[0])) add(k, n, n.expression.name.text === "get" ? valuesActedOn(n) : null);
      }
      if (ts.isIdentifier(n.expression) && n.expression.text === "useUrlState") {
        for (const k of keyTexts(n.arguments[0])) add(k, n, null);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** A page and everything in the client it imports, stopping at other routed pages. */
export function closureOf(page: string, routed: ReadonlySet<string>, cache: Map<string, string[]>): string[] {
  const seen = new Set<string>([page]);
  const queue = [page];
  while (queue.length) {
    const f = queue.pop()!;
    let next = cache.get(f);
    if (!next) {
      next = [...importsOf(parse(f, fs.readFileSync(f, "utf8")), f).keys()];
      cache.set(f, next);
    }
    for (const g of next) if (!seen.has(g) && !routed.has(g)) { seen.add(g); queue.push(g); }
  }
  return [...seen];
}
