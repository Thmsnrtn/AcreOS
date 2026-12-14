/**
 * PF-11 Slice 1b, batch 4 — the CRM leads read variants.
 *
 * The three lead reads on the chat path (get_leads, get_lead_details,
 * get_stale_leads) each gained a read-only support variant under a
 * distinct name (<chat name>_view — the registries key one dispatch per
 * tool name, so a variant never reuses the chat name). Each variant
 * performs the SAME read its chat twin performs: the same storage read,
 * the same projection and reachability for the list, the same
 * secret-column omission for the single-lead read, and the same clock
 * for the stale cutoff. This suite pins the registration at every point
 * the pattern registers a support tool, the purpose-ledger DEBT
 * registration the person-adjacent reads owe (batch 4 is the first batch
 * whose variants are census candidates), and scans each variant's case
 * body for writes/sends (FD5: a variant is a read, never an act).
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["get_leads", "get_leads_view"],
  ["get_lead_details", "get_lead_details_view"],
  ["get_stale_leads", "get_stale_leads_view"],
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

describe("Slice 1b batch 4 — registration at every point", () => {
  const supportSrc = stripComments(read("server/ai/supportAgent.ts"));
  const resolverSrc = stripComments(read("server/ai/paxSupportResolver.ts"));
  const capsSrc = stripComments(read("shared/pax-capabilities.ts"));
  const controlsSrc = stripComments(read("shared/pax-controls.ts"));
  const censusSrc = read("tests/unit/purposeLedgerCensus.test.ts");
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
        family: "crm_leads",
        objects: ["lead"],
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

  it("each variant is DEBT-registered in the purpose-ledger census as lead_contact_model, mirroring its chat twin", () => {
    for (const [, view] of PAIRS) {
      expect(censusSrc, view).toContain(
        `"server/ai/supportAgent.ts case:${view}": "lead_contact_model"`,
      );
    }
  });

  it("each variant case performs the same read as its chat twin, and writes/sends/creates nothing (FD5)", () => {
    const reads: Record<string, string[]> = {
      get_leads_view: ["leadsThatCanMatchForPax(", "leadReachabilityForPax", "summarizeReachabilityForPax", "reachabilitySummary"],
      get_lead_details_view: ["storage.getLead(", "leadReachabilityForPax"],
      get_stale_leads_view: ["staleLeadsForPax(", "clock.now()", "clock.nowMs()"],
    };
    const banned = [".insert(", ".update(", ".delete(", "storage.create", "storage.update", "storage.delete", "createSupportTicket", "notifyFounder", "sendEmail", "sendSms", "recordPaxEffect"];
    for (const [, view] of PAIRS) {
      const body = caseBody(supportSrc, "executeSupportTool", view);
      for (const token of reads[view]) expect(body, `${view} must perform ${token}`).toContain(token);
      for (const token of banned) expect(body, `${view} must not contain ${token}`).not.toContain(token);
    }
  });

  it("get_lead_details_view omits the registered secret columns exactly as its chat twin does", () => {
    const body = caseBody(supportSrc, "executeSupportTool", "get_lead_details_view");
    expect(body).toContain("omitSecretColumns(leadsTable, lead)");
    expect(body).toContain("toolRefusal(");
  });

  it("get_leads_view normalizes the county filter on both sides, as its chat twin does", () => {
    const body = caseBody(supportSrc, "executeSupportTool", "get_leads_view");
    expect(body).toContain("normalizeCountyName(args.county)");
    expect(body).toContain("normalizeCountyName(l.county)");
    // The local copy is the tools.ts helper verbatim (same doc line, same body).
    // The suffix strip is the linear removeCountySuffix (same answer as the old
    // /\s+county$/ regex, fuzzed in linearPublicPathPatterns.test.ts); the twin
    // invariant is pinned on both files so the copies cannot drift apart.
    const helperBody = 'return typeof v === "string" ? removeCountySuffix(v.trim().toLowerCase()).trim() : "";';
    expect(supportSrc).toContain(helperBody);
    expect(fs.readFileSync(path.join(__dirname, "..", "..", "server", "ai", "tools.ts"), "utf8")).toContain(helperBody);
  });
});
