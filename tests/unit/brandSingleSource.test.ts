/**
 * One source for the product's address (2026-12-21): a source file that ships
 * may not write one of our domains itself. It imports MAIN_DOMAIN, APP_ORIGIN
 * or BRAND_EMAIL from shared/brand.ts, so an address change is one line.
 *
 * What it reads: every value a program can hold as text, taken from a parse.
 * String and template literals, JSX text and attributes, regular expressions,
 * and text joined from constants ("acre" + "os.io", ["a", "b"].join(".")).
 * Comments are never visited, so a comment may name a domain freely.
 *
 * Files that cannot import the module (html, json, txt, xml, md) are held by
 * tests/unit/brandStaticFiles.test.ts.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const HOME = "shared/brand.ts";

/** Every root that ships, with a floor on how many files it must yield. */
const ROOTS: Record<string, number> = { server: 1500, "client/src": 1000, shared: 300 };
const SINGLE_FILES = ["capacitor.config.ts"];

/** acreos.com is the wrong ending; it had been written in by mistake. */
const OURS = /(?:acreos\.(?:io|com)|(?:eighty|80)chains\.com|(?<!\bcom\.)rangemeridian\.(?:com|app))(?![\w-])/i;
/** The whole host or mailbox a match sits in. */
const TOKEN = /[\w.+%@-]*(?:acreos\.(?:io|com)|(?:eighty|80)chains\.com|(?<!\bcom\.)rangemeridian\.(?:com|app))(?![\w-])/gi;

const SIM = "test simulator receipts; never opened by a person";
const UA = "user-agent sent to public-data sources, which key their allow-lists on it";
/** file → exact host or mailbox → why it does not follow MAIN_DOMAIN. */
const ALLOWED: Record<string, Record<string, string>> = {
  "server/middleware/clerkProxy.ts": { "clerk.acreos.io": "the sign-in service's own host; it moves with the sign-in instance, not with this file" },
  "server/services/inboundEmailService.ts": { "replies.acreos.io": "the host whose mail is received today; replies to letters already sent arrive there" },
  "server/services/directMailService.ts": { "sim.acreos.io": SIM },
  "server/stripeClient.ts": { "sim.acreos.io": SIM },
  "server/mcp/index.ts": { "contact@acreos.io": UA },
  "server/services/beatrice/regWatch.ts": { "compliance@acreos.io": UA },
  "server/services/providers/fetchGeo.ts": { "ops@acreos.io": UA },
  "client/src/data/trust-content-data.ts": { "legal@acreos.io": "a public claim anchored word for word by scripts/audit-public-claims.ts; brandStaticFiles.test.ts holds its address to MAIN_DOMAIN" },
};

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) {
      if (e.name !== "node_modules" && e.name !== "__tests__") out.push(...sourceFiles(p));
    } else if (/\.[cm]?[jt]sx?$/.test(e.name) && !/\.(test|spec)\.[cm]?[jt]sx?$/.test(e.name)) out.push(p);
  }
  return out;
}

/** The text a node evaluates to, "\u0000" standing for the parts not known here; null when it is not text. */
function textOf(node: ts.Node): string | null {
  if (ts.isStringLiteralLike(node) || ts.isJsxText(node)) return node.text;
  if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) return node.getText().replace(/\\/g, "");
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((s) => (textOf(s.expression) ?? "\u0000") + s.literal.text).join("");
  }
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return textOf(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const [l, r] = [textOf(node.left), textOf(node.right)];
    return l === null && r === null ? null : (l ?? "\u0000") + (r ?? "\u0000");
  }
  if (
    ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "join" && ts.isArrayLiteralExpression(node.expression.expression)
  ) {
    const sep = node.arguments[0] ? textOf(node.arguments[0]) : ",";
    return node.expression.expression.elements.map((el) => textOf(el) ?? "\u0000").join(sep ?? "\u0000");
  }
  return null;
}

/** Every host or mailbox on one of our domains that `text`'s program writes. */
function writtenDomains(file: string, text: string): { tokens: string[]; parseErrors: number } {
  const kind = /x$/.test(file) ? ts.ScriptKind.TSX : /\.[cm]?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, kind);
  const tokens: string[] = [];
  const visit = (node: ts.Node, covered: boolean) => {
    const value = covered ? null : textOf(node);
    const hit = value !== null && OURS.test(value);
    if (hit) tokens.push(...(value.match(TOKEN) ?? []).map((t) => t.toLowerCase()));
    // A hit is reported once, at the largest expression that spells it; the
    // unknown parts inside a template are still walked on their own.
    ts.forEachChild(node, (c) => visit(c, (covered || hit) && textOf(c) !== null));
  };
  visit(sf, false);
  const { parseDiagnostics } = sf as ts.SourceFile & { parseDiagnostics?: readonly unknown[] };
  return { tokens, parseErrors: parseDiagnostics?.length ?? 0 };
}

