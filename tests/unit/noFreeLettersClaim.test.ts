/**
 * AcreOS never mails anything free.
 *
 * Founder decisions 2026-10-17 A + B (server/services/mail/mailLane.ts):
 * physical mail goes out on the org's OWN Lob/PostGrid key, or on AcreOS house
 * mail paid ONLY from PURCHASED credits — never a trial, a grant or the
 * monthly pool. The free plan's lifetime allowance of 5 letters
 * (FREE_TIER_LIFETIME_PIECES) is a CEILING on how many pieces a free org may
 * queue; it is not postage AcreOS gives away. Copy that says "your first 5
 * letters mailed free" / "5 letters free" / "pieces are on us" is therefore
 * false.
 *
 * This gate walks the STRING LITERALS and JSX TEXT of an enumerated list of
 * customer-copy roots with the TypeScript compiler API (so a comment that
 * records what was removed is never read as the claim) and fails on any
 * literal that pairs "free" (or "on us", "complimentary", "no charge") with
 * letters / postcards / mail / pieces as something AcreOS gives away. The
 * phrase "free plan" is a plan name, not a gift, and is allowed.
 *
 * POPULATION: COPY_ROOTS below is the enumeration. Each member has a vacuity
 * assertion (it must still yield source files, and the files that held the
 * original false sentence must still yield a mail literal) so a parser or a
 * path that silently stops matching cannot read as clean. The FALSIFICATION
 * block runs the predicate over the old sentences themselves.
 */

import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");

/** Code roots: parsed with the TypeScript compiler (literals + JSX text only). */
const CODE_ROOTS = [
  "client/src",
  "server",
  "shared",
  "acreos",
  "acreos-landing",
  "acreos-onboarding",
] as const;

/** Static copy roots: markdown / html / json / txt, comments stripped, scanned as text. */
const STATIC_ROOTS = ["content", "client/public", "client/index.html"] as const;

/** Files that held the original false sentence — each must still be read. */
const KNOWN_FILES = [
  "client/src/lib/pricing-copy.ts",
  "client/src/pages/pricing.tsx",
  "client/src/components/getting-started-checklist.tsx",
  "server/routes-outreach-mail.ts",
] as const;

const CODE_EXT = /\.(ts|tsx|js|jsx|mjs)$/;
const STATIC_EXT = /\.(md|mdx|html|htm|json|txt)$/;
const SKIP_DIR = new Set(["node_modules", "dist", "build", ".git", "__snapshots__"]);
const IS_TEST = /\.(test|spec)\.[a-z]+$|\.d\.ts$/;

function walk(rel: string, ext: RegExp): string[] {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return [];
  const st = fs.statSync(abs);
  if (st.isFile()) return ext.test(rel) && !IS_TEST.test(rel) ? [rel] : [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    if (SKIP_DIR.has(entry.name)) continue;
    const child = path.posix.join(rel, entry.name);
    if (entry.isDirectory()) out.push(...walk(child, ext));
    else if (ext.test(entry.name) && !IS_TEST.test(entry.name)) out.push(child);
  }
  return out;
}

// ── the predicate ───────────────────────────────────────────────────────────

const NOUN = "(?:letters?|postcards?|mail(?:ers?|ed|ing)?|pieces?|sends?|samples?)";
/** "free first 5 letters", "free letters", "free mail" */
const FREE_BEFORE = new RegExp(`\\bfree\\s+(?:first\\s+)?(?:(?:\\d+|#|five|few)\\s+)?${NOUN}\\b`);
/** "letters free", "5 letters mailed free", "pieces are on us", "mail at no charge" */
const FREE_AFTER = new RegExp(
  `\\b${NOUN}\\b[^.!?;:]{0,25}?\\b(?:free|on us|complimentary|at no (?:cost|charge)|no charge|for nothing)\\b(?!\\s+(?:plan|tier|account|data|sources?|trial))`,
);

/** True when `text` offers letters / postcards / mail as free or on-us. */
export function claimsFreeMail(text: string): boolean {
  const t = text.toLowerCase().replace(/\s+/g, " ");
  return FREE_BEFORE.test(t) || FREE_AFTER.test(t);
}

// ── literal extraction (parse, never scan comments) ─────────────────────────

/** The text a literal-ish expression contributes; `#` stands for an interpolation. */
function literalText(node: ts.Node): string | null {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map((s) => "#" + s.literal.text).join("");
  }
  if (ts.isParenthesizedExpression(node)) return literalText(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const l = literalText(node.left);
    const r = literalText(node.right);
    if (l === null && r === null) return null;
    return (l ?? "#") + (r ?? "#");
  }
  return null;
}

