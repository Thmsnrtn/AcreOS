/**
 * framer-motion stays lazy: every motion component in the app animates
 * with the `domAnimation` feature set, and nothing brings `domMax` back
 * (founder-bundle diet, Slice 1, 2026-12-20).
 *
 * ── WHY THIS IS LOAD-BEARING ────────────────────────────────────────────────
 * The full `motion` component carries every framer feature: 128,156 bytes
 * minified for one component, against 81,400 with the lazy `m` component
 * plus `domAnimation` (esbuild, React external). `domMax` (drag, pan,
 * layout projection, layoutId) measured 128,655, so ONE use of it, in any
 * chunk of either output, gives the whole saving back: the bundle gate
 * sums every emitted .js file, a lazily loaded one included. So does one
 * import of `motion` from framer-motion.
 *
 * A drag prop is the quieter half. Under <LazyMotion features={domAnimation}>
 * framer does not throw on `drag`; the element just stops dragging. A
 * bottom sheet that cannot be swiped closed passes every type check. The
 * surfaces that drag use `useDragGesture` (client/src/lib/motion-drag.ts),
 * and `motionDragGesture.test.tsx` holds its behaviour.
 *
 * ── WHAT IS READ ────────────────────────────────────────────────────────────
 * Every .ts/.tsx file under client/src, parsed with the TypeScript compiler
 * (a parse never visits a comment, so a comment naming `domMax` is not a
 * finding). The population has a floor, and each rule has a vacuity check
 * that it saw the shape it governs at least once.
 *
 * Rules:
 *  1. Imports from framer-motion are NAMED only (no namespace or default
 *     import, no dynamic import), only from the package root, and never of
 *     `motion`, `m`, `LazyMotion`, `domAnimation`, `domMax`, `domMin`,
 *     `useDragControls`, `Reorder`, `LayoutGroup` or `AnimateSharedLayout`,
 *     except `m`, `LazyMotion` and `domAnimation` in motion-features.ts.
 *     No import from the standalone `motion` package at all.
 *  2. No element carries a framer drag, pan or layout prop: the names
 *     only framer uses are banned on ANY JSX element and as any object
 *     literal key (so a spread `{...{ layoutId: "x" }}` is caught too);
 *     `drag`, `layout` and the drag callbacks are banned on motion.* tags,
 *     where they are framer's and not the DOM's.
 *  3. Both React roots render <MotionRoot> as the outermost element, and
 *     motion-features.ts loads `domAnimation` in strict mode.
 */
import { describe, it, expect, vi } from "vitest";
import * as ts from "typescript";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = join(__dirname, "..", "..");
const CLIENT = join(ROOT, "client", "src");
const FEATURES_FILE = "client/src/lib/motion-features.ts";
const ROOTS = ["client/src/main.tsx", "client/src/founder-main.tsx"];

/** Measured 2026-12-20: 1,024 .ts/.tsx files under client/src. */
const CLIENT_FILE_FLOOR = 950;
/** Measured: 35 files still import hooks/AnimatePresence from framer-motion. */
const FRAMER_IMPORTER_FLOOR = 30;
/** Measured: 108 files take `motion` from motion-features. */
const FEATURES_IMPORTER_FLOOR = 95;
/** Measured: 397 motion.* JSX elements. */
const MOTION_ELEMENT_FLOOR = 350;

const BANNED_IMPORTS = new Set([
  "motion", "m", "LazyMotion", "domAnimation", "domMax", "domMin",
  "useDragControls", "Reorder", "LayoutGroup", "AnimateSharedLayout",
]);
const FEATURES_FILE_ALLOWED = new Set(["m", "LazyMotion", "domAnimation"]);

/** Props only framer uses: banned on any element and as any object key. */
const FRAMER_ONLY_PROPS = new Set([
  "dragConstraints", "dragElastic", "dragMomentum", "dragSnapToOrigin",
  "dragControls", "dragListener", "dragDirectionLock", "dragPropagation",
  "dragTransition", "onDirectionLock", "whileDrag",
  "onPan", "onPanStart", "onPanEnd", "onPanSessionStart",
  "layoutId", "layoutDependency", "layoutScroll", "layoutRoot",
  "onLayoutAnimationStart", "onLayoutAnimationComplete", "onLayoutMeasure",
]);
/** Props that are framer's on a motion.* tag (the DOM has its own drag events). */
const MOTION_TAG_PROPS = new Set([
  "drag", "layout", "onDrag", "onDragStart", "onDragEnd", "onDragTransitionEnd",
]);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.d\.ts$/.test(name)) out.push(p);
  }
  return out;
}

