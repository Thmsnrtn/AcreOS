/**
 * AI-DEF-3 — commissions are invisible to Pax (agent_investor criterion (c)).
 *
 * Proves, by EXECUTING get_commission_summary through executeTool against the
 * real figure assembly (only the stored-records seam is mocked): the exact
 * recorded cents come back; the organization is the session's, never a model
 * argument; a net appears only where the org's split was applied; an org with
 * nothing saved gets an honest statement and no figure; and the tool is a read
 * (no approval, no money path), registered at every point the pattern requires.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

const H = vi.hoisted(() => ({
  ratesSaved: true,
  splitSaved: true,
  summaryCalls: [] as Array<[number, number]>,
  summaries: [] as any[],
}));

vi.mock("../../server/services/commissionService", () => ({
  hasCommissionConfig: vi.fn(async () => H.ratesSaved),
  hasSplitConfig: vi.fn(async () => H.splitSaved),
  getAgentCommissionSummaries: vi.fn(async (orgId: number, year: number) => {
    H.summaryCalls.push([orgId, year]);
    return H.summaries;
  }),
}));
vi.mock("../../server/utils/clock", async (importOriginal) => {
  const actual = await importOriginal<any>();
  const now = () => new Date("2026-12-04T12:00:00Z");
  return { ...actual, clock: { ...actual.clock, now, nowMs: () => now().getTime() } };
});
// Added 2026-12-28: the year and the closing days follow the account's own time zone.
vi.mock("../../server/utils/orgTimeZone", () => ({ resolveOrgTimeZone: vi.fn(async () => "America/Chicago") }));
vi.mock("../../server/services/paxControls", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  getPaxControls: vi.fn(async () => ({
    stance: "ask_before_sending",
    leadScoring: true, borrowerReminders: true, inboxDrafts: true,
    rails: { records: { leads: "act_and_report", properties: "act_and_report", deals: "act_and_report", tasks: "act_and_report", follow_ups: "act_and_report", account: "act_and_report" }, sends: "ask" },
    limits: { asksPerDay: null, creditSpendPerDay: null, browseCallsPerDay: null, batchRowsPerDay: null },
    members: {}, mySites: [], paused: false, pausedUntil: null, pausedBy: null, checkFailed: false, timezone: "America/Chicago",
  })),
}));
vi.mock("../../server/middleware/roleScope", () => ({ userHasScope: vi.fn(async () => true) }));

import { executeTool, toolDefinitions, PAUSE_SAFE_TOOLS, getToolsForRole } from "../../server/ai/tools";
import { supportToolDefinitions, PAUSE_SAFE_SUPPORT_TOOLS } from "../../server/ai/supportAgent";
import { APPROVAL_REQUIRED_TOOLS } from "../../server/services/approvalKernel";
import { INTENT_META } from "../../server/services/appIntents/intentScopes";
import { getToolsForRoleFromRegistry } from "../../server/services/appIntents";
import { groupForTool } from "../../shared/pax-controls";
import { stripComments } from "../helpers/stripComments";

const org = { id: 7, name: "Org", ownerId: "u" } as any;
const src = (rel: string) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

const record = (over: Record<string, unknown> = {}) => ({
  id: "c1", organizationId: 7, teamMemberId: 3, dealId: 60,
  dealClosedAt: new Date("2026-11-20T00:00:00Z"),
  salePrice: 32_000_000, commissionRatePercent: 3, commissionAmountCents: 960_000,
  flatBonusCents: 0, totalOwedCents: 960_000, paidCents: 500_000, status: "partial",
  createdAt: new Date(), updatedAt: new Date(),
  splitApplied: true, splitAgentNetCents: 582_180,
  ...over,
});
const summary = (records: any[], over: Record<string, unknown> = {}) => ({
  teamMemberId: 3, displayName: "Tamara Agent", email: "tamara@example.com",
  ytdDeals: records.length, ytdSaleVolumeCents: records.reduce((s, r) => s + r.salePrice, 0),
  ytdOwedCents: records.reduce((s, r) => s + r.totalOwedCents, 0),
  ytdPaidCents: records.reduce((s, r) => s + r.paidCents, 0),
  ytdOutstandingCents: records.reduce((s, r) => s + r.totalOwedCents - r.paidCents, 0),
  currentTier: null, records,
  ytdAgentNetCents: records.reduce((s, r) => s + (r.splitApplied ? r.splitAgentNetCents ?? 0 : 0), 0),
  ytdSplitApplied: records.some((r) => r.splitApplied),
  ...over,
});

beforeEach(() => {
  H.ratesSaved = true; H.splitSaved = true; H.summaryCalls = []; H.summaries = [];
});

describe("what Pax now reads", () => {
  it("returns the recorded owed / paid / outstanding / net, in exact cents and dollars", async () => {
    H.summaries = [summary([record()])];
    const r = await executeTool("get_commission_summary", {}, org);
    expect(r.success).toBe(true);
    expect(r.data.coverage).toMatch(/^Coverage:/);
    expect(r.data.coverage).toMatch(/does not include any other account's deals or commissions/);
    expect(r.data.year).toBe(2026);
    expect(r.data.agents).toEqual([
      expect.objectContaining({
        name: "Tamara Agent", dealsClosed: 1,
        owedCents: 960_000, owed: "$9,600.00",
        paidCents: 500_000, paid: "$5,000.00",
        outstandingCents: 460_000, outstanding: "$4,600.00",
        agentNetCents: 582_180, agentNet: "$5,821.80",
      }),
    ]);
    expect(r.data.records).toEqual([
      expect.objectContaining({ dealId: 60, salePrice: "$320,000.00", ratePercent: 3, totalOwed: "$9,600.00", status: "partial", agentNet: "$5,821.80" }),
    ]);
    expect(JSON.stringify(r.data)).not.toContain("tamara@example.com");
  });

  it("the organization is the session's, never a model argument", async () => {
    H.summaries = [summary([record()])];
    await executeTool("get_commission_summary", { organization_id: 999, orgId: 999, year: 2025 }, org);
    expect(H.summaryCalls).toEqual([[7, 2025]]);
  });

  it("a net after split is reported only where a split was applied — never invented", async () => {
    H.summaries = [summary([record({ splitApplied: undefined, splitAgentNetCents: undefined })])];
    const r = await executeTool("get_commission_summary", {}, org);
    expect(r.data.agents[0]).toMatchObject({ owedCents: 960_000, agentNetCents: null, agentNet: null });
    expect(r.data.records[0].agentNet).toBeNull();
  });

  it("an org with no saved rates and no records gets a statement and no figure", async () => {
    H.ratesSaved = false; H.splitSaved = false;
    H.summaries = [summary([])];
    const r = await executeTool("get_commission_summary", {}, org);
    expect(r.success).toBe(true);
    expect(r.data.ratesConfigured).toBe(false);
    expect(r.data.statement).toMatch(/No commission rates are saved/);
    expect(r.data.agents).toEqual([]);
    expect(r.data.records).toEqual([]);
  });

  it("saved rates but nothing closed says no commission is recorded, not zero dollars", async () => {
    H.summaries = [summary([])];
    const r = await executeTool("get_commission_summary", {}, org);
    expect(r.data.statement).toMatch(/No commission is recorded for 2026/);
    expect(r.data.agents).toEqual([]);
  });

  it("refuses an impossible year in plain words rather than reading a different one", async () => {
    const r = await executeTool("get_commission_summary", { year: 1850 }, org);
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/not one I can read commissions for/);
    expect(H.summaryCalls).toEqual([]);
  });
});

describe("it is a read, registered everywhere the pattern requires", () => {
  const TOOL = "get_commission_summary";
  const VIEW = "get_commission_summary_view";
  it("pause-safe, not approval-gated, a look", () => {
    expect(toolDefinitions[TOOL]).toBeDefined();
    expect(PAUSE_SAFE_TOOLS.has(TOOL)).toBe(true);
    expect(APPROVAL_REQUIRED_TOOLS.has(TOOL)).toBe(false);
    expect(groupForTool(TOOL)).toBe("looks_and_drafts");
    expect(toolDefinitions[TOOL].description).toMatch(/never records or pays/);
  });
  it("sits behind the Finance door on the financial_read scope", () => {
    expect(INTENT_META[TOOL]).toEqual({ door: "finance", scope: "financial_read" });
  });
  it("the support-path twin exists and is pause-safe", () => {
    expect(supportToolDefinitions[VIEW]).toBeDefined();
    expect(PAUSE_SAFE_SUPPORT_TOOLS.has(VIEW)).toBe(true);
  });
  it("an executive reaches it on both role maps; a narrow acquisitions role does not", () => {
    for (const role of ["executive", "assistant"]) {
      expect(getToolsForRole(role).map((t) => t.function.name), `legacy ${role}`).toContain(TOOL);
      expect(getToolsForRoleFromRegistry(role).map((t) => t.function.name), `registry ${role}`).toContain(TOOL);
    }
    expect(getToolsForRole("acquisitions").map((t) => t.function.name)).not.toContain(TOOL);
    expect(getToolsForRoleFromRegistry("acquisitions").map((t) => t.function.name)).not.toContain(TOOL);
  });
  it("the module cannot reach a write or money path", () => {
    const code = stripComments(src("server/ai/commissionTools.ts"));
    expect(code).not.toMatch(/recordDealCommission|recordCommissionPayment|saveCommissionConfig|saveSplitConfig|stripe|sendEmail|smsService/i);
  });
});
