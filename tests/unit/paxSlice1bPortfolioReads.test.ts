/**
 * PF-11 Slice 1b, batch 5 — the portfolio read variants.
 *
 * Five portfolio reads on the chat path (get_properties,
 * get_property_details, get_cashflow_summary, get_deals, get_tasks) each
 * gained a read-only support variant under a distinct name
 * (<chat name>_view — the registries key one dispatch per tool name, so
 * a variant never reuses the chat name). Each variant performs the SAME
 * read its chat twin performs: the same storage read with the same
 * filters and projection for the inventory / pipeline / task lists, the
 * same full-row return and refusal for the single-property read, and
 * the same org-pinned SQL aggregate units, labelled-books payload and
 * arithmetic validation for the cashflow summary. This suite pins the
 * registration at every point the pattern registers a support tool,
 * pins the batch's purpose-ledger determination (no variant case reads
 * lead or skip-trace records, so — unlike batch 4's person-adjacent
 * leads variants — no census DEBT registration is owed), and scans each
 * variant's case body for writes/sends (FD5: a variant is a read, never
 * an act).
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const PAIRS: ReadonlyArray<readonly [string, string]> = [
  ["get_properties", "get_properties_view"],
  ["get_property_details", "get_property_details_view"],
  ["get_cashflow_summary", "get_cashflow_summary_view"],
  ["get_deals", "get_deals_view"],
  ["get_tasks", "get_tasks_view"],
];

const ROW_SHAPES: Record<string, { family: string; objects: string[]; coverage: string }> = {
  get_properties_view: { family: "properties", objects: ["property"], coverage: "n/a" },
  get_property_details_view: { family: "properties", objects: ["property"], coverage: "n/a" },
  get_cashflow_summary_view: { family: "note_investor", objects: ["note"], coverage: "two_book" },
  get_deals_view: { family: "deals", objects: ["deal"], coverage: "n/a" },
  get_tasks_view: { family: "tasks", objects: ["task"], coverage: "n/a" },
};

function caseBody(src: string, fn: string, name: string): string {
  const start = src.indexOf(`export async function ${fn}(`);
  const fnBody = src.slice(start);
  const caseStart = fnBody.indexOf(`      case "${name}":`);
  if (caseStart < 0) throw new Error(`${name} case not found in ${fn}`);
  const rest = fnBody.slice(caseStart + 1);
  const next = rest.indexOf(`\n      case "`);
  return next < 0 ? rest : rest.slice(0, next);
}

describe("Slice 1b batch 5 — registration at every point", () => {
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
        family: ROW_SHAPES[view].family,
        objects: ROW_SHAPES[view].objects,
        coverage: ROW_SHAPES[view].coverage,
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

  it("no variant case is a purpose-ledger census candidate — no lead/skip-trace read, no DEBT entry (batch 5's determination, unlike batch 4)", () => {
    const directRead = /storage\.(get|find|search|list)\w*(Lead|Leads|SkipTrace|SkipTraces)\w*\(/;
    for (const [, view] of PAIRS) {
      const body = caseBody(supportSrc, "executeSupportTool", view);
      expect(directRead.test(body), `${view} must not read lead/skip-trace records`).toBe(false);
      expect(censusSrc, `${view} must not be DEBT-registered`).not.toContain(
        `"server/ai/supportAgent.ts case:${view}"`,
      );
    }
  });

  it("each variant case performs the same read as its chat twin, and writes/sends/creates nothing (FD5)", () => {
    const reads: Record<string, string[]> = {
      get_properties_view: ["storage.getProperties(", "sizeAcres", "listPrice", "marketValue"],
      get_property_details_view: ["storage.getProperty(", "toolRefusal("],
      get_cashflow_summary_view: ["activeNoteTotals", "activeAcquiredNoteTotals", "booksLabelled", "validateAtlasOutput", "AtlasOutputType.CASH_FLOW"],
      get_deals_view: ["storage.getDeals(", "offerAmount", "acceptedAmount"],
      get_tasks_view: ["storage.getTasks(", "dueDate"],
    };
    const banned = [".insert(", ".update(", ".delete(", "storage.create", "storage.update", "storage.delete", "createSupportTicket", "notifyFounder", "sendEmail", "sendSms", "recordPaxEffect"];
    for (const [, view] of PAIRS) {
      const body = caseBody(supportSrc, "executeSupportTool", view);
      for (const token of reads[view]) expect(body, `${view} must perform ${token}`).toContain(token);
      for (const token of banned) expect(body, `${view} must not contain ${token}`).not.toContain(token);
    }
  });

  it("get_cashflow_summary_view carries the chat twin's two-book coverage statement on its capability row", () => {
    const rowLine = capsSrc.split("\n").find((l) => l.startsWith(`  "get_cashflow_summary_view":`));
    expect(rowLine).toBeDefined();
    const row = JSON.parse(rowLine!.slice(rowLine!.indexOf(": ") + 2).replace(/,$/, ""));
    expect(row.coverage).toBe("two_book");
    expect(row.notCovered).toBe("It does not include tax certificates, deal pipeline amounts, or any other account's notes.");
  });

  it("get_property_details_view refuses exactly as its chat twin does when the property is not in the account", () => {
    const body = caseBody(supportSrc, "executeSupportTool", "get_property_details_view");
    expect(body).toContain('what: "No property with that number is in this account"');
    expect(body).toContain('unlock: "Search your properties by APN or address to find the one you mean"');
  });
});
