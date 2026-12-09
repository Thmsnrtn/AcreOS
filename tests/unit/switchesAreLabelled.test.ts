/**
 * Every Switch and Checkbox has an accessible name.
 *
 * A toggle with no name is announced as "switch, off" or "checkbox, not
 * checked" — the user hears that something can be turned on and not what.
 * On a settings page that is a coin flip; on "select all" above a list of
 * offers, or the per-row box beside each one, it is a bulk action on records
 * the user cannot identify. CLAUDE.md: "Every form input must have an
 * associated label." The form-input rule in accessibility.test.ts reads
 * <Input>/<Textarea>; nothing read the toggles.
 *
 * A control counts as named by ANY of:
 *   1. `aria-label` (a literal with a letter or digit, or any expression) or
 *      `aria-labelledby`;
 *   2. an `id` matched by a `<Label htmlFor>` / `<label htmlFor>` in the same
 *      file — literal to literal, or identical expression text (the
 *      `id={`x-${i}`}` / `htmlFor={`x-${i}`}` idiom inside a map);
 *   3. a wrapping `<Label>` / `<label>` ancestor;
 *   4. shadcn's form idiom: inside `<FormControl>` within a `<FormItem>` that
 *      renders a `<FormLabel>` (FormControl sets the id FormLabel points at).
 *
 * POPULATION — every .tsx under client/src. The primitives themselves
 * (components/ui/switch.tsx, checkbox.tsx) define the components and render no
 * <Switch>/<Checkbox> tag, so they contribute nothing and need no exemption.
 * Floors: files that use a toggle, toggles visited, and per-tag counts, so a
 * parser that stops matching one tag cannot read as that tag being clean.
 *
 * Parsed with the TypeScript compiler, so a comment can neither name a control
 * nor be mistaken for one.
 *
 * MUTATION PROBES (each went RED):
 *   · delete aria-label from the offers per-row Checkbox → listed unnamed;
 *   · change a `htmlFor` so it no longer matches its Switch's id → unnamed;
 *   · treat "has an id" as named without a matching htmlFor (rule 2 widened)
 *     → the "id with no matching label" canary goes red;
 *   · drop the ancestor walk (rule 3) → the "wrapping label" canary goes red.
 *   · count wouter's router <Switch> as a toggle → App.tsx and
 *     founder-routes.tsx appear as unnamed, and the router canary goes red.
 * The seven toggles it found on 2026-12-06 and that were named in the same
 * change: offers select-all + per-row checkbox, marketplace email alerts,
 * template-editor "Required", the Pax knowledge file toggle, and two in the
 * founder VA team panel.
 *
 * idempotent: true — pure source reads.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const TOGGLE_TAGS = new Set(["Switch", "Checkbox"]);
const LABEL_TAGS = new Set(["Label", "label"]);

interface Toggle { tag: string; line: number; named: boolean; opaque: boolean }

export function scanToggles(fileName: string, src: string): Toggle[] {
  const sf = ts.createSourceFile(fileName, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const tagOf = (el: ts.JsxOpeningLikeElement) => el.tagName.getText(sf);
  const attr = (el: ts.JsxOpeningLikeElement, name: string) =>
    el.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === name);
  /** A comparable key for an attribute value: literal text, or expression source. */
  const valueKey = (a: ts.JsxAttribute | undefined): string | null => {
    const init = a?.initializer;
    if (!init) return null;
    if (ts.isStringLiteral(init)) return `lit:${init.text}`;
    if (ts.isJsxExpression(init) && init.expression) {
      const e = init.expression;
      if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return `lit:${e.text}`;
      return `expr:${e.getText(sf).replace(/\s+/g, "")}`;
    }
    return null;
  };

  // Which local names are the UI toggles. wouter exports a ROUTER called
  // Switch (App.tsx, founder-routes.tsx); it is not a control. A tag imported
  // from anywhere but the ui primitives is not in the population; an
  // unimported tag (fixtures) is.
  const notToggle = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    const nb = st.importClause?.namedBindings;
    if (!nb || !ts.isNamedImports(nb)) continue;
    const fromUi = /(^|\/)components\/ui\/(switch|checkbox)$/.test(st.moduleSpecifier.text);
    for (const e of nb.elements) if (TOGGLE_TAGS.has(e.name.text) && !fromUi) notToggle.add(e.name.text);
  }

  // Pass 1: every htmlFor a label in this file points at.
  const htmlFors = new Set<string>();
  const toggles: ts.JsxOpeningLikeElement[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
      const t = tagOf(n);
      if (LABEL_TAGS.has(t) || t === "FormLabel") {
        const k = valueKey(attr(n, "htmlFor"));
        if (k) htmlFors.add(k);
      }
      if (TOGGLE_TAGS.has(t) && !notToggle.has(t)) toggles.push(n);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);

  const elementOf = (n: ts.Node) => (ts.isJsxOpeningElement(n) ? n.parent : n);
  const hasDescendantTag = (n: ts.Node, tag: string): boolean => {
    let found = false;
    const v = (k: ts.Node) => {
      if (found) return;
      if ((ts.isJsxOpeningElement(k) || ts.isJsxSelfClosingElement(k)) && tagOf(k) === tag) found = true;
      else ts.forEachChild(k, v);
    };
    v(n);
    return found;
  };

  return toggles.map((el) => {
    const line = sf.getLineAndCharacterOfPosition(el.getStart(sf)).line + 1;
    // Rule 1.
    const al = attr(el, "aria-label");
    let named = false;
    if (al?.initializer) {
      const k = valueKey(al);
      named = k == null ? false : k.startsWith("expr:") || /[\p{L}\p{N}]/u.test(k.slice(4));
    }
    if (attr(el, "aria-labelledby")) named = true;
    // Rule 2.
    const idKey = valueKey(attr(el, "id"));
    if (!named && idKey && htmlFors.has(idKey)) named = true;
    // Rules 3 and 4: walk JSX ancestors.
    let inFormControl = false;
    for (let p: ts.Node | undefined = elementOf(el).parent; p && !named; p = p.parent) {
      if (!ts.isJsxElement(p)) continue;
      const t = tagOf(p.openingElement);
      if (LABEL_TAGS.has(t)) named = true;
      else if (t === "FormControl") inFormControl = true;
      else if (t === "FormItem" && inFormControl && hasDescendantTag(p, "FormLabel")) named = true;
    }
    const opaque = !named && el.attributes.properties.some(ts.isJsxSpreadAttribute);
    return { tag: tagOf(el), line, named, opaque };
  });
}