const population = [...Object.keys(ROOTS).flatMap(sourceFiles), ...SINGLE_FILES];
const found = new Map<string, string[]>();
const unparsed: string[] = [];
let parsed = 0;
for (const f of population) {
  const text = fs.readFileSync(path.join(ROOT, f), "utf8");
  // Only a file holding a fragment of a name can spell one; the rest are read, not parsed.
  if (!/acre|chains|meridian/i.test(text)) continue;
  parsed++;
  const r = writtenDomains(f, text);
  if (r.parseErrors > 0) unparsed.push(f);
  if (r.tokens.length > 0) found.set(f, r.tokens);
}

describe("our domains are written in one source file", () => {
  it("reads the whole population, and parses all of it", () => {
    for (const [root, floor] of Object.entries(ROOTS)) {
      expect(population.filter((f) => f.startsWith(`${root}/`)).length, root).toBeGreaterThan(floor);
    }
    expect(parsed).toBeGreaterThan(1000);
    expect(unparsed, "a file the parser could not read is a file this gate did not read").toEqual([]);
    expect(found.get(HOME)?.length ?? 0, "the scanner no longer sees shared/brand.ts itself").toBeGreaterThan(0);
  });

  it("no other shipped file writes one", () => {
    const outside: string[] = [];
    for (const [f, tokens] of found) {
      if (f === HOME) continue;
      for (const t of tokens) if (!(t in (ALLOWED[f] ?? {}))) outside.push(`${f}: ${t}`);
    }
    expect(outside, "import MAIN_DOMAIN, APP_ORIGIN or BRAND_EMAIL from shared/brand.ts (server links: appOrigin())").toEqual([]);
  });

  it("every exception is still in use", () => {
    const stale = Object.entries(ALLOWED).flatMap(([f, ts_]) => Object.keys(ts_).filter((t) => !found.get(f)?.includes(t)).map((t) => `${f}: ${t}`));
    expect(stale, "remove the entry").toEqual([]);
  });
});

describe("the scanner's shapes", () => {
  it.each([
    ["string", `const a = "https://acreos.io/x";`],
    ["single quotes", `const a = 'support@acreos.io';`],
    ["template without holes", "const a = `see acreos.io`;"],
    ["template head", "const a = `https://acreos.io/${x}`;"],
    ["template tail", "const a = `${x}@acreos.io`;"],
    ["string inside a template hole", "const a = `${env || \"https://app.acreos.io\"}/y`;"],
    ["nested template", "const a = `a ${b ? `https://acreos.io/${c}` : ''} d`;"],
    ["JSX text", `const a = <p>Open acreos.io in Safari</p>;`],
    ["JSX attribute", `const a = <a href="https://acreos.io">x</a>;`],
    ["regular expression", `const a = /@acreos\\.io$/;`],
    ["joined with +", `const a = "https://" + "acre" + "os.io";`],
    ["constant in a hole", "const a = `https://acreos.${\"io\"}`;"],
    ["array join", `const a = ["acreos", "io"].join(".");`],
    ["object key", `const a = { "acreos.io": 1 };`],
    ["the new domain", `const a = "https://rangemeridian.com";`],
    ["the second new domain", `const a = "https://rangemeridian.app";`],
    ["an earlier planned domain", `const a = "eightychains.com";`],
    ["the forwarding domain", `const a = "80chains.com";`],
    ["another case", `const a = "https://AcreOS.io";`],
    ["the wrong ending", `const a = "support@acreos.com";`],
  ])("sees %s", (_name, src) => {
    expect(writtenDomains("canary.tsx", src).tokens).toHaveLength(1);
  });

  it.each([
    ["comments", `// https://acreos.io\n/* support@acreos.io */\nconst a = <p>{/* acreos.io */}</p>;`],
    ["the hosting provider's app name", `const a = "https://acreos.fly.dev";`],
    ["the phone app's id", `const a = "com.acreos.app";`],
    ["the renamed phone app's id", `const a = "com.rangemeridian.app";`],
    ["a longer foreign domain", `const a = "acreos.io-example";`],
    ["the constants", "import { APP_ORIGIN } from \"@shared/brand\"; const a = `${APP_ORIGIN}/x`;"],
  ])("passes over %s", (_name, src) => {
    expect(writtenDomains("canary.tsx", src).tokens).toEqual([]);
  });
});
