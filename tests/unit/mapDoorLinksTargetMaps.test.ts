/**
 * The Map door lives at /maps. /map is not a door.
 *
 * The door is NAMED Map, so /map is the URL people guess and the URL a builder
 * writes. It was a 404. It now redirects (App.tsx + route-redirects.ts), but a
 * redirect is a fallback for bookmarks, not a link target: wouter's <Redirect>
 * drops the query string, so `/map?parcel=…` would arrive at /maps bare.
 *
 * PARSE, NOT SCAN. Every client source is parsed with the TypeScript compiler
 * and only real link targets are read:
 *   · JSX attributes `href` / `to` (string literal, `{"…"}` or a template);
 *   · first argument of navigation calls (`setLocation`, `navigate`, `push`,
 *     `replace`, `window.location.assign/replace`);
 *   · assignments to `….href` / `location.pathname`;
 *   · object properties named `href` / `to` / `path` in nav registries.
 * The parser never visits a comment, so the record explaining why /map was
 * retired cannot trip this gate, and a comment cannot hide a live link.
 *
 * POPULATION — every .ts/.tsx under client/src except the two route trees
 * and the redirect register, whose job is to name the legacy path. Two floors:
 * files read, and link targets extracted per shape (a shape that extracts
 * zero means the extractor stopped matching it, not that the code is clean).
 *
 * MUTATION PROBES (each went RED):
 *   · <Link href="/map"> added to a real page → "no in-app link targets /map";
 *   · setLocation(`/map?parcel=${id}`) → same;
 *   · { href: "/map" } in nav-items.ts → same;
 *   · deleting the <Route path="/map"> redirect in App.tsx → "App.tsx
 *     redirects /map to /maps".
 * CANARIES below hide /map in each extraction shape and assert it is found,
 * and hide it in a comment and assert it is NOT.
 *
 * idempotent: true — pure source reads.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { ROUTE_REDIRECTS } from "../../client/src/lib/route-redirects";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const EXEMPT = new Set([
  "client/src/App.tsx",
  "client/src/founder-routes.tsx",
  "client/src/lib/route-redirects.ts",
]);

type Shape = "jsx-attr" | "nav-call" | "href-assign" | "nav-prop";
interface Target { shape: Shape; value: string; line: number }

const NAV_CALLS = new Set(["setLocation", "navigate", "push", "replace", "assign", "setLoc", "go"]);
const NAV_PROPS = new Set(["href", "to", "path"]);
const NAV_ATTRS = new Set(["href", "to"]);

/** The static leading text of an expression, or null if it has none. */
function leadingText(e: ts.Expression | undefined): string | null {
  if (!e) return null;
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text;
  if (ts.isTemplateExpression(e)) return e.head.text;
  if (ts.isParenthesizedExpression(e)) return leadingText(e.expression);
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.PlusToken) return leadingText(e.left);
  if (ts.isConditionalExpression(e)) {
    // Both branches are link targets; report whichever names a path.
    return leadingText(e.whenTrue) ?? leadingText(e.whenFalse);
  }
  return null;
}

function conditionalBranches(e: ts.Expression | undefined): ts.Expression[] {
  if (e && ts.isConditionalExpression(e)) return [...conditionalBranches(e.whenTrue), ...conditionalBranches(e.whenFalse)];
  if (e && ts.isParenthesizedExpression(e)) return conditionalBranches(e.expression);
  return e ? [e] : [];
}

