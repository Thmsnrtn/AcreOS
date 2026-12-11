/**
 * Every email-matching expression in production code is linear, and the three
 * unanchored email scans that were not are replaced by one linear scanner
 * that returns exactly what they returned.
 *
 * The logger redactor, the console masking interceptor and the ⌘K entity
 * detector scanned free text with `[local]+@[domain]+\.[a-z]{2,}`. Unanchored,
 * that backtracks: time grows with the square of a run of domain characters
 * (the masking variant, with no leading `\b`, even on a run with no "@" in
 * it), and the redactors run on every log line. `findEmailSpans`
 * (shared/security/emailSpans.ts) now does all three.
 *
 *   1. Differential fuzz of `findEmailSpans` / `replaceEmailSpans` against the
 *      three ORIGINAL expressions, kept here as oracles.
 *   2. The three adopting sites are linear on the inputs that were quadratic,
 *      and still redact / detect what they did.
 *   3. POPULATION, by meaning rather than spelling: every regular expression
 *      in production source (literals and `new RegExp("…")` with a literal
 *      pattern, found by the TypeScript parser, so comments are never read)
 *      that accepts an email address and rejects plain prose is run against
 *      a battery of adversarial shapes and must stay fast. A new email
 *      expression is held to this however it is written: `[.]` for `\.`, a
 *      different character class, an anchored validator. Floors on files,
 *      expressions and email expressions; canaries for the parser and for
 *      the timing classifier.
 *
 * Supersedes the spelling-level guard in emailShapeIsLinear.test.ts (which
 * stays: it pins the four isEmailShape adoptions).
 */
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { findEmailSpans, replaceEmailSpans } from "../../shared/security/emailSpans";
import { redactPII } from "../../server/utils/logger";
import { maskString } from "../../server/middleware/piiMasking";
import { detectEntity } from "../../shared/cmdkMatcher";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

// The original expressions, verbatim, as oracles.
const LOGGER_ORIGINAL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const MASKING_ORIGINAL = /[a-zA-Z0-9._%+\-]+@([a-zA-Z0-9.\-]+\.[a-zA-Z]{2,})/g;
const CMDK_ORIGINAL = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/i;
// The expression emailShapeIsLinear.test.ts retired, for the classifier canary.
const SHAPE_ORIGINAL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function rng(seed: number) {
  let s = seed >>> 0;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
}

const viaSpans = {
  logger: (s: string) => replaceEmailSpans(s, { wordBoundaries: true }, () => "[R]"),
  masking: (s: string) =>
    replaceEmailSpans(s, { wordBoundaries: false }, (sp) => `***@${s.slice(sp.at + 1, sp.end)}`),
  cmdk: (s: string) => {
    const [first] = findEmailSpans(s, { wordBoundaries: true, first: true });
    return first ? s.slice(first.start, first.end) : null;
  },
};
const viaOriginal = {
  logger: (s: string) => s.replace(LOGGER_ORIGINAL, "[R]"),
  masking: (s: string) => s.replace(MASKING_ORIGINAL, (_m, domain: string) => `***@${domain}`),
  cmdk: (s: string) => s.match(CMDK_ORIGINAL)?.[0] ?? null,
};

describe("findEmailSpans returns exactly what the original scans returned", () => {
  const cases = [
    "ada@example.com", "write to ada@example.com today", "a.b+c%d@sub.example.co.uk!", "x@y.z", "x@y.zz",
    "x@y.zz9", "x@y.zz_", "x@y.zz-", "x@y.zz.", "x@y.c0m.org", ".x@y.zz", "_x@y.zz", "-x@y.zz", "x@.zz",
    "x@-.zz", "x@y..zz", "a@b@c.de", "a@b.de@c.fg", "a@b.dea@c.fg", "a@b.de a@c.fg", "é@b.de", "aé@b.de",
    "a@b.déf", "mailto:ada@example.com", "<ada@example.com>", "ada@example.com.", "ada@EXAMPLE.COM",
    "ADA@example.Com", "1@2.ab", "a@b.cd.e", "a@b.cd.e1", "", "@", "a@", "@b.cd", "%@b.cd", "+@b.cd",
  ];
  it.each(Object.keys(viaSpans) as Array<keyof typeof viaSpans>)("%s dialect, hand-picked", (k) => {
    for (const s of cases) expect(viaSpans[k](s), JSON.stringify(s)).toEqual(viaOriginal[k](s));
  });

  it.each(Object.keys(viaSpans) as Array<keyof typeof viaSpans>)("%s dialect, 60k random strings", (k) => {
    const alphabet = "aZb0_.%+-@ !é.@aa";
    const rand = rng(k.length * 7919);
    for (let t = 0; t < 60_000; t++) {
      const len = 1 + Math.floor(rand() * 24);
      let s = "";
      for (let i = 0; i < len; i++) s += alphabet[Math.floor(rand() * alphabet.length)];
      expect(viaSpans[k](s), JSON.stringify(s)).toEqual(viaOriginal[k](s));
    }
  });
});

