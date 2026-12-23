/**
 * Every first-value CTA on Today routes to a REAL flow.
 *
 * A CTA href is a claim about two other files: that the client router
 * registers the path, and — when it carries `?action=new` — that the page
 * actually reads that param and opens its create dialog with it. Neither is
 * visible from the component, so this pins both by PARSING the router and the
 * target page (the TypeScript syntax tree never visits a comment, so a comment
 * naming the param can neither satisfy nor trip it).
 *
 * POPULATION: every exported `{ label, href }` constant of FirstValueCta.tsx,
 * read from the module itself — a sixth CTA added without a real route is the
 * thing that fails. Per-member vacuity: each constant must resolve to a page
 * file, and the parser must find each shape in its canary.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import * as FirstValueCta from "../../client/src/components/today/FirstValueCta";
import { FIRST_LEASE_CTA } from "../../client/src/components/today/FirstValueCta";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const parse = (name: string, src: string) => ts.createSourceFile(name, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

function each(node: ts.Node, fn: (n: ts.Node) => void): void {
  fn(node);
  ts.forEachChild(node, (c) => each(c, fn));
}

/** `<Route path="/x">{() => <ProtectedRoute component={X} />}</Route>` → { "/x": "X" }; a Redirect-only route maps to null. */
function routesOf(src: string): Map<string, string | null> {
  const out = new Map<string, string | null>();
  each(parse("App.tsx", src), (n) => {
    if (!ts.isJsxElement(n) || n.openingElement.tagName.getText() !== "Route") return;
    const pathAttr = n.openingElement.attributes.properties.find(
      (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText() === "path",
    );
    if (!pathAttr?.initializer || !ts.isStringLiteral(pathAttr.initializer)) return;
    let component: string | null = null;
    each(n, (c) => {
      if (component || !ts.isJsxAttribute(c) || c.name.getText() !== "component") return;
      const e = c.initializer && ts.isJsxExpression(c.initializer) ? c.initializer.expression : undefined;
      if (e && ts.isIdentifier(e)) component = e.text;
    });
    if (!out.has(pathAttr.initializer.text)) out.set(pathAttr.initializer.text, component);
  });
  return out;
}

/** `const X = React.lazy(() => import("@/pages/x"))` → { X: "client/src/pages/x" }. */
function lazyPagesOf(src: string): Map<string, string> {
  const out = new Map<string, string>();
  each(parse("App.tsx", src), (n) => {
    if (!ts.isVariableDeclaration(n) || !ts.isIdentifier(n.name) || !n.initializer) return;
    each(n.initializer, (c) => {
      if (ts.isCallExpression(c) && c.expression.kind === ts.SyntaxKind.ImportKeyword && c.arguments[0] && ts.isStringLiteral(c.arguments[0])) {
        const spec = c.arguments[0].text;
        if (spec.startsWith("@/")) out.set((n.name as ts.Identifier).text, `client/src/${spec.slice(2)}`);
      }
    });
  });
  return out;
}

/** Is `e` a `<something>.get("<key>")` call? */
const isParamGet = (e: ts.Expression, key: string): boolean =>
  ts.isCallExpression(e) &&
  ts.isPropertyAccessExpression(e.expression) &&
  e.expression.name.text === "get" &&
  !!e.arguments[0] &&
  ts.isStringLiteral(e.arguments[0]) &&
  e.arguments[0].text === key;

/**
 * Does the page open a dialog from `?<key>=<value>`? The shape every create
 * door in this app uses: `const [open, setOpen] = useState(<get(key)> === "<value>")`
 * — directly, or through a const initialised to `<get(key)>` — and that state
 * then drives a JSX `open={open}`. Returns the state names that do.
 *
 * 2026-12-23: the Deals page opens its dialog through the shared
 * `useCreateDialog()` instead, which reads `?action=new` itself and nothing
 * else. That it does is proved by rendering it (paletteVerbsArrive.test.tsx),
 * so here its first value counts as opened by exactly that param.
 */
function deepLinkDialogsOf(src: string, key: string, value: string): string[] {
  const sf = parse("page.tsx", src);
  const paramConsts = new Set<string>();
  each(sf, (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && isParamGet(n.initializer, key)) paramConsts.add(n.name.text);
  });
  const readsParam = (e: ts.Expression) => isParamGet(e, key) || (ts.isIdentifier(e) && paramConsts.has(e.text));
  const isValue = (e: ts.Expression) => ts.isStringLiteral(e) && e.text === value;
  const states: string[] = [];
  each(sf, (n) => {
    if (!ts.isVariableDeclaration(n) || !ts.isArrayBindingPattern(n.name) || !n.initializer || !ts.isCallExpression(n.initializer)) return;
    const first = n.name.elements[0];
    const state = first && ts.isBindingElement(first) && ts.isIdentifier(first.name) ? first.name.text : null;
    const hook = n.initializer.expression.getText(sf);
    if (hook === "useCreateDialog" && key === "action" && value === "new" && state) states.push(state);
    if (hook !== "useState") return;
    const arg = n.initializer.arguments[0];
    if (!arg || !ts.isBinaryExpression(arg) || arg.operatorToken.kind !== ts.SyntaxKind.EqualsEqualsEqualsToken) return;
    if (!((readsParam(arg.left) && isValue(arg.right)) || (readsParam(arg.right) && isValue(arg.left)))) return;
    if (state) states.push(state);
  });
  const drivesOpen = new Set<string>();
  each(sf, (n) => {
    if (!ts.isJsxAttribute(n) || n.name.getText(sf) !== "open") return;
    const e = n.initializer && ts.isJsxExpression(n.initializer) ? n.initializer.expression : undefined;
    if (e && ts.isIdentifier(e)) drivesOpen.add(e.text);
  });
  return states.filter((s) => drivesOpen.has(s));
}

