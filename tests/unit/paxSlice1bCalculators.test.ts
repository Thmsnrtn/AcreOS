/**
 * PF-11 Slice 1b, batch 3 — the calculator variants.
 *
 * The three pure calculators on the chat path (calculate_amortization,
 * calculate_roi, calculate_payment_schedule) each gained a support variant
 * under a distinct name (<chat name>_view — the registries key one dispatch
 * per tool name, so a variant never reuses the chat name). The chat cases
 * are argument-only math — no org data, no person-adjacent read (the
 * purpose-ledger census law's DIRECT_READ set cannot match them, and the
 * chat cases hold no census register entries) — so the variants carry the
 * same computation inline: same inputs, same Atlas output validation, same
 * refusal on figures that do not check out. This suite pins the
 * registration at every point the pattern registers a support tool, the
 * fidelity of the copied computation (the same AtlasOutputType per pair),
 * and scans each variant's case body for writes/sends AND for reads of any
 * kind (FD5: a variant is a read, never an act — these are not even reads).
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const PAIRS: ReadonlyArray<readonly [string, string, string]> = [
  ["calculate_amortization", "calculate_amortization_view", "AMORTIZATION_SCHEDULE"],
  ["calculate_roi", "calculate_roi_view", "ROI_ANALYSIS"],
  ["calculate_payment_schedule", "calculate_payment_schedule_view", "AMORTIZATION_SCHEDULE"],
];

function caseBody(src: string, fn: string, name: string): string {
  const start = src.indexOf(`export async function ${fn}(`);
  const fnBody = src.slice(start);
  const caseStart = fnBody.indexOf(`      case "${name}":`);
  if (caseStart < 0) throw new Error(`${name} case not found in ${fn}`);
  const rest = fnBody.slice(caseStart + 1);
  const next = rest.indexOf(`\n      case "`);
  return next < 0 ? rest : rest.slice(0, next);
}

describe("Slice 1b batch 3 — registration at every point", () => {
  const supportSrc = stripComments(read("server/ai/supportAgent.ts"));
  const chatSrc = stripComments(read("server/ai/tools.ts"));
  const resolverSrc = stripComments(read("server/ai/paxSupportResolver.ts"));
  const capsSrc = stripComments(read("shared/pax-capabilities.ts"));
  const controlsSrc = stripComments(read("shared/pax-controls.ts"));
  const register = JSON.parse(read("scripts/resolver-dispositions.json")) as {
    entries: Array<{ tool: string; disposition: string; variant?: string }>;
  };

  it("each variant is a case of executeSupportTool, a definition, pause-safe, in the resolver subset, in pax-controls and in CAPABILITY_ROWS", () => {
    for (const [, view] of PAIRS) {
      expect(supportSrc, view).toContain(`case "${view}":`);
      expect(supportSrc, view).toContain(`name: "${view}"`);
      const psBlock = supportSrc.slice(supportSrc.indexOf("export const PAUSE_SAFE_SUPPORT_TOOLS"));
      expect(psBlock.slice(0, psBlock.indexOf("]);")), view).toContain(`"${view}"`);
      const rBlock = resolverSrc.slice(resolverSrc.indexOf("const RESOLVER_TOOL_NAMES"));
      expect(rBlock.slice(0, rBlock.indexOf("];")), view).toContain(`"${view}"`);
      expect(controlsSrc, view).toContain(`"${view}"`);
      const rowLine = capsSrc.split("\n").find((l) => l.startsWith(`  "${view}":`));
      expect(rowLine, view).toBeDefined();
      const row = JSON.parse(rowLine!.slice(rowLine!.indexOf(": ") + 2).replace(/,$/, ""));
      expect(row, view).toMatchObject({
        dispatch: "executeSupportTool",
        group: "looks_and_drafts",
        scope: null,
        pauseSafe: true,
        receipt: "none",
        roles: [],
      });
    }
  });

  it("each chat tool's register entry records exactly this variant", () => {
    for (const [chat, view] of PAIRS) {
      const entries = register.entries.filter((e) => e.tool === chat);
      expect(entries, chat).toEqual([{ tool: chat, disposition: "variant", variant: view }]);
    }
  });

  it("each variant runs the same Atlas output validation as its chat twin", () => {
    for (const [chat, view, atlasType] of PAIRS) {
      const chatBody = caseBody(chatSrc, "executeTool", chat);
      expect(chatBody, chat).toContain(`AtlasOutputType.${atlasType}`);
      const viewBody = caseBody(supportSrc, "executeSupportTool", view);
      expect(viewBody, view).toContain(`validateAtlasOutput(AtlasOutputType.${atlasType},`);
      expect(viewBody, view).toContain("toolRefusal(");
    }
  });

  it("no variant case body writes, sends, creates — or reads anything (FD5, pure math)", () => {
    const banned = [".insert(", ".update(", ".delete(", "storage.", "storage.create", "storage.update", "storage.delete", "createSupportTicket", "notifyFounder", "await import(", "db.", "org.id"];
    for (const [, view] of PAIRS) {
      const body = caseBody(supportSrc, "executeSupportTool", view);
      for (const token of banned) expect(body, `${view} must not contain ${token}`).not.toContain(token);
    }
  });
});
