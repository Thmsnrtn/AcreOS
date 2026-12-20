/**
 * Companion to supportCardApprovalPostsDraft.test.ts: the decisions inbox
 * writes the support card so that its approval sends exactly what it shows
 * (founder decision 2026-12-19), and a draftless card's approval refuses
 * BEFORE the approved write so the card stays open.
 *
 * Drives the real decisionsInboxService.createFromEscalation and approve with
 * the database, resolver and executor registry mocked.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/services/founderInterruptArbiter", () => ({
  arbitrateFounderInterrupt: vi.fn(async (req: any) => ({
    outcome: "deliver",
    interruptClass: req.interruptClass,
    reason: "within budget",
    quietHoursActive: false,
    budget: { used: 0, limit: 5 },
    deferUntil: null,
  })),
  recordDeferredInterrupt: vi.fn(async () => null),
}));

const executeAction = vi.fn(async (_ctx: Record<string, unknown>) => ({ success: true, detail: "posted" }));
vi.mock("../../server/services/agentActionExecutors", () => ({
  executeAction: (ctx: any) => executeAction(ctx),
  hasExecutor: vi.fn((agent: string, action: string) => agent === "sophie_csm" && action === "post_drafted_reply"),
}));

let resolution: { autoResolved: boolean; geniusResponse?: string | null; geniusConfidence?: number } = {
  autoResolved: false,
};
vi.mock("../../server/services/customerSupportAutoResolver", () => ({
  customerSupportAutoResolver: { attemptResolution: vi.fn(async () => resolution) },
}));

const INSERTED: Array<Record<string, any>> = [];
const UPDATES: Array<Record<string, any>> = [];
const FIND_FIRST: Record<string, any> = {};
vi.mock("../../server/db", () => ({
  db: {
    query: {
      supportTickets: { findFirst: vi.fn(async () => FIND_FIRST.supportTickets ?? null) },
      decisionsInboxItems: { findFirst: vi.fn(async () => FIND_FIRST.decisionsInboxItems ?? null) },
    },
    insert: () => ({
      values: (row: Record<string, any>) => ({
        returning: async () => {
          const withId = { id: INSERTED.length + 1, ...row };
          INSERTED.push(withId);
          return [withId];
        },
      }),
    }),
    update: () => ({
      set: (v: Record<string, any>) => ({
        where: () => {
          UPDATES.push(v);
          const p: any = Promise.resolve();
          p.returning = async () => [{ id: 5 }];
          return p;
        },
      }),
    }),
  },
}));

const { decisionsInboxService } = await import("../../server/services/decisionsInbox");
// The text a draftless card shows (decisionsInbox.ts SUPPORT_NO_DRAFT_PLACEHOLDER).
const SUPPORT_NO_DRAFT_PLACEHOLDER = "Review ticket and respond to customer.";

const DRAFT = "Hi Dana — your county import is finished; the 212 parcels are on the Map door now.";

beforeEach(() => {
  INSERTED.length = 0;
  UPDATES.length = 0;
  executeAction.mockClear();
  resolution = { autoResolved: false };
  for (const k of Object.keys(FIND_FIRST)) delete FIND_FIRST[k];
  FIND_FIRST.supportTickets = { id: 11, subject: "Import stuck", category: "general", organizationId: 7 };
});

describe("createFromEscalation writes a card whose approval sends what it shows", () => {
  it("a drafted reply rides as payload.reply, identical to the text the card shows", async () => {
    await decisionsInboxService.createFromEscalation(11, { draftResponse: DRAFT, confidenceScore: 55 });
    const card = INSERTED[0];
    expect(card.recommendedAction).toBe(DRAFT);
    expect(card.actionPayload).toMatchObject({ action: "resolve", ticketId: 11, orgId: 7, reply: DRAFT });
    expect(card.actionPayload.reply).toBe(card.recommendedAction);
  });

  it("the genius second opinion's draft wins over the first draft — and it is what gets sent", async () => {
    resolution = { autoResolved: false, geniusResponse: "  A better answer.  ", geniusConfidence: 70 };
    await decisionsInboxService.createFromEscalation(11, { draftResponse: DRAFT, confidenceScore: 55 });
    expect(INSERTED[0].recommendedAction).toBe("A better answer.");
    expect(INSERTED[0].actionPayload.reply).toBe("A better answer.");
  });

  it("no draft: the placeholder is shown, nothing sendable rides, and no recommendation is written", async () => {
    await decisionsInboxService.createFromEscalation(11, {
      confidenceScore: 0,
      actionPayload: { ticketId: 11, reason: "angry", summary: "s", diagnosticBundle: "attached" },
    });
    const card = INSERTED[0];
    expect(card.recommendedAction).toBe(SUPPORT_NO_DRAFT_PLACEHOLDER);
    expect(card.actionPayload.reply).toBeUndefined();
    expect(card.actionPayload.action).toBeUndefined();
    // The caller's context survives, and the cascade's org is always present.
    expect(card.actionPayload).toMatchObject({ reason: "angry", orgId: 7, ticketId: 11 });
  });

  it("a caller cannot smuggle the placeholder in as a draft", async () => {
    await decisionsInboxService.createFromEscalation(11, { draftResponse: SUPPORT_NO_DRAFT_PLACEHOLDER });
    expect(INSERTED[0].actionPayload.reply).toBeUndefined();
  });
});

// Founder ruling 2026-12-19, recorded with the auto-send confirmation: support
// auto-send excludes any class touching billing, legal, or account standing.
// The card still carries its recommendation and reply — the founder's tap
// sends it — but it is marked so the default-apply job never does.
describe("billing, legal and account-standing support cards are kept for the founder", () => {
  const excludedOf = () => INSERTED[0].contextBundle?.defaultApplyExcluded;

  it("a billing ticket's card is marked, and its tap still carries the reply", async () => {
    FIND_FIRST.supportTickets = { id: 11, subject: "Charged twice", category: "billing", organizationId: 7 };
    await decisionsInboxService.createFromEscalation(11, { draftResponse: DRAFT, confidenceScore: 55 });
    expect(excludedOf()).toBe("a billing ticket");
    expect(INSERTED[0].actionPayload).toMatchObject({ action: "resolve", reply: DRAFT });
  });

  it("a legal ticket's card is marked (the intake classifier, not a second list)", async () => {
    FIND_FIRST.supportTickets = { id: 11, subject: "Formal notice", description: "This is a cease and desist.", category: "general", organizationId: 7 };
    await decisionsInboxService.createFromEscalation(11, { draftResponse: DRAFT, confidenceScore: 55 });
    expect(excludedOf()).toMatch(/legal or compliance ticket/);
  });

  it("an account-standing ticket's card is marked", async () => {
    FIND_FIRST.supportTickets = { id: 11, subject: "Please cancel my subscription", category: "general", organizationId: 7 };
    await decisionsInboxService.createFromEscalation(11, { draftResponse: DRAFT, confidenceScore: 55 });
    expect(excludedOf()).toBe("a ticket about the account's standing");
  });

  it("an ordinary ticket's card is not marked (positive control)", async () => {
    await decisionsInboxService.createFromEscalation(11, { draftResponse: DRAFT, confidenceScore: 55 });
    expect(excludedOf()).toBeUndefined();
  });
});

describe("approve on a support card", () => {
  it("dispatches post_drafted_reply with the reply and the ticket's org", async () => {
    FIND_FIRST.decisionsInboxItems = {
      id: 5,
      itemType: "support_escalation",
      recommendedAction: DRAFT,
      recommendedActionLabel: "Send this reply",
      actionPayload: { action: "resolve", ticketId: 11, orgId: 7, reply: DRAFT },
      organizationId: 7,
      sourceTicketId: 11,
    };
    const r = await decisionsInboxService.approve(5);
    expect(r).toMatchObject({ executed: true, succeeded: true });
    expect(executeAction).toHaveBeenCalledTimes(1);
    expect(executeAction.mock.calls[0][0]).toMatchObject({
      agentCodename: "sophie_csm",
      actionName: "post_drafted_reply",
      input: { ticketId: 11, orgId: 7, reply: DRAFT },
    });
  });

  it("a draftless card refuses BEFORE the approved write — the card stays open, nothing runs", async () => {
    FIND_FIRST.decisionsInboxItems = {
      id: 6,
      itemType: "support_escalation",
      recommendedAction: SUPPORT_NO_DRAFT_PLACEHOLDER,
      actionPayload: { ticketId: 11, orgId: 7, action: "resolve" },
      organizationId: 7,
      sourceTicketId: 11,
    };
    const r = await decisionsInboxService.approve(6);
    expect(r).toMatchObject({ executed: false, succeeded: false });
    expect(r.detail).toMatch(/no drafted reply/i);
    expect(UPDATES).toHaveLength(0);
    expect(executeAction).not.toHaveBeenCalled();
  });

  it("the default job is refused the same way on a draftless card", async () => {
    FIND_FIRST.decisionsInboxItems = {
      id: 7,
      itemType: "support_escalation",
      actionPayload: { ticketId: 11, orgId: 7, action: "resolve", reply: "   " },
      organizationId: 7,
    };
    const r = await decisionsInboxService.approve(7, undefined, { afterDays: 3 });
    expect(r.executed).toBe(false);
    expect(UPDATES).toHaveLength(0);
    expect(executeAction).not.toHaveBeenCalled();
  });
});