export function extractCodeLiterals(fileName: string, source: string): string[] {
  const kind = /\.(tsx|jsx)$/.test(fileName) ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, false, kind);
  const out: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) {
      out.push(node.text);
      return;
    }
    const text = literalText(node);
    if (text !== null) {
      out.push(text);
      // A `+` chain / template is one literal; its inner expressions may hold
      // more, but only template spans can nest real code — descend into those.
      if (ts.isTemplateExpression(node)) node.templateSpans.forEach((s) => visit(s.expression));
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

export function stripStaticComments(src: string): string {
  // Strip until stable: one pass can leave a fresh "<!--" behind when comment
  // markers are nested ("<!<!---->-->"), which would let a claim hide in the
  // reassembled comment.
  let prev: string;
  let out = src;
  do {
    prev = out;
    out = out.replace(/<!--[\s\S]*?-->/g, "");
  } while (out !== prev);
  return out;
}

function claimsInCodeFile(rel: string): string[] {
  const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
  return extractCodeLiterals(rel, src).filter(claimsFreeMail);
}

function claimsInStaticFile(rel: string): string[] {
  const src = stripStaticComments(fs.readFileSync(path.join(ROOT, rel), "utf8"));
  return src
    .split(/\n+/)
    .filter(claimsFreeMail);
}

// ── tests ───────────────────────────────────────────────────────────────────

describe("no customer copy offers mail as free (founder decisions 2026-10-17 A + B)", () => {
  for (const root of CODE_ROOTS) {
    it(`code root ${root}: yields source files and contains no free-mail literal`, () => {
      const files = walk(root, CODE_EXT);
      expect(files.length, `${root} yielded no source files — the path or extension predicate went blind`).toBeGreaterThan(0);
      const offenders = files.flatMap((f) => claimsInCodeFile(f).map((l) => `${f}: ${l.slice(0, 140)}`));
      expect(offenders, `Customer copy must not call mail free — AcreOS mails nothing free:\n${offenders.join("\n")}`).toEqual([]);
    });
  }

  for (const root of STATIC_ROOTS) {
    it(`static root ${root}: yields files and contains no free-mail line`, () => {
      const files = walk(root, STATIC_EXT);
      expect(files.length, `${root} yielded no static copy files`).toBeGreaterThan(0);
      const offenders = files.flatMap((f) => claimsInStaticFile(f).map((l) => `${f}: ${l.trim().slice(0, 140)}`));
      expect(offenders, `Static copy must not call mail free:\n${offenders.join("\n")}`).toEqual([]);
    });
  }

  for (const rel of KNOWN_FILES) {
    it(`vacuity: ${rel} is parsed and still yields mail literals`, () => {
      const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
      const literals = extractCodeLiterals(rel, src);
      expect(literals.length).toBeGreaterThan(10);
      expect(
        literals.some((l) => /\b(letters?|postcards?|mail)\b/i.test(l)),
        `${rel} no longer yields a literal that mentions mail — the extractor stopped reading it`,
      ).toBe(true);
    });
  }

  it("every known file lives under an enumerated code root", () => {
    for (const rel of KNOWN_FILES) {
      const roots: readonly string[] = CODE_ROOTS;
      const known: string = rel;
      expect(roots.some((r) => known === r || known.startsWith(r + "/")), rel).toBe(true);
    }
  });
});

describe("the predicate itself (falsification)", () => {
  const FALSE_CLAIMS = [
    "Your first 5 letters mailed free",
    "5 letters free",
    "Your 5 free letters are in the mail. Upgrade to keep reaching sellers",
    "Your first 5 pieces are on us.",
    "Send your first letters — free",
    "Free first 5 postcards",
    "Get 5 free mailers",
    "Direct mail at no charge",
    "Your first # free letters are in the mail",
  ];
  for (const claim of FALSE_CLAIMS) {
    it(`flags: ${claim}`, () => expect(claimsFreeMail(claim)).toBe(true));
  }

  const TRUE_COPY = [
    "Mail your first 5 letters — on your own Lob or PostGrid account, or with purchased mail credits",
    "The free plan includes 5 letters total — mailed on your own Lob or PostGrid account, or with purchased credits",
    "6 free data sources",
    "Up to 5 letters on the free plan",
    "Free-text overrides the template.",
  ];
  for (const copy of TRUE_COPY) {
    it(`passes: ${copy}`, () => expect(claimsFreeMail(copy)).toBe(false));
  }

  it("reads a claim split across a string concatenation and a template, not a comment", () => {
    const src = [
      "// Your first 5 letters mailed free  <- the removed sentence, recorded in a comment",
      "/* 5 letters free */",
      'const a = "Your 5 free " + "letters are in the mail";',
      "const b = `Your first ${n} pieces are on us`;",
      'const c = "Mail your first 5 letters on your own account";',
    ].join("\n");
    const hits = extractCodeLiterals("x.ts", src).filter(claimsFreeMail);
    expect(hits).toEqual(["Your 5 free letters are in the mail", "Your first # pieces are on us"]);
  });

  it("strips nested HTML comment markers completely", () => {
    expect(stripStaticComments("a <!<!-- x -->-- 5 letters free --> b")).not.toContain("<!--");
    expect(stripStaticComments("keep <!-- gone --> this")).toBe("keep  this");
  });

  it("reads JSX text and attributes", () => {
    const src = 'export const X = () => (<p title="5 letters free">Your first 5 letters mailed free</p>);';
    expect(extractCodeLiterals("x.tsx", src).filter(claimsFreeMail).length).toBe(2);
  });
});
