/**
 * A support card's approval posts the reply the card SHOWS — founder decision
 * 2026-12-19 ("support runs itself; I don't want to address every ticket").
 *
 * The defect this pins: the card's "Resolve Ticket" recommendation mapped onto
 * sophie_csm:resolve_stale_ticket, which (a) refused every approval because the
 * card's payload carried no orgId for the confidence cascade, and (b) had it
 * run, would have answered an escalated question with a canned "following up,
 * I'll close this" note the founder never saw. The fix routes the class's
 * recommendation to sophie_csm:post_drafted_reply, which posts exactly the
 * card's drafted reply or refuses.
 *
 * Three layers, each driven through real code:
 *   1. the executor, through the real executeAction (cascade mocked to pass);
 *   2. the shared dispatch map the approve tap AND the default job use;
 *   3. this file's companion, supportCardApprovalInbox.test.ts, drives
 *      decisionsInboxService.createFromEscalation and approve.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const cascade = vi.fn(async () => ({ status: "resolved", finalConfidence: 90 }));
vi.mock("../../server/services/confidenceCascadeV14", () => ({
  confidenceCascadeService: { resolve: cascade },
}));
vi.mock("../../server/utils/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

const posted: Array<Record<string, unknown>> = [];
let postResult: { posted: boolean; detail: string } = { posted: true, detail: "ok" };
vi.mock("../../server/services/customerComms/supportReply", () => ({
  postAgentSupportReply: vi.fn(async (reply: Record<string, unknown>) => {
    posted.push(reply);
    return postResult;
  }),
}));

vi.mock("../../server/db", () => ({
  db: {
    query: {},
    insert: () => ({ values: () => ({ returning: async () => [{ id: 1 }] }) }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  },
}));

const mod = await import("../../server/services/agentActionExecutors");
const { executeAction, hasExecutor, isSignificantAction } = mod as unknown as {
  executeAction: (ctx: Record<string, unknown>) => Promise<{ success: boolean; detail: string }>;
  hasExecutor: (a: string, b: string) => boolean;
  isSignificantAction: (a: string) => boolean;
};
const {
  RECOMMENDATION_EXECUTORS,
  CLASS_RECOMMENDED_ACTION,
  structuralDefaultApplyVerdict,
  defaultApplyStateForCard,
} = await import("../../shared/decisions/defaultApply");

const DRAFT = "Hi Dana — your county import is finished; the 212 parcels are on the Map door now.";

function approveWith(input: Record<string, unknown>) {
  const exec = RECOMMENDATION_EXECUTORS[CLASS_RECOMMENDED_ACTION.support_escalation];
  return executeAction({ agentCodename: exec.agent, actionName: exec.action, input, triggeredBy: "approval" });
}

beforeEach(() => {
  posted.length = 0;
  postResult = { posted: true, detail: "ok" };
  cascade.mockClear();
});

describe("the support card's recommendation is the card's own drafted reply", () => {
  it("maps to post_drafted_reply, a registered executor, never the canned stale-ticket follow-up", () => {
    const exec = RECOMMENDATION_EXECUTORS[CLASS_RECOMMENDED_ACTION.support_escalation];
    expect(exec).toEqual({ agent: "sophie_csm", action: "post_drafted_reply" });
    expect(hasExecutor(exec.agent, exec.action)).toBe(true);
    expect(structuralDefaultApplyVerdict("support_escalation").executor).toEqual(exec);
  });

  it("is a gated, customer-visible action — the confidence cascade runs before it", async () => {
    expect(isSignificantAction("post_drafted_reply")).toBe(true);
    await approveWith({ ticketId: 11, orgId: 7, reply: DRAFT });
    expect(cascade).toHaveBeenCalledTimes(1);
  });

  it("posts EXACTLY the drafted reply, in the ticket's own org, and says what it did", async () => {
    const r = await approveWith({ ticketId: 11, orgId: 7, reply: DRAFT });
    expect(r.success).toBe(true);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ ticketId: 11, organizationId: 7, content: DRAFT, resolveTicket: true });
    expect(r.detail).toMatch(/posted to ticket #11/);
  });

  it("refuses — posting nothing — when the card carries no drafted reply", async () => {
    for (const reply of [undefined, "", "   "]) {
      const r = await approveWith({ ticketId: 11, orgId: 7, ...(reply === undefined ? {} : { reply }) });
      expect(r.success).toBe(false);
      expect(r.detail).toMatch(/no drafted reply/i);
    }
    expect(posted).toHaveLength(0);
  });

  it("refuses without an organization (the cascade cannot run) and without a ticket", async () => {
    const noOrg = await approveWith({ ticketId: 11, reply: DRAFT });
    expect(noOrg.success).toBe(false);
    const noTicket = await approveWith({ orgId: 7, reply: DRAFT });
    expect(noTicket.success).toBe(false);
    expect(posted).toHaveLength(0);
  });

  it("reports the writer's refusal rather than a success when nothing was posted", async () => {
    postResult = { posted: false, detail: "supportReply: ticket #11 not found in org 7" };
    const r = await approveWith({ ticketId: 11, orgId: 7, reply: DRAFT });
    expect(r.success).toBe(false);
    expect(r.detail).toMatch(/not found in org 7/);
  });
});

describe("only a card with a drafted reply can ever be applied by default", () => {
  const ON = { enabled: true, afterDays: 2, okWhileAway: false };

  it("a card carrying the recommendation and its reply is default-applicable", () => {
    expect(
      defaultApplyStateForCard("support_escalation", { action: "resolve", ticketId: 11, orgId: 7, reply: DRAFT }, ON),
    ).toEqual({ afterDays: 2, okWhileAway: false });
  });

  it("a draftless card (no recommendation written) is never default-applied", () => {
    expect(defaultApplyStateForCard("support_escalation", { ticketId: 11, orgId: 7 }, ON)).toBeNull();
  });
});
