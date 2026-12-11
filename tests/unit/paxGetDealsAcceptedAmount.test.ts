/**
 * AI-DEF-3 — Pax's `get_deals` tool result must carry `acceptedAmount`.
 *
 * The journey walk (org 193) caught Pax telling the operator, after calling
 * get_deals: "No 'accepted amount' is tracked in the pipeline" / "not a
 * separate 'accepted amount' field" — while deals 59/60/61 on that same org
 * carried acceptedAmount $320,000 / $320,000 / $255,000, the very field the
 * commission seam prices off. Root cause: the get_deals executor in
 * server/ai/tools.ts mapped only id/type/status/offerAmount/propertyId and
 * dropped acceptedAmount, so Pax generalised the tool result's absence into
 * a false data-model claim. The MCP sibling (server/mcp/index.ts) already
 * surfaces the field; this suite pins the chat executor to the same shape.
 *
 * Contract: a deal WITH an accepted amount surfaces its exact stored value
 * (the Drizzle numeric column's string representation, passed through
 * verbatim — never coerced); a deal WITHOUT one surfaces `null` — the key
 * is present and honest, never a fabricated 0 and never omitted.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({
  getPaxControls: vi.fn(async () => ({
    stance: "ask_before_sending" as const,
    leadScoring: true,
    borrowerReminders: true,
    inboxDrafts: true,
    paused: false,
    pausedUntil: null as Date | null,
    pausedBy: null,
    checkFailed: false,
    timezone: "America/Chicago",
  })),
  proposePendingAction: vi.fn(async (input: any) => ({ id: 91, status: "pending", ...input })),
  getDeals: vi.fn(async (_orgId: number) => [] as any[]),
}));

vi.mock("../../server/services/paxControls", async (orig) => ({
  ...(await orig<typeof import("../../server/services/paxControls")>()),
  getPaxControls: H.getPaxControls,
}));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/websocket", () => ({ wsServer: { broadcastToOrg: vi.fn() } }));
vi.mock("../../server/services/approvalKernel", () => ({
  APPROVAL_REQUIRED_TOOLS: new Set(["send_email", "send_sms"]),
  proposePendingAction: H.proposePendingAction,
  pendingActionArtifact: (row: any) => ({ pendingApproval: true, pendingActionId: row.id, toolName: row.toolName }),
}));
vi.mock("../../server/storage", () => ({ storage: {}, db: {} }));
// DEFECT-0171: get_deals reads the whole book through listDealsForPax.
vi.mock("../../server/storage/paxToolReads", () => ({ listDealsForPax: H.getDeals }));
vi.mock("../../server/ai/supportAgent", () => ({ createSupportTicket: vi.fn() }));
vi.mock("../../server/services/supportNotifications", () => ({ notifyFounderOfTicket: vi.fn(async () => undefined) }));
vi.mock("../../server/utils/permissions", () => ({
  getPermissionsForRole: (r: string) => ({
    viewOnlyAssignedLeads: r === "va" || r === "viewer",
    canImportData: r === "owner" || r === "admin",
    canExportData: r === "owner" || r === "admin",
    canManageTeam: r === "owner" || r === "admin",
    canManageBilling: r === "owner",
    canAssignLeads: r === "owner" || r === "admin",
    canEditLeads: r !== "viewer",
  }),
  getRoleLabel: (r: string) => r,
}));
vi.mock("../../server/services/autonomyGuardrails", () => ({
  checkSendRateLimit: vi.fn(),
  checkTcpaBeforeSend: vi.fn(),
  recordAutonomousSend: vi.fn(),
}));
vi.mock("../../server/services/emailService", () => ({ emailService: {} }));
vi.mock("../../server/services/smsService", () => ({ smsService: {}, sendOrgSMS: vi.fn() }));
vi.mock("../../server/services/aiContextAggregator", () => ({
  getSystemContext: vi.fn(),
  formatContextForAI: vi.fn(),
  invalidateContextCache: vi.fn(),
}));
vi.mock("../../server/services/parcel", () => ({ lookupParcelByAPN: vi.fn() }));
vi.mock("../../server/services/aiOfferService", () => ({ generateOfferSuggestions: vi.fn(), generateOfferLetter: vi.fn() }));
vi.mock("../../server/services/comps", () => ({ getComparableProperties: vi.fn() }));
vi.mock("../../server/services/data-source-broker", () => ({ DataSourceBroker: class {} }));
vi.mock("../../server/services/propertyEnrichment", () => ({ propertyEnrichmentService: {} }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/ai/validators", () => ({ validateAtlasOutput: vi.fn(), AtlasOutputType: {} }));

import { executeTool } from "../../server/ai/tools";

const org = { id: 193, name: "Walk Org", ownerId: "owner_1", subscriptionTier: "pro" } as any;

beforeEach(() => {
  vi.clearAllMocks();
  H.getDeals.mockResolvedValue([
    {
      id: 59,
      type: "wholesale",
      status: "accepted",
      offerAmount: "300000.00",
      acceptedAmount: "320000.00",
      propertyId: 101,
    },
    {
      id: 62,
      type: "wholesale",
      status: "offer_made",
      offerAmount: "150000.00",
      acceptedAmount: null,
      propertyId: 102,
    },
  ]);
});

describe("get_deals surfaces acceptedAmount (AI-DEF-3)", () => {
  it("a deal with an accepted amount surfaces its exact stored value", async () => {
    const r: any = await executeTool("get_deals", {}, org);
    expect(r.success).toBe(true);
    expect(H.getDeals).toHaveBeenCalledWith(193, { type: undefined, status: undefined, limit: undefined });
    const deal59 = r.data.find((d: any) => d.id === 59);
    expect(deal59).toBeDefined();
    // Exact stored representation of the numeric column — the value the
    // commission seam prices off — passed through, never coerced.
    expect(deal59.acceptedAmount).toBe("320000.00");
    expect(deal59.offerAmount).toBe("300000.00");
  });

  it("a deal without an accepted amount surfaces null — present, honest, never 0", async () => {
    const r: any = await executeTool("get_deals", {}, org);
    expect(r.success).toBe(true);
    const deal62 = r.data.find((d: any) => d.id === 62);
    expect(deal62).toBeDefined();
    expect("acceptedAmount" in deal62).toBe(true);
    expect(deal62.acceptedAmount).toBeNull();
    expect(deal62.acceptedAmount).not.toBe(0);
    expect(deal62.acceptedAmount).not.toBe("0");
  });
});