// ── the adversarial battery ─────────────────────────────────────────────────
// Shapes that drive backtracking email expressions: long runs of local- or
// domain-ish characters that fail late, at-sign runs, dot runs, dotted
// domains. `n` is ~half the input length.
const BATTERY: Array<[string, (n: number) => string]> = [
  ["dotted domain failing late", (n) => "a@" + "a.".repeat(n) + "@"],
  ["dotted domain, digit end", (n) => "a@a" + ".a".repeat(n) + "1"],
  ["dotted domain, underscore end", (n) => "a@a" + ".a".repeat(n) + "_"],
  ["dot run after at", (n) => "a@" + ".".repeat(2 * n) + " "],
  ["letters after at, no dot", (n) => "a@" + "a".repeat(2 * n)],
  ["letters then digit tld", (n) => "a@a." + "a".repeat(2 * n) + "1"],
  ["local run, no at", (n) => "a".repeat(2 * n)],
  ["dotted local run, no at", (n) => "a.".repeat(n)],
  ["hyphen run then at", (n) => "-".repeat(2 * n) + "@"],
  ["at-sign run", (n) => "@".repeat(2 * n)],
  ["alternating a@", (n) => "a@".repeat(n)],
  ["repeated a@a.", (n) => "a@a.".repeat(Math.ceil(n / 2))],
  ["spaced run then at", (n) => "a" + " ".repeat(2 * n) + "@"],
];

const SMALL = 1_000;
// Inputs of ~40k characters. At 10_000 (~20k characters) the retired ⌘K
// expression measured 185–205 ms on one machine (2026-12-10) — straddling
// the ceiling, so the canary flagged it on some runs and not others, and
// failed 2 of 3 isolated runs there. At 20_000 the same expression measures
// ~750–900 ms while a linear one stays under a couple of milliseconds: the
// verdict no longer depends on which machine runs it.
const LARGE = 20_000;
const CEILING_MS = 200;

function run(re: RegExp, s: string): void {
  if (re.global) {
    re.lastIndex = 0;
    s.replace(re, "");
  } else {
    re.lastIndex = 0;
    re.test(s);
  }
}

function timed(fn: () => void): number {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}

/**
 * The fastest of `runs` timings. Noise (a GC pause, a busy CI runner) only
 * ever makes a run SLOWER, so the minimum is the honest measure of what the
 * expression costs: a linear expression is not called slow because one run
 * was interrupted.
 */
function bestOf(fn: () => void, runs = 3): number {
  let best = Infinity;
  for (let i = 0; i < runs; i++) best = Math.min(best, timed(fn));
  return best;
}

/** Over `limit`, confirmed: one run first, then best-of-3 only when it looked slow. */
function slowerThan(fn: () => void, limit: number): boolean {
  return timed(fn) > limit && bestOf(fn) > limit;
}

/** The first battery shape the expression is slow on, or null. */
function slowShape(re: RegExp): string | null {
  for (const [name, make] of BATTERY) {
    // A small probe first, so a worse-than-quadratic expression is caught
    // without running it on the large input.
    if (slowerThan(() => run(re, make(SMALL)), CEILING_MS / 4)) return name;
    if (slowerThan(() => run(re, make(LARGE)), CEILING_MS)) return name;
  }
  return null;
}

describe("the three adopting sites are linear and unchanged in behaviour", () => {
  it("the classifier flags all four retired expressions (canary)", () => {
    for (const re of [LOGGER_ORIGINAL, MASKING_ORIGINAL, CMDK_ORIGINAL, SHAPE_ORIGINAL]) {
      expect(slowShape(new RegExp(re.source, re.flags)), String(re)).not.toBeNull();
    }
  });

  it.each(BATTERY)("redactPII, maskString and detectEntity stay fast on %s", (_name, make) => {
    const s = make(LARGE * 4);
    expect(bestOf(() => redactPII(s))).toBeLessThan(CEILING_MS);
    expect(bestOf(() => maskString(s))).toBeLessThan(CEILING_MS);
    expect(bestOf(() => detectEntity(s))).toBeLessThan(CEILING_MS);
  });

  it("still redact and detect", () => {
    expect(redactPII("from ada@example.com re: x")).toBe("from [redacted-email] re: x");
    expect(maskString("from ada@example.com re: x")).toBe("from ***@example.com re: x");
    expect(detectEntity("  Ada@Example.com ")).toEqual({ kind: "email", value: "ada@example.com" });
    expect(detectEntity("ada at example dot com")).toBeNull();
  });
});

// ── population ──────────────────────────────────────────────────────────────

const ROOT = path.resolve(__dirname, "../..");
const SCAN_DIRS = ["server", "shared", "client/src"];
// Measured 2026-12-09: 3,105 files, 2,978 expressions, 266 of them email
// expressions by the predicate below (it is deliberately wide: anything that
// takes an address and refuses prose, "contains an @" checks included).
// Floors sit below so ordinary churn passes and a broken walk or parser does not.
const FILE_FLOOR = 2_500;
const EXPRESSION_FLOOR = 2_400;
const EMAIL_EXPRESSION_FLOOR = 200;

