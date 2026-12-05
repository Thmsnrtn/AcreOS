/**
 * Pax creative-finance family — wiring and fences (promised bar item (c)).
 *
 * The behaviour of get_note_origination_records is pinned on a real database in
 * paxCreativeFinanceTools.realdb.test.ts. This file pins what a database test
 * cannot see:
 *
 *   1. both Pax dispatch switches (chat executeTool, support executeSupportTool)
 *      reach the SAME shared read, so the two surfaces cannot drift apart;
 *   2. the tool is offered on the surfaces the other note reads are, and is a
 *      read: pause-safe, never approval-required, no write twin;
 *   3. FENCES: the family module imports nothing that sends, signs or
 *      attests, and the tool's own description promises no determination.
 *      (Founder ruling 2026-08-20: the e-sign ceremony is not ours to run;
 *      hard-stop: legal signing is founder-only.)
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stripComments } from "../helpers/stripComments";
import { toolDefinitions, PAUSE_SAFE_TOOLS, APPROVAL_REQUIRED_TOOLS, getToolsForRole } from "../../server/ai/tools";
import { PAUSE_SAFE_SUPPORT_TOOLS } from "../../server/ai/supportAgent";

const src = (p: string) => stripComments(readFileSync(p, "utf8"));
const FAMILY = src("server/ai/creativeFinanceTools.ts");

/** The text of one `case "<name>": { ... }` block, brace-matched from its label. */
function caseBlock(code: string, label: string): string {
  const at = code.indexOf(`case "${label}": {`);
  expect(at, `case "${label}" must exist`).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = code.indexOf("{", at); i < code.length; i++) {
    if (code[i] === "{") depth++;
    if (code[i] === "}" && --depth === 0) return code.slice(at, i + 1);
  }
  throw new Error(`unterminated case "${label}"`);
}

describe("creative-finance family: both switches reach the one shared read", () => {
  it("executeTool and executeSupportTool call the same function from the same module", () => {
    const chat = caseBlock(src("server/ai/tools.ts"), "get_note_origination_records");
    const support = caseBlock(src("server/ai/supportAgent.ts"), "get_note_origination_records_view");
    for (const block of [chat, support]) {
      expect(block).toContain('await import("./creativeFinanceTools")');
      expect(block).toContain("paxGetNoteOriginationRecords(org.id, args.note_id)");
      expect(block).toContain("creativeFinanceOutcomeToResult(");
    }
  });

  it("the organization comes from the session, never from a model argument", () => {
    const chat = caseBlock(src("server/ai/tools.ts"), "get_note_origination_records");
    expect(chat).not.toMatch(/args\.(org|organization)/i);
    expect(FAMILY).not.toMatch(/args\./);
  });
});

describe("creative-finance family: offered like the other note reads, and only a read", () => {
  it("is defined with exactly one required note_id parameter", () => {
    const def = (toolDefinitions as unknown as Record<string, { parameters: { properties: Record<string, unknown>; required: string[] } }>)
      .get_note_origination_records;
    expect(def).toBeTruthy();
    expect(Object.keys(def.parameters.properties)).toEqual(["note_id"]);
    expect(def.parameters.required).toEqual(["note_id"]);
  });

  it("is pause-safe, never approval-required, and has a pause-safe support twin", () => {
    expect(PAUSE_SAFE_TOOLS.has("get_note_origination_records")).toBe(true);
    expect(APPROVAL_REQUIRED_TOOLS.has("get_note_origination_records")).toBe(false);
    expect(PAUSE_SAFE_SUPPORT_TOOLS.has("get_note_origination_records_view")).toBe(true);
  });

  it("is in the same role bundles as the acquired-note reads", () => {
    for (const role of ["underwriting", "documents"]) {
      const tools = getToolsForRole(role).map((t) => t.function.name);
      expect(tools, role).toContain("get_note_origination_records");
      expect(tools, role).toContain("get_note_workout_analysis");
    }
  });
});

describe("creative-finance family: fences", () => {
  it("the family module imports nothing that sends, signs or attests", () => {
    const imports = [...FAMILY.matchAll(/(?:from|import\()\s*["']([^"']+)["']/g)].map((m) => m[1]);
    expect(imports.length).toBeGreaterThan(0);
    for (const spec of imports) {
      expect(spec, `import ${spec}`).not.toMatch(/email|sms|mail|notif|push|twilio|ses|sign|esign|docusign|attest|stripe|lob/i);
    }
    expect(FAMILY).not.toMatch(/\.(insert|update|delete)\(/);
    expect(FAMILY).not.toMatch(/\bfetch\(/);
  });

  it("never runs the Dodd-Frank checker or the activation gate", () => {
    expect(FAMILY).not.toMatch(/checkDoddFrankCompliance|decideActivation|evaluateActivation|assertActivationAllowed|recordActivationGatePassed/);
  });

  it("never reads the founder-only threshold release kind", () => {
    const kinds = FAMILY.slice(FAMILY.indexOf("const READABLE_KINDS"), FAMILY.indexOf("] as const", FAMILY.indexOf("const READABLE_KINDS")));
    expect(kinds).not.toContain("threshold_release");
    for (const k of ["origination_facts", "rmlo_engagement", "activation_gate_passed", "atr_determination_written"]) {
      expect(kinds).toContain(k);
    }
  });

  it("the tool's description promises records, not a determination, and says it sends and signs nothing", () => {
    const def = (toolDefinitions as unknown as Record<string, { description: string }>).get_note_origination_records;
    const d = def.description.toLowerCase();
    expect(d).toMatch(/not findings/);
    expect(d).toMatch(/never says whether an exclusion applies/);
    expect(d).toMatch(/never attests, signs or sends/);
    expect(d).not.toMatch(/\b(is|are) (compliant|exempt)\b/);
  });
});
