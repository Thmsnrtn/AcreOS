/**
 * Everything in a source or static file that a person (or an assistant) could
 * read: string literals, whole template strings, JSX text, attribute values,
 * JSON values, page text and markup attributes. Comments, import paths,
 * regular expressions and user-agent strings are not read by anyone, so the
 * parser never hands them over.
 */
import ts from "typescript";
import { stripHtmlComments } from "./stripHtmlComments";

export type TextShape = "literal" | "template" | "jsx-text" | "attribute" | "json" | "markup" | "prose";

export interface ReadableText {
  line: number;
  shape: TextShape;
  text: string;
}

export interface ScannedFile {
  units: ReadableText[];
  /** False when no parser could read the file. A caller must count these. */
  parsed: boolean;
}

export function readableTextOf(file: string, source: string): ScannedFile {
  if (/\.(tsx?|mts|jsx?|mjs|cjs)$/.test(file)) return fromCode(file, source);
  if (/\.json$/.test(file)) return fromJson(source);
  if (/\.(html|svg|xml|plist)$/.test(file)) return fromMarkup(file, source);
  if (/\.(md|txt)$/.test(file)) return fromProse(file.endsWith(".md") ? stripHtmlComments(source) : source);
  if (/\.(toml|rs|sh)$/.test(file)) return fromProse(source.split("\n").map((l) => (/^\s*(#(?!\[)|\/\/)/.test(l) ? "" : l)).join("\n"));
  return { units: [], parsed: false };
}

function parseCode(file: string, source: string): ts.SourceFile | null {
  const jsxFirst = /\.(tsx|jsx?|mjs|cjs)$/.test(file);
  // A .ts file that holds JSX parses only as TSX, so try the other kind too.
  for (const kind of jsxFirst ? [ts.ScriptKind.TSX, ts.ScriptKind.TS] : [ts.ScriptKind.TS, ts.ScriptKind.TSX]) {
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, kind);
    // The parser records syntax errors here; the property is not in the public types.
    const problems = "parseDiagnostics" in sf && Array.isArray(sf.parseDiagnostics) ? sf.parseDiagnostics.length : 1;
    if (problems === 0) return sf;
  }
  return null;
}

function fromCode(file: string, source: string): ScannedFile {
  const sf = parseCode(file, source);
  if (!sf) return { units: [], parsed: false };
  const units: ReadableText[] = [];
  const add = (node: ts.Node, shape: TextShape, text: string) => {
    // JSX text starts at the line break before it; name the line it is on.
    const lead = shape === "jsx-text" ? (/^\s*/.exec(text)?.[0].length ?? 0) : 0;
    const at = (shape === "jsx-text" ? node.pos : node.getStart(sf)) + lead;
    units.push({ line: sf.getLineAndCharacterOfPosition(at).line + 1, shape, text });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return;
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
      if (isModulePath(node) || isUserAgent(node)) return;
      const shape = ts.isJsxAttribute(node.parent) ? "attribute" : ts.isStringLiteral(node) ? "literal" : "template";
      add(node, shape, node.text);
      return;
    }
    if (ts.isTemplateExpression(node)) {
      if (!isUserAgent(node)) {
        add(node, "template", node.head.text + node.templateSpans.map((s) => "${}" + s.literal.text).join(""));
      }
      node.templateSpans.forEach((s) => visit(s.expression));
      return;
    }
    if (ts.isJsxText(node)) {
      if (node.text.trim()) add(node, "jsx-text", node.text);
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { units, parsed: true };
}

function isModulePath(node: ts.Node): boolean {
  const p = node.parent;
  return (
    ts.isExternalModuleReference(p) ||
    ts.isImportTypeNode(p.parent) ||
    (ts.isModuleDeclaration(p) && p.name === node) ||
    (ts.isCallExpression(p) &&
      p.arguments[0] === node &&
      (p.expression.kind === ts.SyntaxKind.ImportKeyword || p.expression.getText() === "require"))
  );
}

/** The value of a User-Agent header, option or constant. */
function isUserAgent(node: ts.Node): boolean {
  let p: ts.Node | undefined = node.parent;
  while (p && (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || (ts.isBinaryExpression(p) && p.right === node))) p = p.parent;
  return !!p && (ts.isPropertyAssignment(p) || ts.isVariableDeclaration(p)) && /user[-_]?agent/i.test(p.name.getText());
}

function fromJson(source: string): ScannedFile {
  let value: unknown;
  try {
    value = JSON.parse(source);
  } catch {
    return { units: [], parsed: false };
  }
  const units: ReadableText[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") units.push({ line: lineOf(source, JSON.stringify(v)), shape: "json", text: v });
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(value);
  return { units, parsed: true };
}

function lineOf(source: string, piece: string): number {
  const at = source.indexOf(piece);
  return at < 0 ? 0 : source.slice(0, at).split("\n").length;
}

/** Markup is read as text and attributes; an inline script is read as code. */
function fromMarkup(file: string, source: string): ScannedFile {
  let parsed = true;
  const units: ReadableText[] = [];
  const rest = stripHtmlComments(source)
    .replace(/<style\b[^>]*>[\s\S]*?<\/style\b[^>]*>/gi, "")
    .replace(/(<script\b[^>]*>)([\s\S]*?)<\/script\b[^>]*>/gi, (all: string, open: string, body: string) => {
      if (/type="application\/(ld\+)?json"/i.test(open)) return all;
      const inner = fromCode(`${file}.js`, body);
      if (!inner.parsed) parsed = false;
      units.push(...inner.units.map((u) => ({ ...u, line: lineOf(source, u.text) })));
      return open;
    });
  for (const text of rest.split("\n")) {
    if (text.trim()) units.push({ line: lineOf(source, text), shape: "markup", text });
  }
  return { units, parsed };
}

function fromProse(source: string): ScannedFile {
  return {
    parsed: true,
    units: source.split("\n").flatMap((text, i) => (text.trim() ? [{ line: i + 1, shape: "prose" as const, text }] : [])),
  };
}