export function linkTargets(fileName: string, src: string): Target[] {
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const out: Target[] = [];
  const add = (shape: Shape, e: ts.Expression | undefined, at: ts.Node) => {
    for (const b of conditionalBranches(e)) {
      const v = leadingText(b);
      if (v != null) out.push({ shape, value: v, line: sf.getLineAndCharacterOfPosition(at.getStart(sf)).line + 1 });
    }
  };
  const visit = (n: ts.Node) => {
    if (ts.isJsxAttribute(n) && NAV_ATTRS.has(n.name.getText(sf)) && n.initializer) {
      const init = n.initializer;
      if (ts.isStringLiteral(init)) add("jsx-attr", init, n);
      else if (ts.isJsxExpression(init)) add("jsx-attr", init.expression, n);
    } else if (ts.isCallExpression(n)) {
      const callee = n.expression;
      const name = ts.isIdentifier(callee) ? callee.text
        : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
      if (NAV_CALLS.has(name)) add("nav-call", n.arguments[0], n);
    } else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken
      && ts.isPropertyAccessExpression(n.left) && ["href", "pathname"].includes(n.left.name.text)) {
      add("href-assign", n.right, n);
    } else if (ts.isPropertyAssignment(n) && NAV_PROPS.has(n.name.getText(sf).replace(/["']/g, ""))) {
      add("nav-prop", n.initializer, n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** /map exactly, or /map followed by a query, hash or sub-path. Not /maps. */
const isMapPath = (v: string) => /^\/map(?:[?#/]|$)/.test(v);

function clientSources(): Array<{ rel: string; src: string }> {
  const out: Array<{ rel: string; src: string }> = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.tsx?$/.test(e.name) && !/\.d\.ts$/.test(e.name)) {
        const rel = path.relative(ROOT, p);
        if (!EXEMPT.has(rel)) out.push({ rel, src: fs.readFileSync(p, "utf8") });
      }
    }
  };
  walk(path.join(ROOT, "client/src"));
  return out;
}

describe("no in-app link targets /map (the Map door is /maps)", () => {
  const files = clientSources();
  const all = files.flatMap((f) => linkTargets(f.rel, f.src).map((t) => ({ ...t, rel: f.rel })));

  it("reads a real population, and every extraction shape finds targets", () => {
    expect(files.length).toBeGreaterThan(900); // measured 1,005 on 2026-12-06
    expect(all.length).toBeGreaterThan(900); // measured 1,018
    const byShape = (s: Shape) => all.filter((t) => t.shape === s && t.value.startsWith("/")).length;
    // Per-shape vacuity: a shape that silently stops matching reads as clean.
    expect(byShape("jsx-attr"), "JSX href/to extraction found nothing").toBeGreaterThan(300); // measured 341
    expect(byShape("nav-call"), "setLocation/navigate extraction found nothing").toBeGreaterThan(75); // measured 87
    expect(byShape("nav-prop"), "nav registry href extraction found nothing").toBeGreaterThan(380); // measured 433
    expect(byShape("href-assign"), "location.href assignment extraction found nothing").toBeGreaterThan(12); // measured 17
    // The canonical door is a real link target, so the predicate is aimed right.
    expect(all.some((t) => t.value === "/maps"), "nothing links to /maps — is the door renamed?").toBe(true);
  });

  it("no in-app link targets /map", () => {
    const offenders = all.filter((t) => isMapPath(t.value)).map((t) => `${t.rel}:${t.line} (${t.shape}) ${t.value}`);
    expect(offenders, "link to /map; the Map door is /maps (a redirect drops the query string)").toEqual([]);
  });

  it("App.tsx redirects /map to /maps, and the register records it", () => {
    const app = fs.readFileSync(path.join(ROOT, "client/src/App.tsx"), "utf8");
    const sf = ts.createSourceFile("App.tsx", app, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let redirectsTo: string | null = null;
    const visit = (n: ts.Node) => {
      if ((ts.isJsxElement(n)) && n.openingElement.tagName.getText(sf) === "Route") {
        const p = n.openingElement.attributes.properties.find(
          (a) => ts.isJsxAttribute(a) && a.name.getText(sf) === "path",
        ) as ts.JsxAttribute | undefined;
        if (p?.initializer && ts.isStringLiteral(p.initializer) && p.initializer.text === "/map") {
          const inner = n.children.map((c) => c.getText(sf)).join("");
          redirectsTo = /<Redirect\s+to="([^"]+)"/.exec(inner)?.[1] ?? "(no Redirect)";
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    expect(redirectsTo, "App.tsx has no <Route path=\"/map\"> — /map is a 404 again").toBe("/maps");
    expect(ROUTE_REDIRECTS.find((r) => r.legacy === "/map")?.canonical).toBe("/maps");
  });
});

describe("canaries: each extraction shape catches /map; comments do not", () => {
  const found = (src: string, file = "canary.tsx") =>
    linkTargets(file, src).filter((t) => isMapPath(t.value)).map((t) => t.shape);

  it.each([
    ["jsx-attr literal", `const A = () => <Link href="/map">x</Link>;`, "jsx-attr"],
    ["jsx-attr braced template", "const A = () => <Link to={`/map?parcel=${id}`}>x</Link>;", "jsx-attr"],
    ["jsx-attr conditional", `const A = () => <a href={ok ? "/deals" : "/map"}>x</a>;`, "jsx-attr"],
    ["setLocation template", "function f(){ setLocation(`/map?id=${id}`); }", "nav-call"],
    ["navigate concat", `function f(){ navigate("/map/" + id); }`, "nav-call"],
    ["location.href assign", `function f(){ window.location.href = "/map"; }`, "href-assign"],
    ["nav registry prop", `export const X = [{ id: "map", href: "/map" }];`, "nav-prop"],
  ])("%s", (_n, src, shape) => {
    expect(found(src)).toEqual([shape]);
  });

  it("a comment naming /map is not a link", () => {
    expect(found(`// href="/map" was retired\n/* setLocation("/map") */\nconst A = () => <Link href="/maps">x</Link>;`)).toEqual([]);
  });

  it("/maps and /mapping are not /map", () => {
    expect(found(`const A = () => <><Link href="/maps"/><Link href="/mapping"/></>;`)).toEqual([]);
  });
});