function clientTsx(): Array<{ rel: string; src: string }> {
  const out: Array<{ rel: string; src: string }> = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".tsx")) out.push({ rel: path.relative(ROOT, p), src: fs.readFileSync(p, "utf8") });
    }
  };
  walk(path.join(ROOT, "client/src"));
  return out;
}

describe("every Switch and Checkbox has an accessible name", () => {
  const files = clientTsx();
  const found = files.flatMap((f) => scanToggles(f.rel, f.src).map((t) => ({ ...t, rel: f.rel })));

  it("reads a real population (vacuity floors)", () => {
    expect(files.length, "client/src walk found almost nothing").toBeGreaterThan(600);
    expect(new Set(found.map((t) => t.rel)).size, "files rendering a toggle").toBeGreaterThan(50);
    // Measured 2026-12-06: 53 Switch, 68 Checkbox tags.
    expect(found.filter((t) => t.tag === "Switch").length, "Switch tags read").toBeGreaterThan(45);
    expect(found.filter((t) => t.tag === "Checkbox").length, "Checkbox tags read").toBeGreaterThan(60);
  });

  it("none is unnamed", () => {
    const unnamed = found.filter((t) => !t.named && !t.opaque).map((t) => `${t.rel}:${t.line} <${t.tag}>`);
    expect(
      unnamed.join("\n"),
      "a Switch/Checkbox has no accessible name — a screen reader says \"switch, off\" and " +
        "nothing else. Add aria-label, or give it an id and a <Label htmlFor>, or wrap it in <Label>.",
    ).toBe("");
  });

  it("no unnamed toggle hides behind a {...spread}", () => {
    // The walker cannot read a spread; zero on 2026-12-06. If one appears,
    // check it by hand and name it explicitly rather than trusting the spread.
    const opaque = found.filter((t) => t.opaque).map((t) => `${t.rel}:${t.line} <${t.tag}>`);
    expect(opaque.join("\n")).toBe("");
  });
});

describe("canaries: each naming rule, and each way to miss it", () => {
  it("wouter's router <Switch> is not a toggle; the ui Switch is", () => {
    const router = scanToggles("r.tsx", `import { Switch, Route } from "wouter"; export const R = () => <Switch><Route path="/" /></Switch>;`);
    expect(router).toEqual([]);
    const ui = scanToggles("u.tsx", `import { Switch } from "@/components/ui/switch"; export const U = () => <Switch />;`);
    expect(ui.map((t) => t.named)).toEqual([false]);
  });

  const named = (jsx: string) => scanToggles("c.tsx", `export const A = () => (${jsx});`).map((t) => t.named);

  it.each([
    ["bare Switch", `<Switch checked={on} onCheckedChange={set} />`],
    ["bare Checkbox", `<Checkbox checked={on} />`],
    ["empty aria-label", `<Switch aria-label="" />`],
    ["glyph-only aria-label", `<Checkbox aria-label="✓" />`],
    ["id with no matching label", `<><Switch id="a" /><Label htmlFor="b">B</Label></>`],
    ["label in a comment", `<>{/* <Label htmlFor="a">A</Label> */}<Switch id="a" /></>`],
    ["sibling Label without htmlFor", `<div><Switch /><Label>Alerts</Label></div>`],
    ["FormControl with no FormLabel", `<FormItem><FormControl><Checkbox /></FormControl></FormItem>`],
  ])("unnamed: %s", (_n, jsx) => {
    expect(named(jsx)).toEqual([false]);
  });

  it.each([
    ["aria-label", `<Switch aria-label="Email alerts" />`],
    ["aria-label expression", `<Checkbox aria-label={\`Select \${o.name}\`} />`],
    ["aria-labelledby", `<Switch aria-labelledby="h" />`],
    ["matching htmlFor literal", `<><Label htmlFor="a">A</Label><Switch id="a" /></>`],
    ["matching htmlFor expression", "<>{xs.map((x, i) => <div><Checkbox id={`r-${i}`} /><Label htmlFor={`r-${i}`}>R</Label></div>)}</>"],
    ["wrapping Label", `<Label><Checkbox /> Remember me</Label>`],
    ["wrapping native label", `<label className="flex"><Switch /> Alerts</label>`],
    ["shadcn form idiom", `<FormItem><FormControl><Checkbox /></FormControl><FormLabel>Agree</FormLabel></FormItem>`],
  ])("named: %s", (_n, jsx) => {
    expect(named(jsx)).toEqual([true]);
  });
});