function parse(rel: string, text: string): ts.SourceFile {
  return ts.createSourceFile(rel, text, ts.ScriptTarget.Latest, true,
    rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

function propName(n: ts.PropertyName | ts.JsxAttributeName): string | null {
  if (ts.isIdentifier(n) || ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) return n.text;
  if (ts.isComputedPropertyName(n) && ts.isStringLiteralLike(n.expression)) return n.expression.text;
  return null;
}

interface Scan {
  importers: number;
  featuresImporters: number;
  motionElements: number;
  findings: string[];
}

/** Exported shape so the falsification cases below run the same scan. */
export function scanSource(rel: string, text: string): Scan {
  const sf = parse(rel, text);
  const findings: string[] = [];
  let importers = 0;
  let featuresImporters = 0;
  let motionElements = 0;
  const at = (n: ts.Node, msg: string) => {
    const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
    findings.push(`${rel}:${line + 1} ${msg}`);
  };

  const visit = (n: ts.Node) => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const spec = n.moduleSpecifier.text;
      if (spec === "@/lib/motion-features") featuresImporters++;
      if (spec === "motion" || spec.startsWith("motion/")) at(n, `imports the standalone "${spec}" package`);
      if (spec.startsWith("framer-motion/")) at(n, `imports a framer-motion subpath "${spec}"`);
      if (spec === "framer-motion") {
        importers++;
        const clause = n.importClause;
        if (clause?.name) at(n, "default-imports framer-motion");
        const nb = clause?.namedBindings;
        if (nb && ts.isNamespaceImport(nb)) at(n, "namespace-imports framer-motion");
        if (nb && ts.isNamedImports(nb)) {
          for (const el of nb.elements) {
            const imported = (el.propertyName ?? el.name).text;
            const allowed = rel === FEATURES_FILE && FEATURES_FILE_ALLOWED.has(imported);
            if (BANNED_IMPORTS.has(imported) && !allowed) at(el, `imports \`${imported}\` from framer-motion`);
          }
        }
      }
    }
    if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)
        && n.moduleSpecifier.text.startsWith("framer-motion")) {
      at(n, "re-exports from framer-motion");
    }
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const a = n.arguments[0];
      if (!a || !ts.isStringLiteralLike(a) || /^(framer-)?motion(\/|$)/.test(a.text)) {
        at(n, "dynamically imports framer-motion (or an unresolvable specifier)");
      }
    }
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const tag = n.tagName.getText(sf);
      const isMotion = /^motion\./.test(tag);
      if (isMotion) motionElements++;
      for (const attr of n.attributes.properties) {
        if (!ts.isJsxAttribute(attr)) continue;
        const name = propName(attr.name);
        if (!name) continue;
        if (FRAMER_ONLY_PROPS.has(name)) at(attr, `<${tag}> carries framer's \`${name}\``);
        else if (isMotion && MOTION_TAG_PROPS.has(name)) at(attr, `<${tag}> carries framer's \`${name}\``);
      }
    }
    if (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) {
      const name = propName(n.name);
      if (name && FRAMER_ONLY_PROPS.has(name)) at(n, `object key \`${name}\` is a framer drag/layout prop`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return { importers, featuresImporters, motionElements, findings };
}

/** The outermost JSX element passed to `createRoot(…).render(…)`. */
function renderedRootTag(text: string, rel: string): string[] {
  const sf = parse(rel, text);
  const tags: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)
        && n.expression.name.text === "render"
        && ts.isCallExpression(n.expression.expression)
        && n.expression.expression.expression.getText(sf) === "createRoot") {
      let arg: ts.Expression | undefined = n.arguments[0];
      while (arg && ts.isParenthesizedExpression(arg)) arg = arg.expression;
      if (arg && ts.isJsxElement(arg)) tags.push(arg.openingElement.tagName.getText(sf));
      else if (arg && ts.isJsxSelfClosingElement(arg)) tags.push(arg.tagName.getText(sf));
      else tags.push("<not JSX>");
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return tags;
}

