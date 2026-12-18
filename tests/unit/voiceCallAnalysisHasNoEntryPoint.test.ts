/**
 * PIN: the voice call-analysis chain has no production entry point.
 *
 * DECIDED — founder ruling 2026-12-17B item 5 (#1043): PINNED as
 * deliberately unwired. Do not delete it, do not wire it. (Before the
 * ruling this was an open decision: desk ruling 2026-12-10, carried to the
 * founder.) In
 * server/services/voiceCallAI.ts, `processCallComplete` is the only entry to
 * the call-analysis pipeline: summary, action items, extracted data, coaching
 * insights and the seller-signal write to Pax memory. Nothing calls it. A
 * recorded call is transcribed (the Twilio recording webhook calls
 * `transcribeCall`) and is never analysed. Two further methods,
 * `applyCRMUpdates` and `getCoachingMetrics`, have no caller at all.
 *
 * The founder declined both ways out:
 *   - WIRE it: a recorded call would then spend metered LLM calls;
 *   - DELETE the chain: it would remove the only implementation of the
 *     capability.
 * Reversing either half is a new founder decision. Whoever carries it out
 * REWRITES this pin in the same PR. Until then, this test fails if any
 * production code starts reaching the chain (an accidental wiring is exactly
 * what must not happen by drift), if any chain method is removed, or if
 * `processCallComplete` loses the INTENTIONALLY UNCALLED marker that tells a
 * reader of the service why nothing calls it.
 *
 * It reads source with the TypeScript parser rather than a text scan, so a
 * comment naming a method (this one names all seven) is never a reference,
 * and a string-keyed access (`svc["processCallComplete"]`) is.
 *
 * Population: every production source file under server/, client/src/,
 * shared/, scripts/ and script/. It is checked by a file floor, a vacuity
 * assertion per chain method (each must still be declared), and canaries for
 * each reference shape the detector relies on. A computed name
 * (`"processCall" + "Complete"`) is out of reach of any static reader; the
 * dynamic-access check refuses the bracket access that would need one, on the
 * singleton through parentheses, type assertions, `!` and simple aliases. An
 * alias through a function parameter or object property is not followed.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const SERVICE_FILE = "server/services/voiceCallAI.ts";
const SERVICE_CLASS = "VoiceCallAIService";
const SINGLETON = "voiceCallAIService";

/** The entry point, the four steps only it calls, and the two with no caller at all. */
const ENTRY = "processCallComplete";
const STEPS = ["analyzeTranscript", "extractActionItems", "extractKeyData", "generateCoachingInsights"] as const;
const ORPHANS = ["applyCRMUpdates", "getCoachingMetrics"] as const;
const CHAIN: readonly string[] = [ENTRY, ...STEPS, ...ORPHANS];

/**
 * String literals that NAME a chain method without reaching it: the tenancy
 * lint's register rows. Exact text, so a new literal elsewhere is a finding.
 */
const REGISTER_LITERALS: Record<string, readonly string[]> = {
  "scripts/check-org-scoped-fetch.mjs": [
    `${SERVICE_FILE}::analyzeTranscript`,
    `${SERVICE_FILE}::applyCRMUpdates`,
    `${SERVICE_FILE}::extractActionItems`,
    `${SERVICE_FILE}::extractKeyData`,
    `${SERVICE_FILE}::generateCoachingInsights`,
    `${SERVICE_FILE}::processCallComplete`,
  ],
};

interface Ref { name: string; kind: "identifier" | "string" | "dynamic-access"; line: number; text: string }

function parse(file: string, src: string): ts.SourceFile {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : /\.(m|c)?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  return ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, kind);
}

/** Strip wrappers that do not change the receiver: (x), x as T, <T>x, x!, x satisfies T. */
function unwrap(e: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isTypeAssertionExpression(e) ||
    ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e)
  ) e = e.expression;
  return e;
}

