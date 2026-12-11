/**
 * Read the words a customer is shown from a client source file — by PARSING it.
 *
 * A substring scan reads a comment explaining a removed phrase exactly as
 * eagerly as it reads the phrase, so a gate built on one goes green over a live
 * defect or red over its own documentation. The TypeScript parser never visits
 * a comment, and it tells JSX text, an attribute a person reads (`title`,
 * `placeholder`, `aria-label`) and a `description:` in a toast apart from a
 * `className` or a `data-testid` that merely sits in the same file.
 */
import ts from "typescript";

export interface CopyItem {
  text: string;
  line: number;
}

/** JSX attributes whose string value is shown to, or announced to, a person. */
const COPY_ATTRS = new Set([
  "title", "subtitle", "description", "placeholder", "headline", "label", "aria-label", "alt", "helperText", "help",
]);

/** Object keys that carry a sentence shown to a person (toast bodies, copy tables). */
const COPY_KEYS = new Set(["title", "subtitle", "description", "headline", "help", "message", "label"]);

function textOfLiteral(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((s) => " " + s.literal.text).join("");
  }
  return null;
}

function parse(source: string, fileName = "file.tsx"): ts.SourceFile {
  return ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function clean(t: string): string {
  return t.replace(/\s+/g, " ").trim();
}

/** Every string a person reads on the page this file renders. */
export function renderedCopy(source: string, fileName?: string): CopyItem[] {
  const sf = parse(source, fileName);
  const out: CopyItem[] = [];
  const add = (node: ts.Node, text: string) => {
    const t = clean(text);
    if (t) out.push({ text: t, line: lineOf(sf, node) });
  };
  const visit = (node: ts.Node) => {
    if (ts.isJsxText(node)) add(node, node.text);
    else if (ts.isJsxAttribute(node) && COPY_ATTRS.has(node.name.getText(sf)) && node.initializer) {
      const init = node.initializer;
      const lit = ts.isStringLiteral(init)
        ? init.text
        : ts.isJsxExpression(init) && init.expression
          ? textOfLiteral(init.expression)
          : null;
      if (lit) add(node, lit);
    } else if (ts.isJsxExpression(node) && node.expression && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) {
      const lit = textOfLiteral(node.expression);
      if (lit) add(node, lit);
    } else if (
      ts.isPropertyAssignment(node) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
      COPY_KEYS.has(node.name.text)
    ) {
      const lit = textOfLiteral(node.initializer);
      if (lit) add(node, lit);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Element names that render a form label: <label>, <legend>, and any component named *Label. */
const isLabelTag = (name: string): boolean => name === "label" || name === "legend" || /Label$/.test(name);
/** Attributes that name a control when no visible label does. */
const NAME_ATTRS = new Set(["placeholder", "aria-label"]);

export interface LabelItem {
  /** "label" for a rendered label element, else the attribute name. */
  kind: string;
  text: string;
  line: number;
}

/** The words that name a form control: label elements, and placeholder / aria-label attributes. */
export function formLabels(source: string, fileName?: string): LabelItem[] {
  const sf = parse(source, fileName);
  const out: LabelItem[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node) && isLabelTag(node.openingElement.tagName.getText(sf))) {
      const parts: string[] = [];
      for (const c of node.children) {
        if (ts.isJsxText(c)) parts.push(c.text);
        else if (ts.isJsxExpression(c) && c.expression) {
          const lit = textOfLiteral(c.expression);
          if (lit) parts.push(lit);
        }
      }
      const text = clean(parts.join(" "));
      if (text) out.push({ kind: "label", text, line: lineOf(sf, node) });
    } else if (ts.isJsxAttribute(node) && NAME_ATTRS.has(node.name.getText(sf)) && node.initializer) {
      const init = node.initializer;
      const lit = ts.isStringLiteral(init)
        ? init.text
        : ts.isJsxExpression(init) && init.expression
          ? textOfLiteral(init.expression)
          : null;
      if (lit) out.push({ kind: node.name.getText(sf), text: clean(lit), line: lineOf(sf, node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}
