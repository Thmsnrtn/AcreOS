/**
 * ONE persona source for Pax's vertical voice (P-13 slice 1, desk spec
 * `p13-slice1-spec-2026-12.md` §3 + proof plan T5).
 *
 * The defect: two voice builders. `server/services/paxPersona.ts` (system A,
 * keyed by the org) is what the chat paths use; `verticalSystemPrompt.ts`'s
 * `buildVerticalPromptAppendix` (system B, from `personas.ts`) was a second,
 * callable voice — falling open to land_investing — that the per-user
 * appendix delegated to. A tax org's user with no context row would have been
 * spoken to in land voice the moment that appendix was wired.
 *
 * So this gate reads EVERY non-test source file under `server/` and `shared/`
 * with the TypeScript parser (a parse never visits a comment, so the header
 * that explains the rule cannot trip it) and holds:
 *
 *   1. the full-voice builder has NO production reference outside its own
 *      module — it is retained test-only;
 *   2. the per-user appendix module imports only the voice-free helpers;
 *   3. the appendix is wired into NO chat path yet. Slice 1 stops before the
 *      wire-in because no client surface captures, shows or withdraws the
 *      context (§5.3). When slice 1b wires it, it must reach BOTH
 *      `processChat` and `processChatStream` — this pin is then rewritten to
 *      exactly that pair, never deleted.
 *
 * `client/` is outside the population: it cannot import server modules.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { REPO_ROOT, listServerSources, ownerFunctionName, parseSource, rel } from "../helpers/serverPopulation";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const VOICE_MODULE = "server/services/pax/verticalSystemPrompt.ts";
const APPENDIX_MODULE = "server/services/pax/userContext.ts";
const VOICE_BUILDER = "buildVerticalPromptAppendix";
const APPENDIX = "buildUserScopedPromptAppendix";
const VOICE_FREE_HELPERS = ["buildExperienceLevelTone", "buildGoalsFraming", "buildPersonalizationSection"];

/** Every reference to `name` — an identifier, or a string literal naming it (e.g. `mod["…"]`). */
function referencesIn(sf: ts.SourceFile, name: string): Array<{ fn: string; line: number }> {
  const hits: Array<{ fn: string; line: number }> = [];
  const visit = (n: ts.Node) => {
    if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && n.text === name) {
      // The declaration's own name is not a use.
      const declared = n.parent && ts.isFunctionDeclaration(n.parent) && n.parent.name === n;
      if (!declared) {
        hits.push({ fn: ownerFunctionName(n), line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hits;
}

/** The names a file imports from a module whose specifier ends with `suffix`. */
function importedNames(sf: ts.SourceFile, suffix: string): string[] {
  const names: string[] = [];
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    if (!st.moduleSpecifier.text.endsWith(suffix)) continue;
    const b = st.importClause?.namedBindings;
    if (b && ts.isNamedImports(b)) for (const el of b.elements) names.push((el.propertyName ?? el.name).text);
    else names.push("*");
  }
  return names;
}

const files = [...listServerSources(), ...listServerSources(path.join(REPO_ROOT, "shared"))];
const parsed = files.map((f) => ({ file: rel(f), sf: parseSource(f, fs.readFileSync(f, "utf8")) }));

describe("Pax has one persona source (P-13 slice 1)", () => {
  it("reads the whole server + shared population, and the modules it governs are in it", () => {
    expect(parsed.length).toBeGreaterThan(1500);
    const names = parsed.map((p) => p.file);
    expect(names).toContain(VOICE_MODULE);
    expect(names).toContain(APPENDIX_MODULE);
    expect(names).toContain("server/ai/executive.ts");
  });

  it("the full-voice builder has no production reference outside its own module", () => {
    const offenders = parsed
      .filter((p) => p.file !== VOICE_MODULE)
      .flatMap((p) => referencesIn(p.sf, VOICE_BUILDER).map((h) => `${p.file}:${h.line} (${h.fn})`));
    expect(offenders, "a second voice builder is how land voice reached other verticals' prompts").toEqual([]);
    // Vacuity: the parser does find the builder where it is declared and used.
    const own = parsed.find((p) => p.file === VOICE_MODULE)!;
    expect(own.sf.statements.some((s) => ts.isFunctionDeclaration(s) && s.name?.text === VOICE_BUILDER)).toBe(true);
  });

  it("nothing in production imports from the voice module except the appendix module, and only its voice-free helpers", () => {
    const importers = parsed
      .map((p) => ({ file: p.file, names: importedNames(p.sf, "/verticalSystemPrompt") }))
      .filter((p) => p.names.length > 0);
    expect(importers.map((p) => p.file)).toEqual([APPENDIX_MODULE]);
    expect([...importers[0].names].sort()).toEqual([...VOICE_FREE_HELPERS].sort());
  });

  it("the appendix module never reads the persona store or its land fall-open", () => {
    const appendix = parsed.find((p) => p.file === APPENDIX_MODULE)!;
    for (const forbidden of ["getPersonaOrDefault", "getPersona", "PERSONAS", VOICE_BUILDER]) {
      expect(referencesIn(appendix.sf, forbidden), forbidden).toEqual([]);
    }
    expect(importedNames(appendix.sf, "/personas")).toEqual([]);
  });

  it("the appendix is wired into NO chat path yet — slice 1b rewrites this to exactly processChat + processChatStream", () => {
    const callers = parsed
      .filter((p) => p.file !== APPENDIX_MODULE)
      .flatMap((p) => referencesIn(p.sf, APPENDIX).map((h) => `${p.file} (${h.fn})`));
    expect(callers).toEqual([]);
    // Vacuity: the identifier IS found where it lives.
    const appendix = parsed.find((p) => p.file === APPENDIX_MODULE)!;
    expect(appendix.sf.statements.some((s) => ts.isFunctionDeclaration(s) && s.name?.text === APPENDIX)).toBe(true);
  });

  it("both chat paths take their voice from system A (paxPersona), keyed by the org", () => {
    const exec = parsed.find((p) => p.file === "server/ai/executive.ts")!;
    const fns = new Set(referencesIn(exec.sf, "paxVerticalContext").map((h) => h.fn));
    expect(fns).toEqual(new Set(["processChat", "processChatStream"]));
  });
});