/** Every reference to a chain method in a file, by the parser's reading. */
function chainRefs(file: string, src: string): Ref[] {
  const sf = parse(file, src);
  const out: Ref[] = [];
  const at = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  // Names bound to the singleton in this file: itself, plus simple aliases
  // (`const svc = voiceCallAIService`, `= (x as any)`), followed to a fixpoint.
  const bound = new Set<string>([SINGLETON]);
  for (let grew = true; grew; ) {
    grew = false;
    const collect = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && !bound.has(n.name.text)) {
        const init = unwrap(n.initializer);
        if (ts.isIdentifier(init) && bound.has(init.text)) { bound.add(n.name.text); grew = true; }
      }
      ts.forEachChild(n, collect);
    };
    collect(sf);
  }
  const visit = (n: ts.Node) => {
    if (ts.isIdentifier(n) && CHAIN.includes(n.text)) {
      out.push({ name: n.text, kind: "identifier", line: at(n), text: n.text });
    } else if (ts.isStringLiteralLike(n) || ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) {
      for (const name of CHAIN) if (n.text.includes(name)) out.push({ name, kind: "string", line: at(n), text: n.text });
    } else if (ts.isElementAccessExpression(n) && !ts.isStringLiteralLike(n.argumentExpression)) {
      const target = unwrap(n.expression);
      const isSingleton = ts.isIdentifier(target) && bound.has(target.text);
      const isServiceThis = target.kind === ts.SyntaxKind.ThisKeyword && file === SERVICE_FILE;
      if (isSingleton || isServiceThis) {
        out.push({ name: "*", kind: "dynamic-access", line: at(n), text: n.getText(sf) });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Within the service class: which method (or top level) each chain reference sits in. */
function intraServiceUses(src: string): Array<{ name: string; inMethod: string | null; isDeclaration: boolean }> {
  const sf = parse(SERVICE_FILE, src);
  const out: Array<{ name: string; inMethod: string | null; isDeclaration: boolean }> = [];
  const visit = (n: ts.Node, method: string | null) => {
    let here = method;
    if (ts.isMethodDeclaration(n) && n.name && ts.isIdentifier(n.name) && ts.isClassDeclaration(n.parent) && n.parent.name?.text === SERVICE_CLASS) {
      here = n.name.text;
    }
    if (ts.isIdentifier(n) && CHAIN.includes(n.text)) {
      const isDeclaration = ts.isMethodDeclaration(n.parent) && n.parent.name === n;
      out.push({ name: n.text, inMethod: here, isDeclaration });
    } else if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && CHAIN.includes(n.argumentExpression.text)) {
      // A string-keyed access (`this["analyzeTranscript"]`) reaches the method
      // exactly as `this.analyzeTranscript` does, so it is attributed the same way.
      out.push({ name: n.argumentExpression.text, inMethod: here, isDeclaration: false });
    }
    ts.forEachChild(n, (c) => visit(c, here));
  };
  visit(sf, null);
  return out;
}

function walk(dir: string, out: string[] = []): string[] {
  if (!fs.existsSync(dir)) return out;
  for (const name of fs.readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mjs|cjs|js)$/.test(name) && !/\.(test|spec)\./.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

const POPULATION = ["server", "client/src", "shared", "scripts", "script"]
  .flatMap((d) => walk(path.join(ROOT, d)))
  .map((f) => path.relative(ROOT, f).split(path.sep).join("/"));

const serviceSrc = fs.readFileSync(path.join(ROOT, SERVICE_FILE), "utf8");

describe("the detector sees every reference shape (canaries)", () => {
  const shapes: Array<[string, Ref["kind"]]> = [
    [`await voiceCallAIService.processCallComplete(id);`, "identifier"],
    [`const { analyzeTranscript } = voiceCallAIService;`, "identifier"],
    [`voiceCallAIService["generateCoachingInsights"](id);`, "string"],
    ["const m = `extractKeyData`;", "string"],
    [`const k = voiceCallAIService[methodName];`, "dynamic-access"],
    [`(voiceCallAIService as any)[step](id);`, "dynamic-access"],
    [`const svc = voiceCallAIService; const alias = svc as any; alias![step](id);`, "dynamic-access"],
    [`jobs.register("applyCRMUpdates", run);`, "string"],
  ];
  it.each(shapes)("%s", (code, kind) => {
    expect(chainRefs("server/canary.ts", code).map((r) => r.kind)).toContain(kind);
  });
  it("a comment naming the methods is not a reference", () => {
    expect(chainRefs("server/canary.ts", "// processCallComplete, analyzeTranscript\n/* getCoachingMetrics */ const x = 1;")).toEqual([]);
  });
  it("inside the service, a call from another method is attributed to that method", () => {
    const src = `class ${SERVICE_CLASS} { async a() { return this.analyzeTranscript(1); } async analyzeTranscript(id: number) { return id; } }`;
    expect(intraServiceUses(src)).toEqual([
      { name: "analyzeTranscript", inMethod: "a", isDeclaration: false },
      { name: "analyzeTranscript", inMethod: "analyzeTranscript", isDeclaration: true },
    ]);
  });
  it("inside the service, a string-keyed call is attributed to the calling method too", () => {
    const src = `class ${SERVICE_CLASS} { async a() { return this["processCallComplete"](1); } b() { return (this as any)[\`getCoachingMetrics\`](); } }`;
    expect(intraServiceUses(src)).toEqual([
      { name: "processCallComplete", inMethod: "a", isDeclaration: false },
      { name: "getCoachingMetrics", inMethod: "b", isDeclaration: false },
    ]);
  });
});

describe(`DECIDED (founder ruling 2026-12-17B item 5): the voice call-analysis chain stays deliberately unwired — not wired, not deleted`, () => {
  it("population floor: the walk reads the tree, and includes the service", () => {
    expect(POPULATION.length).toBeGreaterThan(2500);
    expect(POPULATION).toContain(SERVICE_FILE);
  });

  it.each(CHAIN)("not deleted: %s is still declared on the service", (name) => {
    const declared = intraServiceUses(serviceSrc).some((u) => u.name === name && u.isDeclaration);
    expect(declared, `${name} is no longer declared on ${SERVICE_CLASS}. Founder ruling 2026-12-17B item 5 keeps the chain (do not delete). Only a new founder decision reverses that, and its PR rewrites this pin.`).toBe(true);
  });

  it("the entry carries the INTENTIONALLY UNCALLED marker, read from its own JSDoc", () => {
    const sf = parse(SERVICE_FILE, serviceSrc);
    const docs: string[] = [];
    let methods = 0;
    sf.forEachChild(function walk(n): void {
      if (ts.isClassDeclaration(n) && n.name?.text === SERVICE_CLASS) {
        for (const m of n.members) {
          if (!ts.isMethodDeclaration(m)) continue;
          methods++;
          if (ts.isIdentifier(m.name) && m.name.text === ENTRY) {
            for (const d of ts.getJSDocCommentsAndTags(m)) docs.push(d.getText(sf));
          }
        }
        return;
      }
      ts.forEachChild(n, walk);
    });
    expect(methods, `${SERVICE_CLASS}'s methods were read (vacuity)`).toBeGreaterThan(CHAIN.length);
    const doc = docs.join("\n");
    expect(doc).toMatch(/INTENTIONALLY UNCALLED/);
    expect(doc).toMatch(/2026-12-17B item 5/);
    expect(doc).toMatch(/voiceCallAnalysisHasNoEntryPoint\.test\.ts/);
  });

  it("no production file outside the service references any chain method (bar the tenancy lint's register rows)", () => {
    const findings: string[] = [];
    let scanned = 0;
    for (const f of POPULATION) {
      if (f === SERVICE_FILE) continue;
      const src = fs.readFileSync(path.join(ROOT, f), "utf8");
      if (!CHAIN.some((n) => src.includes(n)) && !src.includes(SINGLETON)) continue;
      scanned++;
      const allowed = REGISTER_LITERALS[f] ?? [];
      for (const r of chainRefs(f, src)) {
        if (r.kind === "string" && allowed.includes(r.text)) continue;
        findings.push(`${f}:${r.line} ${r.kind} ${r.name} — ${r.text.slice(0, 80)}`);
      }
    }
    expect(scanned, "files that mention a chain name or the singleton were read").toBeGreaterThan(0);
    expect(findings, "Production code now reaches the voice call-analysis chain. Founder ruling 2026-12-17B item 5: do not wire it (it would spend metered LLM calls per recorded call). Only a new founder decision reverses that, and its PR rewrites this pin.").toEqual([]);
  });

  it("every register row still names a declared method (a stale row is a finding, not a pass)", () => {
    for (const [f, rows] of Object.entries(REGISTER_LITERALS)) {
      const strings = chainRefs(f, fs.readFileSync(path.join(ROOT, f), "utf8")).filter((r) => r.kind === "string").map((r) => r.text);
      for (const row of rows) expect(strings, `${f} no longer holds ${row}`).toContain(row);
    }
  });

  it("inside the service: nothing calls the entry, the steps are called only from it, and the orphans from nowhere", () => {
    const uses = intraServiceUses(serviceSrc).filter((u) => !u.isDeclaration);
    expect(uses.filter((u) => u.name === ENTRY), `${ENTRY} is called inside the service`).toEqual([]);
    for (const step of STEPS) {
      const callers = [...new Set(uses.filter((u) => u.name === step).map((u) => u.inMethod))];
      expect(callers, `${step} callers`).toEqual([ENTRY]);
    }
    for (const orphan of ORPHANS) {
      expect(uses.filter((u) => u.name === orphan), `${orphan} is called inside the service`).toEqual([]);
    }
  });

  it("inside the service: no dynamic this[...] access that could reach a method by computed name", () => {
    expect(chainRefs(SERVICE_FILE, serviceSrc).filter((r) => r.kind === "dynamic-access")).toEqual([]);
  });
});
