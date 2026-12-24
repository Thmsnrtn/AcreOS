/**
 * Founder ruling 2026-12-17C G2-1 (ToS §17, option A; founder item FI-2,
 * launch checklist §6): the Terms describe the signing tools as a TOOL, not a
 * guarantee. §17 keeps the E-SIGN consent to electronic communications, drops
 * "electronic signatures executed through the Service have the same legal
 * effect as handwritten signatures", and says the customer owns valid
 * execution and recording in their state. The L-5 marketing card is conformed
 * to describe the tool.
 *
 * What this pins:
 *  1. §17 of BOTH copies of the Terms (the served asset the /terms page
 *     renders, and the docs/ copy) says "tool, not a guarantee" and puts valid
 *     execution and recording on the customer, and the two copies of §17 say
 *     the same thing;
 *  2. no legal-effect guarantee appears on any served legal document or any
 *     public marketing surface: the population is every served legal asset,
 *     every landing-page module (string literals, read by the TypeScript
 *     parser so a comment recording the removal is not a claim) and the
 *     public changelog — enumerated, with a floor, so a new surface is read
 *     without being listed.
 *
 *  3. the SIGNER's consent sentence in the signing ceremony carries no
 *     legal-effect guarantee either (desk cure brief 2026-12-17, the same
 *     FI-2 exposure as §17). It was first scoped out here as "the signer's
 *     attestation of intent"; but the sentence RangeMeridian wrote for the signer
 *     to tick said the signature "has the same legal effect as a handwritten
 *     signature" — RangeMeridian's words, shown on RangeMeridian's ceremony, recorded on
 *     every signature. It is now ONE shared constant (SIGNER_CONSENT_TEXT)
 *     that the capture component renders and every signature writer records,
 *     so what a signer saw and what the record says cannot drift apart. The
 *     population is every createSignature caller (derived, with a floor) and
 *     every SignatureCapture usage, and the whole client/server/shared tree
 *     is read for the guarantee sentence.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { SIGNER_CONSENT_TEXT } from "../../shared/esign/signerConsent";

// This gate walks the client tree for signing surfaces: a repo-wide sweep.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

/** The legal-effect guarantee, in any wording we have seen or can foresee. */
const GUARANTEE = [
  /same\s+legal\s+effect/i,
  /legally\s+(?:binding|valid|enforceable)\s+(?:in\s+(?:all|every)\s+(?:50\s+)?states?|everywhere)/i,
  /(?:satisfies|meets)\s+(?:all\s+)?(?:E-?SIGN\s+)?§?\s*101\(c\)/i,
  /guarantee[sd]?\s+(?:that\s+)?(?:the\s+)?(?:document|signature|contract)s?\s+(?:is|are|will\s+be)\s+(?:valid|enforceable|binding|recordable)/i,
];

function htmlText(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/&sect;/g, "§").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
}

/** §17's body text from the served asset: from its <h2> to the next <h2>. */
function servedSection17(): string {
  const html = read("client/src/legal/terms-of-service.html");
  const start = html.search(/<h2[^>]*>\s*17\./);
  expect(start, "§17 heading not found in the served Terms").toBeGreaterThan(-1);
  const rest = html.slice(start);
  const end = rest.slice(1).search(/<h2[^>]*>/);
  const body = end === -1 ? rest : rest.slice(0, end + 1);
  return htmlText(body.replace(/<h2[^>]*>[\s\S]*?<\/h2>/, ""));
}

