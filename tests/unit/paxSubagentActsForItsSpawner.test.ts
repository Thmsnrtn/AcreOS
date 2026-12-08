/**
 * A Pax helper acts for the person who started it: no more, no less.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 * `spawn_subagent` runs a nested Pax turn through `processChat(prompt, org,
 * "pax_subagent", …)`. That third argument is the turn's user id, and it was
 * also what every tool call inside the helper was judged as. "pax_subagent" is
 * on no team, so:
 *  - every scoped tool the helper tried was refused (`userHasScope` finds no
 *    team row), so research delegated to a helper could not read a deal or a
 *    property, even for the owner;
 *  - the calling member's own Pax narrowing (`effectiveControlsForMember`)
 *    found no override for "pax_subagent" and handed back the org's wider
 *    grant.
 *
 * ── THE RULE ────────────────────────────────────────────────────────────────
 * The helper's conversation is still filed under "pax_subagent", but its tool
 * calls carry the spawner's identity (`actingUserId`), and an unidentified
 * spawner (a scheduled run) yields an unidentified helper, the same standing
 * the spawner had.
 *
 * ── WHAT THIS PINS ──────────────────────────────────────────────────────────
 * 1. Behaviour, through the real executeTool: the spawner's id reaches the
 *    helper, and no id reaches it as null.
 * 2. processChat's side, by TypeScript parse of server/ai/executive.ts (a
 *    behavioural drive would need a provider client and the whole tool
 *    registry): every `ExecuteToolOptions` literal sets `userId` from
 *    `actingUserId` for a sub-agent, and every `executeTool(` call in the file
 *    passes one of those literals. A comment naming the rule does not count.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const H = vi.hoisted(() => ({
  controls: {
    stance: "ask_before_sending" as const,
    leadScoring: true,
    borrowerReminders: true,
    inboxDrafts: true,
    paused: false,
    pausedUntil: null as Date | null,
    pausedBy: null,
    checkFailed: false,
    timezone: "America/Chicago",
  },
  insertValues: vi.fn(async () => undefined),
  processChat: vi.fn(async () => ({ response: "sub-agent reply", conversationId: 42 })),
}));
vi.mock("../../server/services/paxControls", async (orig) => ({
  ...(await orig<typeof import("../../server/services/paxControls")>()),
  getPaxControls: vi.fn(async () => H.controls),
}));
vi.mock("../../server/db", () => ({
  db: { insert: vi.fn(() => ({ values: H.insertValues })) },
}));
vi.mock("../../server/websocket", () => ({ wsServer: { broadcastToOrg: vi.fn() } }));
vi.mock("../../server/services/approvalKernel", () => ({
  APPROVAL_REQUIRED_TOOLS: new Set(["send_email", "send_sms"]),
  proposePendingAction: vi.fn(async (input: any) => ({ id: 91, status: "pending", ...input })),
  pendingActionArtifact: (row: any) => ({ pendingApproval: true, pendingActionId: row.id, toolName: row.toolName }),
}));
vi.mock("../../server/storage", () => ({ storage: { getLeads: vi.fn(async () => []) }, db: {} }));
vi.mock("../../server/services/paxAccountReads", () => ({}));
vi.mock("../../server/ai/supportAgent", () => ({ createSupportTicket: vi.fn(async () => ({ id: 1 })) }));
vi.mock("../../server/services/supportNotifications", () => ({ notifyFounderOfTicket: vi.fn(async () => undefined) }));
vi.mock("../../server/ai/executive", () => ({ processChat: H.processChat }));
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

const org = { id: 7, name: "Pax Land", ownerId: "owner_1", subscriptionTier: "pro" } as any;

beforeEach(() => {
  vi.clearAllMocks();
  H.controls.paused = false;
});

describe("spawn_subagent hands the helper its spawner's identity", () => {
  it("a member's helper acts as that member", async () => {
    const result = await executeTool("spawn_subagent", { prompt: "research this parcel" }, org, { userId: "member_9" });
    expect(result.success, String(result.error)).toBe(true);
    expect(H.processChat).toHaveBeenCalledTimes(1);
    const call = H.processChat.mock.calls[0] as unknown as [string, unknown, string, Record<string, unknown>];
    // The conversation stays filed apart from the member's own history.
    expect(call[2]).toBe("pax_subagent");
    expect(call[3].actingUserId).toBe("member_9");
    expect(call[3].subAgentDepth).toBe(1);
  });

  it("an unidentified spawner yields an unidentified helper, not a borrowed name", async () => {
    const result = await executeTool("spawn_subagent", { prompt: "research this parcel" }, org, { origin: "scheduled" });
    expect(result.success, String(result.error)).toBe(true);
    const call = H.processChat.mock.calls[0] as unknown as [string, unknown, string, Record<string, unknown>];
    expect(call[3].actingUserId).toBeNull();
  });
});

describe("processChat judges a helper's tool calls as its spawner", () => {
  const ROOT = path.resolve(__dirname, "../..");
  const file = path.join(ROOT, "server/ai/executive.ts");
  const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);

  const optionLiterals: { name: string; userId: string | null }[] = [];
  const toolCalls: { line: number; fourth: string | null }[] = [];
  const visit = (n: ts.Node) => {
    if (
      ts.isVariableDeclaration(n) &&
      n.type && n.type.getText(sf) === "ExecuteToolOptions" &&
      n.initializer && ts.isObjectLiteralExpression(n.initializer)
    ) {
      let userId: string | null = null;
      for (const p of n.initializer.properties) {
        if (ts.isPropertyAssignment(p) && p.name.getText(sf) === "userId") userId = p.initializer.getText(sf);
        if (ts.isShorthandPropertyAssignment(p) && p.name.getText(sf) === "userId") userId = "userId";
      }
      optionLiterals.push({ name: n.name.getText(sf), userId });
    }
    if (ts.isCallExpression(n) && n.expression.getText(sf) === "executeTool") {
      toolCalls.push({
        line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1,
        fourth: n.arguments[3] ? n.arguments[3].getText(sf) : null,
      });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);

  it("reads a real population (vacuity floors)", () => {
    // processChat and processChatStream each build one.
    expect(optionLiterals.length).toBeGreaterThanOrEqual(2);
    expect(toolCalls.length).toBeGreaterThanOrEqual(4);
  });

  it("every ExecuteToolOptions literal takes userId from actingUserId for a sub-agent", () => {
    for (const o of optionLiterals) {
      expect(o.userId, `${o.name} sets no userId`).not.toBeNull();
      expect(o.userId!.replace(/\s+/g, " ")).toBe("options.subAgentDepth ? (options.actingUserId ?? undefined) : userId");
    }
  });

  it("every executeTool call in the file passes one of those literals", () => {
    const names = new Set(optionLiterals.map((o) => o.name));
    for (const c of toolCalls) {
      expect(c.fourth, `executeTool at executive.ts:${c.line} passes no options`).not.toBeNull();
      expect(names.has(c.fourth!), `executeTool at executive.ts:${c.line} passes ${c.fourth}`).toBe(true);
    }
  });
});