type Cta = { label: string; href: string };
const isCta = (v: unknown): v is Cta =>
  typeof v === "object" && v !== null && typeof (v as Cta).label === "string" && typeof (v as Cta).href === "string";

const CTAS: Array<[string, Cta]> = [];
for (const [name, value] of Object.entries(FirstValueCta) as Array<[string, unknown]>) {
  if (isCta(value)) CTAS.push([name, value]);
}
const APP = read("client/src/App.tsx");
const ROUTES = routesOf(APP);
const LAZY = lazyPagesOf(APP);

function pageFileFor(routePath: string): string | null {
  const component = ROUTES.get(routePath);
  if (!component) return null;
  const mod = LAZY.get(component);
  if (!mod) return null;
  for (const ext of [".tsx", ".ts"]) if (fs.existsSync(path.join(ROOT, mod + ext))) return mod + ext;
  return null;
}

describe("canaries: the parsers read each shape they rely on", () => {
  it("routesOf reads a protected route and maps a redirect to null", () => {
    const r = routesOf(`const A = () => <Switch>
      <Route path="/x">{() => <ProtectedRoute component={XPage} />}</Route>
      <Route path="/y">{() => <Redirect to="/x" />}</Route>
    </Switch>;`);
    expect(r.get("/x")).toBe("XPage");
    expect(r.has("/y")).toBe(true);
    expect(r.get("/y")).toBeNull();
  });
  it("lazyPagesOf reads React.lazy imports", () => {
    expect(lazyPagesOf(`const XPage = React.lazy(() => import("@/pages/x"));`).get("XPage")).toBe("client/src/pages/x");
  });
  it("deepLinkDialogsOf: direct and through a const both count; a comment, a wrong value, or an unopened state do not", () => {
    const direct = `function P() { const s = useSearch(); const [open, setOpen] = useState(new URLSearchParams(s).get("action") === "new"); return <Dialog open={open} />; }`;
    const viaConst = `function P() { const a = p.get("action"); const [o, setO] = useState(a === "new"); return <M open={o} />; }`;
    const commentOnly = `function P() { // useState(params.get("action") === "new")\n const [o, setO] = useState(false); return <M open={o} />; }`;
    const wrongValue = `function P() { const [o, setO] = useState(p.get("action") === "edit"); return <M open={o} />; }`;
    const neverOpened = `function P() { const [o, setO] = useState(p.get("action") === "new"); return <M />; }`;
    expect(deepLinkDialogsOf(direct, "action", "new")).toEqual(["open"]);
    expect(deepLinkDialogsOf(viaConst, "action", "new")).toEqual(["o"]);
    expect(deepLinkDialogsOf(commentOnly, "action", "new")).toEqual([]);
    expect(deepLinkDialogsOf(wrongValue, "action", "new")).toEqual([]);
    expect(deepLinkDialogsOf(neverOpened, "action", "new")).toEqual([]);
    const shared = `function P() { const [o, setO] = useCreateDialog(); return <M open={o} />; }`;
    expect(deepLinkDialogsOf(shared, "action", "new")).toEqual(["o"]);
    expect(deepLinkDialogsOf(shared, "action", "edit")).toEqual([]);
    expect(deepLinkDialogsOf(shared, "tab", "new")).toEqual([]);
    expect(deepLinkDialogsOf(shared.replace("open={o}", ""), "action", "new")).toEqual([]);
  });
});

describe("every first-value CTA routes to a real flow", () => {
  it("finds the whole population (vacuity)", () => {
    expect(CTAS.map(([name]) => name).sort()).toEqual([
      "FIRST_CERTIFICATE_CTA",
      "FIRST_LEASE_CTA",
      "FIRST_OFFER_CTA",
      "FIRST_TAPE_CTA",
      "FIRST_UNDERWRITTEN_DEAL_CTA",
    ]);
    expect(ROUTES.size, "the router walk found routes").toBeGreaterThan(100);
  });

  for (const [name, cta] of CTAS) {
    it(`${name} (${cta.href}) resolves to a registered page${cta.href.includes("?") ? " that reads its param" : ""}`, () => {
      const url = new URL(cta.href, "https://app.invalid");
      const file = pageFileFor(url.pathname);
      expect(file, `${url.pathname} is not a <Route> rendering a page in client/src/App.tsx`).not.toBeNull();
      for (const [key, value] of url.searchParams) {
        const opened = deepLinkDialogsOf(read(file!), key, value);
        expect(opened, `${file} never opens a dialog from ?${key}=${value}`).not.toEqual([]);
      }
    });
  }

  it("the lease CTA goes where the rent roll's empty state sends a landlord with no lease", () => {
    const sf = parse("rent-roll.tsx", read("client/src/pages/rent-roll.tsx"));
    const targets: string[] = [];
    each(sf, (n) => {
      if (
        ts.isCallExpression(n) &&
        n.expression.getText(sf) === "window.location.assign" &&
        n.arguments[0] &&
        ts.isStringLiteral(n.arguments[0])
      ) {
        targets.push(n.arguments[0].text);
      }
    });
    expect(targets).toContain(FIRST_LEASE_CTA.href);
  });
});
