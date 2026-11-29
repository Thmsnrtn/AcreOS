/**
 * PF-11 Slice 1b, batch 2 — the rehab/flip read variants.
 *
 * The three fix-and-flip reads on the chat path (get_rehab_projects,
 * get_rehab_detail, get_flip_analysis) each gained a read-only support
 * variant under a distinct name (<chat name>_view — the registries key one
 * dispatch per tool name, so a variant never reuses the chat name). Each
 * variant delegates to the SAME org-pinned unit in server/ai/flipTools.ts
 * the chat case delegates to. This suite pins the registration at every
 * point the pattern registers a support tool, and scans each variant's
 * case body for writes/sends (FD5: a variant is a read, never an act).
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["get_rehab_projects", "get_rehab_projects_view"],
  ["get_rehab_detail", "get_rehab_detail_view"],
  ["get_flip_analysis", "get_flip_analysis_view"],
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

describe("Slice 1b batch 2 — registration at every point", () => {
  const supportSrc = stripComments(read("server/ai/supportAgent.ts"));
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

  it("each variant case delegates to the same flipTools unit as its chat twin, and writes/sends/creates nothing (FD5)", () => {
    const units: Record<string, string> = {
      get_rehab_projects_view: "paxGetRehabProjects",
      get_rehab_detail_view: "paxGetRehabDetail",
      get_flip_analysis_view: "paxGetFlipAnalysis",
    };
    const banned = [".insert(", ".update(", ".delete(", "storage.create", "storage.update", "storage.delete", "createSupportTicket", "notifyFounder", "paxAppendHoldingCostEntry", "paxRecordExitFacts"];
    for (const [, view] of PAIRS) {
      const body = caseBody(supportSrc, "executeSupportTool", view);
      expect(body, view).toContain(units[view]);
      expect(body, view).toContain("flipOutcomeToResult");
      for (const token of banned) expect(body, `${view} must not contain ${token}`).not.toContain(token);
    }
  });
});