/** §17's body text from docs/legal/terms-of-service.md. */
function docsSection17(): string {
  const md = read("docs/legal/terms-of-service.md");
  const m = md.match(/^## 17\.[^\n]*\n([\s\S]*?)(?=^---\s*$|^## )/m);
  expect(m, "§17 not found in docs/legal/terms-of-service.md").not.toBeNull();
  return m![1].replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
}

function tsxLiterals(rel: string): string[] {
  const kind = rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(rel, read(rel), ts.ScriptTarget.Latest, true, kind);
  const out: string[] = [];
  sf.forEachChild(function walk(n): void {
    if (ts.isStringLiteralLike(n)) out.push(n.text);
    else if (ts.isTemplateExpression(n)) {
      out.push(n.head.text);
      for (const s of n.templateSpans) out.push(s.literal.text);
    } else if (ts.isJsxText(n)) out.push(n.text);
    ts.forEachChild(n, walk);
  });
  return out;
}

function walk(dir: string, ext: RegExp): string[] {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return [];
  return fs.readdirSync(abs, { withFileTypes: true }).flatMap((d) => {
    const rel = path.join(dir, d.name);
    if (d.isDirectory()) return walk(rel, ext);
    return ext.test(d.name) && !/\.test\./.test(d.name) ? [rel] : [];
  });
}

describe("ToS §17: the signing tools are a tool, not a guarantee", () => {
  for (const [label, get] of [["served asset", servedSection17], ["docs copy", docsSection17]] as const) {
    it(`${label}: keeps the E-SIGN consent, says tool-not-guarantee, puts execution and recording on the customer`, () => {
      const s17 = get();
      expect(s17).toMatch(/consent to receive electronic communications/i);
      expect(s17).toMatch(/a tool, not a guarantee/i);
      expect(s17).toMatch(/You are responsible for the valid execution and recording of your documents in your state/i);
      expect(s17).toMatch(/does not warrant/i);
      for (const g of GUARANTEE) expect(s17, `${label} §17 still carries ${g}`).not.toMatch(g);
    });
  }

  it("the served §17 and the docs §17 say the same thing", () => {
    const norm = (t: string) => t.replace(/[‘’']/g, "'").replace(/\s+/g, " ").trim();
    expect(norm(servedSection17())).toBe(norm(docsSection17()));
  });
});

describe("no legal-effect guarantee on any served legal document or public marketing surface", () => {
  const LEGAL_ASSETS = walk("client/src/legal", /\.html$/);
  const LANDING = walk("client/src/pages/landing", /\.tsx?$/);
  const PUBLIC_JSON = ["client/public/customer-changelog.json"];

  it("population: every served legal asset, every landing module, the public changelog", () => {
    expect(LEGAL_ASSETS).toContain(path.join("client/src/legal", "terms-of-service.html"));
    expect(LEGAL_ASSETS.length).toBeGreaterThanOrEqual(2);
    expect(LANDING).toContain(path.join("client/src/pages/landing", "Features.tsx"));
    expect(LANDING.length).toBeGreaterThanOrEqual(5);
  });

  it("finds none", () => {
    const findings: string[] = [];
    let units = 0;
    for (const f of LEGAL_ASSETS) {
      units++;
      const t = htmlText(read(f));
      for (const g of GUARANTEE) if (g.test(t)) findings.push(`${f}: ${g}`);
    }
    for (const f of LANDING) {
      const lits = tsxLiterals(f);
      units += lits.length;
      for (const l of lits) for (const g of GUARANTEE) if (g.test(l)) findings.push(`${f}: "${l.slice(0, 80)}"`);
    }
    for (const f of PUBLIC_JSON) {
      units++;
      const t = read(f);
      for (const g of GUARANTEE) if (g.test(t)) findings.push(`${f}: ${g}`);
    }
    expect(units, "units read (vacuity)").toBeGreaterThan(100);
    expect(findings).toEqual([]);
  });

  it("the L-5 card describes the signing tool, claims no escrow, and carries no guarantee", () => {
    const lits = tsxLiterals("client/src/pages/landing/Features.tsx");
    expect(lits).toContain("Document signing");
    expect(lits.filter((l) => /escrow/i.test(l))).toEqual([]);
    const card = lits.find((l) => /Prepare contracts for signature/.test(l));
    expect(card).toMatch(/not a guarantee/i);
  });

  it("canary: each guarantee pattern catches the sentence it was written for", () => {
    const old = "Electronic signatures executed through the Service have the same legal effect as handwritten signatures. The E-SIGN consent flow within the signing surface satisfies §101(c) disclosure requirements.";
    expect(GUARANTEE[0].test(old)).toBe(true);
    expect(GUARANTEE[2].test(old)).toBe(true);
    expect(GUARANTEE[1].test("Signatures are legally binding in all 50 states.")).toBe(true);
    expect(GUARANTEE[3].test("We guarantee the document is valid.")).toBe(true);
  });
});

describe("the signer's consent sentence carries no legal-effect guarantee", () => {
  /** The ceremony's own shape: a signer "agreeing" the signature is binding is RangeMeridian's claim too. */
  const SIGNING_GUARANTEE = [...GUARANTEE, /legally\s+binding/i, /handwritten\s+signature/i];
  /**
   * The guarantee as it is phrased to a signer, in any rendered string — a
   * literal, a template, or JSX text. "Legally binding" is not banned outright:
   * the Terms page calls itself a legally binding agreement, and the autopilot
   * hard-stop names legally binding acts. What is banned is warranting a
   * SIGNATURE's legal effect, and the handwritten-equivalence claim in any form.
   */
  const SIGNER_FACING_GUARANTEE = [
    ...GUARANTEE,
    /same\s+(?:legal\s+)?effect\s+as\s+(?:a\s+|an?\s+)?(?:handwritten|wet|ink|pen)/i,
    /signatures?\s+(?:is|are|will\s+be|becomes?)\s+(?:legally\s+)?(?:binding|enforceable|valid)/i,
    /legally\s+binding\s+(?:e-?|electronic\s+)?signature/i,
  ];

  const sourceFile = (rel: string) => {
    const kind = rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    return ts.createSourceFile(rel, read(rel), ts.ScriptTarget.Latest, true, kind);
  };
  const visit = (sf: ts.SourceFile, fn: (n: ts.Node) => void) => {
    sf.forEachChild(function w(n): void {
      fn(n);
      ts.forEachChild(n, w);
    });
  };
  /** An expression that is the canonical constant, or `<a non-literal> || SIGNER_CONSENT_TEXT`. */
  const isCanonical = (e: ts.Expression | undefined): boolean =>
    !!e &&
    ((ts.isIdentifier(e) && e.text === "SIGNER_CONSENT_TEXT") ||
      (ts.isBinaryExpression(e) &&
        (e.operatorToken.kind === ts.SyntaxKind.BarBarToken || e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) &&
        // A literal on the left always wins, so the constant would never be read.
        !ts.isStringLiteralLike(e.left) &&
        !ts.isTemplateExpression(e.left) &&
        ts.isIdentifier(e.right) &&
        e.right.text === "SIGNER_CONSENT_TEXT"));

  const SERVER = walk("server", /\.ts$/);
  const CLIENT = walk("client/src", /\.tsx?$/);
  const SHARED = walk("shared", /\.ts$/);

  it("the canonical sentence itself promises nothing about legal effect", () => {
    expect(SIGNER_CONSENT_TEXT).toMatch(/sign this document electronically/);
    for (const g of SIGNING_GUARANTEE) expect(SIGNER_CONSENT_TEXT, `${g}`).not.toMatch(g);
  });

  it("every signature writer records the canonical sentence (population: every createSignature caller)", () => {
    const writers: string[] = [];
    const bad: string[] = [];
    for (const f of SERVER) {
      if (!read(f).includes("createSignature(")) continue;
      visit(sourceFile(f), (n) => {
        if (!ts.isCallExpression(n)) return;
        const callee = n.expression;
        if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "createSignature") return;
        writers.push(f);
        const arg = n.arguments[0];
        const prop =
          arg && ts.isObjectLiteralExpression(arg)
            ? arg.properties.find((p) => p.name && ts.isIdentifier(p.name) && p.name.text === "consentText")
            : undefined;
        const init = prop && ts.isPropertyAssignment(prop) ? prop.initializer : undefined;
        if (!isCanonical(init)) bad.push(`${f}: consentText is ${init ? init.getText() : "missing"}`);
      });
    }
    expect(writers.sort()).toEqual(["server/routes-doc-system.ts", "server/routes-public-sign.ts"]);
    expect(bad).toEqual([]);
  });

  it("the only insert into signatures is the storage method those writers call", () => {
    const inserts = [...SERVER, ...SHARED].filter((f) => /\.insert\(\s*(?:schema\.)?signatures\s*\)/.test(read(f)));
    expect(inserts).toEqual([path.join("server/storage", "documentsRepo.ts")]);
  });

  it("the capture component shows the canonical sentence, and no usage overrides it with other words", () => {
    const sf = sourceFile("client/src/components/signature-capture.tsx");
    let defaultIsCanonical = false;
    visit(sf, (n) => {
      if (ts.isBindingElement(n) && n.name.getText() === "consentText") defaultIsCanonical = isCanonical(n.initializer as ts.Expression);
    });
    expect(defaultIsCanonical, "SignatureCapture's consentText default is not SIGNER_CONSENT_TEXT").toBe(true);

    const usages: string[] = [];
    const overrides: string[] = [];
    for (const f of CLIENT) {
      if (!read(f).includes("<SignatureCapture")) continue;
      visit(sourceFile(f), (n) => {
        if (!(ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n))) return;
        if (n.tagName.getText() !== "SignatureCapture") return;
        usages.push(f);
        for (const a of n.attributes.properties) {
          if (!ts.isJsxAttribute(a) || a.name.getText() !== "consentText") continue;
          const v = a.initializer && ts.isJsxExpression(a.initializer) ? a.initializer.expression : undefined;
          if (!isCanonical(v)) overrides.push(`${f}: consentText=${a.initializer?.getText() ?? "(empty)"}`);
        }
      });
    }
    expect(usages, "no <SignatureCapture> usage found (vacuity)").toContain(path.join("client/src/pages", "sign-document.tsx"));
    expect(overrides).toEqual([]);
  });

  it("no source string anywhere in client, server or shared carries the old guarantee sentence", () => {
    // The Terms version history must quote what it removed, as a record.
    const RECORDS_OF_REMOVAL = new Set([path.join("client/src/pages", "terms-history.tsx")]);
    const files = [...CLIENT, ...SERVER, ...SHARED].filter((f) => !RECORDS_OF_REMOVAL.has(f));
    expect(files.length, "population floor").toBeGreaterThan(1500);
    const findings: string[] = [];
    for (const f of files) {
      if (!/effect|handwritten|binding|enforceable|valid/i.test(read(f))) continue;
      for (const raw of tsxLiterals(f)) {
        const l = raw.replace(/\s+/g, " ");
        if (SIGNER_FACING_GUARANTEE.some((g) => g.test(l))) findings.push(`${f}: "${l.trim().slice(0, 90)}"`);
      }
    }
    expect(findings).toEqual([]);
    // The patterns bite on every phrasing this repo has actually shipped.
    for (const shipped of [
      "I agree that this electronic signature is legally binding and has the same legal effect as a handwritten signature.",
      "I agree that this electronic signature is legally binding.",
      "agree this electronic signature is legally binding and has the same effect as a handwritten one.",
    ]) expect(SIGNER_FACING_GUARANTEE.some((g) => g.test(shipped)), shipped).toBe(true);
    // ...and not on the two legitimate uses of the words.
    for (const benign of ["This is a legally binding agreement. Please read it carefully before using RangeMeridian.", "legally binding act — legal signing is founder-only forever"])
      expect(SIGNER_FACING_GUARANTEE.some((g) => g.test(benign)), benign).toBe(false);
    // The removal record is still read: it must quote the sentence, or the exemption is stale.
    expect(tsxLiterals("client/src/pages/terms-history.tsx").some((l) => GUARANTEE[0].test(l))).toBe(true);
  });
});