const EMAILS = ["ada@example.com", "a.b+c@sub.example.co", "x_y@d-e.org"];
const PROSE = ["not an email", "hello world", "a b c"];

/** Accepts an email address and rejects plain prose: an email expression. */
function isEmailExpression(re: RegExp): boolean {
  const probe = new RegExp(re.source, re.flags.replace(/[gy]/g, ""));
  return EMAILS.some((e) => probe.test(e)) && PROSE.every((p) => !probe.test(p));
}

interface Found {
  file: string;
  re: RegExp;
}

function walk(dir: string, out: string[]) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name.startsWith(".")) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) out.push(p);
  }
}

/** Every regex the parser sees in `src`: literals, and RegExp(…) with a literal pattern. */
function expressionsIn(file: string, src: string, unparsed: string[]): RegExp[] {
  const sf = ts.createSourceFile(
    file, src, ts.ScriptTarget.Latest, false, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: RegExp[] = [];
  const add = (source: string, flags: string, where: string) => {
    try {
      found.push(new RegExp(source, flags));
    } catch {
      // Counted, never skipped: an expression we cannot build is one we did not read.
      unparsed.push(where);
    }
  };
  const visit = (node: ts.Node) => {
    if (node.kind === ts.SyntaxKind.RegularExpressionLiteral) {
      const text = (node as ts.RegularExpressionLiteral).text;
      const slash = text.lastIndexOf("/");
      add(text.slice(1, slash), text.slice(slash + 1), `${file}: ${text.slice(0, 60)}`);
    } else if (
      (ts.isNewExpression(node) || ts.isCallExpression(node)) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "RegExp" &&
      node.arguments?.length &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      const flags = node.arguments[1] && ts.isStringLiteralLike(node.arguments[1]) ? node.arguments[1].text : "";
      add(node.arguments[0].text, flags, `${file}: RegExp(${node.arguments[0].text.slice(0, 60)})`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

describe("every email expression in production source is linear", () => {
  it("the parser reads code, not comments, and both literal forms (canary)", () => {
    const unparsed: string[] = [];
    const src = [
      "// was /[a-z]+@[a-z]+\\.[a-z]{2,}/g",
      "/* also /x@y/ */",
      "const A = /[a-z]+@[a-z]+[.][a-z]{2,}/g;",
      'const B = new RegExp("[a-z]+@[a-z]+\\\\.[a-z]{2,}", "i");',
      'const C = RegExp("q@r");',
      "const D = cond ? x! / n : /s@t/;",
    ].join("\n");
    const res = expressionsIn("fixture.ts", src, unparsed).map(String);
    expect(res).toEqual(["/[a-z]+@[a-z]+[.][a-z]{2,}/g", "/[a-z]+@[a-z]+\\.[a-z]{2,}/i", "/q@r/", "/s@t/"]);
    expect(unparsed).toEqual([]);
  });

  it("the email predicate is about meaning, not spelling (canary)", () => {
    expect(isEmailExpression(/[a-z]+@[a-z]+[.][a-z]{2,}/g)).toBe(true);
    expect(isEmailExpression(/^\S+@\S+$/)).toBe(true);
    expect(isEmailExpression(/[a-z]/)).toBe(false);
    expect(isEmailExpression(/^\d+$/)).toBe(false);
  });

  it("none is slow on the battery, over floors of files and expressions", () => {
    const files: string[] = [];
    for (const d of SCAN_DIRS) walk(path.join(ROOT, d), files);
    expect(files.length).toBeGreaterThanOrEqual(FILE_FLOOR);

    const unparsed: string[] = [];
    const all: Found[] = [];
    for (const f of files) {
      const rel = path.relative(ROOT, f);
      for (const re of expressionsIn(rel, fs.readFileSync(f, "utf-8"), unparsed)) all.push({ file: rel, re });
    }
    expect(all.length).toBeGreaterThanOrEqual(EXPRESSION_FLOOR);

    const email = all.filter((x) => isEmailExpression(x.re));
    expect(email.length).toBeGreaterThanOrEqual(EMAIL_EXPRESSION_FLOOR);

    const slow = email
      .map((x) => ({ x, shape: slowShape(x.re) }))
      .filter((r) => r.shape !== null)
      .map((r) => `${r.x.file}: ${String(r.x.re).slice(0, 80)} — slow on "${r.shape}"`);
    expect(slow).toEqual([]);
    // Unbuildable patterns (a flag this Node lacks, say) are listed, not hidden.
    expect(unparsed).toEqual([]);
  });

  it.each([
    ["server/utils/logger.ts", /\breplaceEmailSpans\(/],
    ["server/middleware/piiMasking.ts", /\breplaceEmailSpans\(/],
    ["shared/cmdkMatcher.ts", /\bfindEmailSpans\(/],
  ])("%s scans emails with the linear scanner", (site, call) => {
    const src = fs.readFileSync(path.join(ROOT, site), "utf-8");
    const sf = ts.createSourceFile(site, src, ts.ScriptTarget.Latest, false);
    // Re-print without comments so a comment naming the call cannot satisfy it.
    const code = ts.createPrinter({ removeComments: true }).printFile(sf);
    expect(code).toMatch(call);
  });
});
