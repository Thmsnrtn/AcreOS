/**
 * Every model that reads a coverage-bearing tool result is told to relay that
 * coverage, and never to present partial coverage as complete.
 *
 * Founder rulings batch 2026-12-17B item 2(b) (PP-2). The vertical tools
 * return `coverage` / `coverageDisclosure` / `notCovered` /
 * `coverageComplete` alongside their numbers; no prompt told the model to
 * carry them to the customer. `PAX_COVERAGE_RELAY_BLOCK` is that instruction.
 *
 * What would have to exist for this to be green and the defect still present?
 *   - a NEW coverage field the block does not name → the field names are
 *     DERIVED from the tool modules' object literals (parsed, so a comment is
 *     not a field), and each must be named in the block;
 *   - a NEW model surface that dispatches those tools with its own prompt →
 *     the surfaces are DERIVED: every server module that imports a coverage
 *     module, or the dispatchers that reach them (`executeTool`,
 *     `executeSupportTool`), must be registered below as a model prompt (with
 *     proof the block is in it) or as a non-model caller (with the reason).
 *     An unregistered importer fails; a registered one that no longer imports
 *     fails as stale.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import {
  PAX_COVERAGE_RELAY_BLOCK,
  composePaxSystemPrompt,
} from "../../server/ai/paxPromptVersions";
import { listServerSources, parseSource, rel, REPO_ROOT } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// This gate walks the source tree to derive the coverage-tool importers; under
// the coverage run that does not fit the suite's 30s default, so the budget is
// declared for the whole file, not inherited.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const AI_DIR = path.join(REPO_ROOT, "server", "ai");
const COVERAGE_NAME = /coverage|covered/i;

const read = (f: string) => fs.readFileSync(f, "utf8");
const parse = (f: string) => parseSource(f, read(f));

/** Property names (object-literal keys) in a file that look like coverage fields. */
function coverageKeys(sf: ts.SourceFile): string[] {
  const keys: string[] = [];
  const visit = (n: ts.Node): void => {
    if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) && n.name && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name))) {
      if (COVERAGE_NAME.test(n.name.text)) keys.push(n.name.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return keys;
}

/** The Pax tool modules: server/ai/*Tools.ts plus the executive dispatcher. */
const TOOL_MODULES = fs.readdirSync(AI_DIR)
  .filter((f) => /Tools\.ts$/.test(f) || f === "tools.ts")
  .map((f) => path.join(AI_DIR, f));

/** Tool modules whose results carry at least one coverage field. */
const COVERAGE_MODULES = TOOL_MODULES.filter((f) => coverageKeys(parse(f)).length > 0);
const COVERAGE_FIELDS = [...new Set(COVERAGE_MODULES.flatMap((f) => coverageKeys(parse(f))))].sort();

/** Module specifiers a file imports, statically or with `import("…")`. */
function importedSpecifiers(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) out.push(n.moduleSpecifier.text);
    if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) {
      out.push(n.arguments[0].text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** Does `file` import a coverage module, or a dispatcher that reaches one? */
function reachesCoverageTools(file: string, sf: ts.SourceFile): boolean {
  const targets = new Set([...COVERAGE_MODULES, path.join(AI_DIR, "tools.ts"), path.join(AI_DIR, "supportAgent.ts")]
    .map((f) => f.replace(/\.ts$/, "")));
  const imports = importedSpecifiers(sf);
  // A type-only import of ExecuteToolOptions does not dispatch anything.
  const typeOnly = new Set<string>();
  sf.statements.forEach((s) => {
    if (ts.isImportDeclaration(s) && s.importClause?.isTypeOnly && ts.isStringLiteral(s.moduleSpecifier)) typeOnly.add(s.moduleSpecifier.text);
  });
  return imports.some((spec) => {
    if (!spec.startsWith(".")) return false;
    if (typeOnly.has(spec) && !imports.filter((x) => x === spec).slice(1).length) return false;
    const resolved = path.resolve(path.dirname(file), spec).replace(/\.(ts|js)$/, "");
    return resolved !== file.replace(/\.ts$/, "") && targets.has(resolved);
  });
}

/** Does the initializer of the binding named `binding` interpolate the block? */
function bindingCarriesBlock(sf: ts.SourceFile, binding: string): boolean {
  let found = false;
  const mentions = (n: ts.Node): boolean => {
    let hit = false;
    const v = (m: ts.Node): void => {
      if (ts.isIdentifier(m) && m.text === "PAX_COVERAGE_RELAY_BLOCK") hit = true;
      ts.forEachChild(m, v);
    };
    v(n);
    return hit;
  };
  const visit = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === binding && n.initializer && mentions(n.initializer)) found = true;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

/** Calls `composePaxSystemPrompt(...)` (the executive path). */
function callsCompose(sf: ts.SourceFile): boolean {
  let found = false;
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "composePaxSystemPrompt") found = true;
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

type Surface =
  | { kind: "model"; proof: "composePaxSystemPrompt" }
  | { kind: "model"; proof: "binding"; binding: string }
  | { kind: "no-model"; why: string };

/**
 * Every server module that reaches coverage-bearing tool results. Adding a
 * new one without registering it here is what fails.
 */
const SURFACES: Record<string, Surface> = {
  "server/ai/executive.ts": { kind: "model", proof: "composePaxSystemPrompt" },
  "server/ai/supportAgent.ts": { kind: "model", proof: "binding", binding: "systemPrompt" },
  "server/ai/vaService.ts": { kind: "model", proof: "binding", binding: "systemPrompt" },
  "server/ai/paxSupportResolver.ts": { kind: "model", proof: "binding", binding: "PAX_RESOLVER_SYSTEM_PROMPT" },
  "server/routes-support-tickets.ts": {
    kind: "no-model",
    why: "routes into supportAgent (processSupportChat etc.); the model and its prompt are supportAgent's, registered above",
  },
  "server/services/approvalKernel.ts": {
    kind: "no-model",
    why: "reads the tool DEFINITIONS (schemas) to classify approvals; it executes no tool and calls no model",
  },
  "server/services/paxAskExecutors.ts": {
    kind: "no-model",
    why: "replays an operator-APPROVED ask; the result becomes the operator's receipt, it is never read back by a model",
  },
  "server/services/appIntents/catalog.ts": {
    kind: "no-model",
    why: "App Intents hand the tool result to the device shortcut caller; no model reads it",
  },
};

describe("coverage fields: derived from the tool modules, every one named in the rule", () => {
  it("the population is real: several tool modules carry coverage fields", () => {
    expect(TOOL_MODULES.length).toBeGreaterThanOrEqual(10);
    expect(COVERAGE_MODULES.length).toBeGreaterThanOrEqual(4);
    // The four the ruling is about must be among the derived names.
    for (const k of ["coverage", "notCovered", "coverageDisclosure", "coverageComplete"]) expect(COVERAGE_FIELDS).toContain(k);
  });

  it("every derived coverage field is named, quoted, in PAX_COVERAGE_RELAY_BLOCK", () => {
    // coverageMonths is a count that QUALIFIES coverageComplete, not a statement
    // to relay on its own; it is the only exemption and it is named.
    const EXEMPT = new Set(["coverageMonths"]);
    const missing = COVERAGE_FIELDS.filter((k) => !EXEMPT.has(k) && !PAX_COVERAGE_RELAY_BLOCK.includes(`"${k}"`));
    expect(missing).toEqual([]);
  });

  it("the rule forbids presenting partial coverage as complete", () => {
    expect(PAX_COVERAGE_RELAY_BLOCK).toMatch(/NEVER present partial coverage as complete/);
    expect(PAX_COVERAGE_RELAY_BLOCK).toMatch(/relay it to the user in the SAME answer/);
  });
});

describe("model surfaces: every module that reaches those tools is registered, and every model prompt carries the rule", () => {
  it("the derived population equals the register", { timeout: REPO_SWEEP_TIMEOUT_MS }, () => {
    const files = listServerSources();
    expect(files.length).toBeGreaterThanOrEqual(1500);
    const reaching = files
      .filter((f) => !TOOL_MODULES.includes(f))
      .filter((f) => reachesCoverageTools(f, parse(f)))
      .map(rel)
      .sort();
    expect(reaching).toEqual(Object.keys(SURFACES).sort());
  });

  for (const [file, surface] of Object.entries(SURFACES)) {
    if (surface.kind !== "model") continue;
    it(`${file} sends the rule to its model (${surface.proof})`, () => {
      const sf = parse(path.join(REPO_ROOT, file));
      if (surface.proof === "composePaxSystemPrompt") expect(callsCompose(sf)).toBe(true);
      else expect(bindingCarriesBlock(sf, surface.binding)).toBe(true);
    });
  }

  it("the executive prompt carries the rule in BOTH served versions", () => {
    for (const v of ["v2", "v3"] as const) expect(composePaxSystemPrompt("BASE", v)).toContain(PAX_COVERAGE_RELAY_BLOCK);
  });

  it("canary: the systemPrompt probe sees the interpolation, not a comment naming it", () => {
    const sf = (src: string) => ts.createSourceFile("/x.ts", src, ts.ScriptTarget.Latest, true);
    expect(bindingCarriesBlock(sf("const systemPrompt = `${A}\\n${PAX_COVERAGE_RELAY_BLOCK}`;"), "systemPrompt")).toBe(true);
    expect(bindingCarriesBlock(sf("// PAX_COVERAGE_RELAY_BLOCK\nconst systemPrompt = `${A}`;"), "systemPrompt")).toBe(false);
  });
});