describe("framer-motion stays lazy", () => {
  const files = walk(CLIENT).map((abs) => ({ rel: relative(ROOT, abs).split("\\").join("/"), abs }));
  const scans = files.map((f) => ({ rel: f.rel, ...scanSource(f.rel, readFileSync(f.abs, "utf8")) }));

  it("reads the whole client population", () => {
    expect(files.length).toBeGreaterThanOrEqual(CLIENT_FILE_FLOOR);
    expect(files.map((f) => f.rel)).toContain(FEATURES_FILE);
    for (const r of ROOTS) expect(files.map((f) => f.rel)).toContain(r);
  });

  it("saw the shapes it governs (vacuity floors)", () => {
    const importers = scans.reduce((a, s) => a + s.importers, 0);
    const elements = scans.reduce((a, s) => a + s.motionElements, 0);
    const featureUsers = scans.reduce((a, s) => a + s.featuresImporters, 0);
    expect(importers).toBeGreaterThanOrEqual(FRAMER_IMPORTER_FLOOR);
    expect(featureUsers).toBeGreaterThanOrEqual(FEATURES_IMPORTER_FLOOR);
    expect(elements).toBeGreaterThanOrEqual(MOTION_ELEMENT_FLOOR);
  });

  it("no file brings the full motion component, domMax, drag, pan or layout back", () => {
    const findings = scans.flatMap((s) => s.findings);
    expect(findings).toEqual([]);
  });

  it("both roots render <MotionRoot> outermost", () => {
    for (const r of ROOTS) {
      expect(renderedRootTag(readFileSync(join(ROOT, r), "utf8"), r), r).toEqual(["MotionRoot"]);
    }
  });

  it("only main.tsx and founder-main.tsx create a React root", () => {
    const creators = files
      .filter((f) => /\bcreateRoot\s*\(/.test(readFileSync(f.abs, "utf8")))
      .map((f) => f.rel)
      .sort();
    expect(creators).toEqual([...ROOTS].sort());
  });

  it("MotionRoot loads domAnimation in strict mode", () => {
    const text = readFileSync(join(ROOT, FEATURES_FILE), "utf8");
    const sf = parse(FEATURES_FILE, text);
    let featuresInit = "";
    let lazyCall = "";
    const visit = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && n.name.getText(sf) === "motionFeatures" && n.initializer) {
        featuresInit = n.initializer.getText(sf);
      }
      if (ts.isCallExpression(n) && n.expression.getText(sf) === "createElement"
          && n.arguments[0]?.getText(sf) === "LazyMotion") {
        lazyCall = n.arguments[1]?.getText(sf) ?? "";
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    expect(featuresInit).toBe("domAnimation");
    expect(lazyCall).toMatch(/features:\s*motionFeatures/);
    expect(lazyCall).toMatch(/strict:\s*true/);
  });
});

describe("the scan goes red on each equivalent representation", () => {
  const red = (src: string, rel = "client/src/x.tsx") => scanSource(rel, src).findings;
  const cases: [string, string][] = [
    ["named motion import", `import { motion } from "framer-motion";`],
    ["aliased motion import", `import { motion as M } from "framer-motion";`],
    ["domMax import", `import { domMax } from "framer-motion";`],
    ["domMin import", `import { domMin } from "framer-motion";`],
    ["LazyMotion outside the features file", `import { LazyMotion } from "framer-motion";`],
    ["namespace import", `import * as fm from "framer-motion";`],
    ["subpath import", `import { m } from "framer-motion/m";`],
    ["standalone motion package", `import { motion } from "motion/react";`],
    ["dynamic import", `const f = () => import("framer-motion");`],
    ["re-export", `export { domMax } from "framer-motion";`],
    ["useDragControls", `import { useDragControls } from "framer-motion";`],
    ["drag on motion tag", `const a = <motion.div drag="x" />;`],
    ["layout on motion tag", `const a = <motion.li layout />;`],
    ["onDragEnd on motion tag", `const a = <motion.div onDragEnd={f} />;`],
    ["layoutId on any tag", `const a = <Indicator layoutId="pip" />;`],
    ["dragConstraints on any tag", `const a = <Card dragConstraints={{ left: 0 }} />;`],
    ["onPan on motion tag", `const a = <motion.div onPan={f}></motion.div>;`],
    ["layoutId in a spread object", `const p = { layoutId: "pip" }; const a = <motion.span {...p} />;`],
    ["quoted key", `const p = { "dragElastic": 0.2 };`],
  ];
  for (const [name, src] of cases) {
    it(name, () => expect(red(src).length, src).toBeGreaterThan(0));
  }

  it("allows the features file its three imports", () => {
    expect(red(`import { LazyMotion, domAnimation, m } from "framer-motion";`, FEATURES_FILE)).toEqual([]);
  });

  it("leaves the DOM's own drag events and comments alone", () => {
    expect(red(`// <motion.div drag layoutId="x" /> import { domMax } from "framer-motion"
      const a = <div draggable onDragStart={f} onDragEnd={g} />;
      import { AnimatePresence, useMotionValue } from "framer-motion";`)).toEqual([]);
  });

  it("the root check reads the outermost element", () => {
    expect(renderedRootTag(`createRoot(el).render(<App />);`, "a.tsx")).toEqual(["App"]);
    expect(renderedRootTag(`createRoot(el).render(<MotionRoot><App /></MotionRoot>);`, "a.tsx")).toEqual(["MotionRoot"]);
  });
});
