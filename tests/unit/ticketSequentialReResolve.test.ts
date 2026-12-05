/**
 * A ticket carries at most one STANDING Pax answer — across time, and across
 * every path that can write one.
 *
 * Two holes the concurrent-pass guard (ticketSingleStandingAnswer.realdb) did
 * not close:
 *
 *  1. SEQUENTIAL RE-RESOLVE. A second pass that STARTS after the first
 *     settled reads the attempts count the first left behind, so "has another
 *     pass settled since I started?" is false and it posted a second answer
 *     under the first. The settlement now refuses an answer while one stands.
 *
 *  2. THE ESCALATION PATH. decisionsInbox.createFromEscalation →
 *     customerSupportAutoResolver.attemptResolution inserted a reply and
 *     marked the ticket resolved with no lock and no check (twice: the direct
 *     path and Genius Mode). Both now settle through the same function.
 *
 * Nothing here mocks the settlement or the resolver: an in-memory ticket
 * stands behind a fake row-locking transaction, and the real chain runs on it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, any>;
const store: { ticket: Row; messages: Row[]; cards: Row[]; geniusModelCalls: number } = {
  ticket: {},
  messages: [],
  cards: [],
  geniusModelCalls: 0,
};

function freshTicket(over: Row = {}): Row {
  return {
    id: 7,
    organizationId: 1,
    subject: "Where is my note?",
    category: "general",
    status: "open",
    resolvedBy: null,
    resolution: null,
    resolvedAt: null,
    aiResolutionAttempts: 0,
    organization: { id: 1 },
    ...over,
  };
}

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
vi.mock("../../server/services/agentActionExecutors", () => ({
  executeAction: vi.fn(),
  hasExecutor: vi.fn(() => false),
}));
vi.mock("../../server/utils/openaiClient", () => ({
  requireOpenAIClient: vi.fn(() => ({ chat: { completions: { create: vi.fn() } } })),
}));
vi.mock("../../server/services/autopilot/learnedGates", () => ({
  currentSupportAutoResolveThreshold: vi.fn(async (floor: number) => ({ threshold: floor })),
}));
vi.mock("../../server/services/autopilot/measurementLoops", () => ({
  draftKbFromResolvedTicket: vi.fn(async () => undefined),
}));
// The only model call on this path: Genius Mode's Opus second opinion.
vi.mock("../../server/services/aiRouter", () => ({
  routeCriticalTask: vi.fn(async () => {
    store.geniusModelCalls++;
    return { content: JSON.stringify({ confidence: 95, response: "GENIUS ANSWER", internalNote: "" }) };
  }),
}));

vi.mock("../../server/db", () => {
  const tx = {
    select: () => ({
      from: () => ({
        where: () => ({ for: async () => (store.ticket.id ? [{ ...store.ticket }] : []) }),
      }),
    }),
    insert: (table: any) => ({
      values: (v: Row) => {
        store.messages.push(v);
        return Promise.resolve();
      },
    }),
    update: () => ({
      set: (patch: Row) => ({
        where: async () => {
          Object.assign(store.ticket, patch);
        },
      }),
    }),
  };
  const db = {
    transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
    query: {
      supportTickets: { findFirst: vi.fn(async () => (store.ticket.id ? { ...store.ticket } : undefined)) },
      supportTicketMessages: { findMany: vi.fn(async () => []) },
      decisionsInboxItems: { findFirst: vi.fn(async () => null) },
      organizations: { findFirst: vi.fn(async () => null) },
    },
    select: () => ({
      from: () => ({ where: () => ({ orderBy: () => ({ limit: async () => store.messages }) }) }),
    }),
    insert: () => ({
      values: (row: Row) => ({
        returning: async () => {
          store.cards.push(row);
          return [{ id: 900 + store.cards.length, ...row }];
        },
      }),
    }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
  };
  return { db };
});
vi.mock("../../server/utils/orgScopedDb", async () => {
  const { db } = await import("../../server/db");
  return { unscopedForPlatformOps: vi.fn(() => db) };
});

import { settleResolutionPass } from "../../server/services/support/ticketResolutionSettlement";
import { customerSupportAutoResolver } from "../../server/services/customerSupportAutoResolver";
import { decisionsInboxService } from "../../server/services/decisionsInbox";

const answer = (response: string, attemptsAtStart: number | null | undefined) =>
  settleResolutionPass({
    ticketId: 7,
    organizationId: 1,
    attemptsAtStart,
    outcome: { kind: "answer", response, confidence: 95, toolsUsed: [] },
  });
const agentMessages = () => store.messages.filter((m) => m.role === "agent").map((m) => m.content);

beforeEach(() => {
  store.ticket = freshTicket();
  store.messages = [];
  store.cards = [];
  store.geniusModelCalls = 0;
});

describe("sequential re-resolve: a later answer never coexists with a standing one", () => {
  it("a second pass that starts AFTER the first settled is refused and writes nothing", async () => {
    expect(await answer("FIRST", 0)).toEqual({ settled: "answered" });
    // The second pass reads the ticket now — after the first settled — so its
    // attempts snapshot equals what is stored. Only the standing-answer rule
    // can stop it.
    const second = await answer("SECOND", store.ticket.aiResolutionAttempts);
    expect(second).toEqual({ settled: "superseded", by: "standing_answer" });
    expect(agentMessages()).toEqual(["FIRST"]);
    expect(store.ticket).toMatchObject({ status: "resolved", resolvedBy: "pax", resolution: "FIRST", aiResolutionAttempts: 1 });
  });

  it("a person's resolution is still refused as resolved_elsewhere, not as a Pax answer", async () => {
    store.ticket = freshTicket({ status: "resolved", resolvedBy: "founder" });
    expect(await answer("LATE", 0)).toEqual({ settled: "superseded", by: "resolved_elsewhere" });
    expect(agentMessages()).toEqual([]);
  });

  it("once an escalation has withdrawn the standing answer, a new answer may stand", async () => {
    await answer("FIRST", 0);
    const esc = await settleResolutionPass({
      ticketId: 7,
      organizationId: 1,
      attemptsAtStart: store.ticket.aiResolutionAttempts,
      outcome: { kind: "escalate", confidence: 10 },
    });
    expect(esc).toEqual({ settled: "escalated", withdrewAnswer: true });
    expect(store.ticket.status).toBe("open");
    expect(await answer("THIRD", store.ticket.aiResolutionAttempts)).toEqual({ settled: "answered" });
    expect(store.ticket).toMatchObject({ status: "resolved", resolution: "THIRD" });
  });
});

describe("the escalation path settles through the same chokepoint", () => {
  it("createFromEscalation on a ticket that already has a standing answer posts nothing and raises no founder card", async () => {
    await answer("FIRST", 0);
    const out = await decisionsInboxService.createFromEscalation(7, {
      draftResponse: "SECOND",
      confidenceScore: 99,
    });
    expect(out).toEqual({ autoResolved: false });
    expect(agentMessages()).toEqual(["FIRST"]);
    expect(store.cards).toEqual([]);
    expect(store.ticket).toMatchObject({ resolution: "FIRST", aiResolutionAttempts: 1 });
  });

  it("createFromEscalation on an open ticket answers once, as sophie, resolved by pax", async () => {
    const out = await decisionsInboxService.createFromEscalation(7, { draftResponse: "DIRECT", confidenceScore: 99 });
    expect(out).toEqual({ autoResolved: true });
    expect(store.messages).toEqual([expect.objectContaining({ agentName: "sophie", content: "DIRECT" })]);
    expect(store.ticket).toMatchObject({ status: "resolved", resolvedBy: "pax", aiResolutionAttempts: 1 });
    // …and a repeat escalation on the same ticket cannot answer again.
    const again = await decisionsInboxService.createFromEscalation(7, { draftResponse: "AGAIN", confidenceScore: 99 });
    expect(again.autoResolved).toBe(false);
    expect(agentMessages()).toEqual(["DIRECT"]);
  });

  it("Genius Mode cannot post over a standing answer, and its refusal is not a founder card", async () => {
    await answer("FIRST", 0);
    const out = await decisionsInboxService.createFromEscalation(7, { draftResponse: "x", confidenceScore: 60 });
    expect(out).toEqual({ autoResolved: false });
    expect(agentMessages()).toEqual(["FIRST"]);
    expect(store.cards).toEqual([]);
  });

  it("Genius Mode on an open ticket answers once as sophie_genius", async () => {
    const out = await decisionsInboxService.createFromEscalation(7, { draftResponse: "x", confidenceScore: 60 });
    expect(out).toEqual({ autoResolved: true });
    expect(store.geniusModelCalls).toBe(1);
    expect(store.messages).toEqual([expect.objectContaining({ agentName: "sophie_genius", content: "GENIUS ANSWER" })]);
    expect(store.ticket).toMatchObject({ status: "resolved", resolvedBy: "pax" });
  });

  it("a pass that read the ticket before another settled does not answer (caller's attempts snapshot is honoured)", async () => {
    const stale = store.ticket.aiResolutionAttempts; // read before the other pass settles
    // another pass escalates meanwhile: ticket open, attempts 1, no standing answer
    await settleResolutionPass({ ticketId: 7, organizationId: 1, attemptsAtStart: stale, outcome: { kind: "escalate", confidence: 5 } });
    const res = await customerSupportAutoResolver.attemptResolution(7, 1, {
      draftResponse: "STALE",
      confidenceScore: 99,
      attemptsAtStart: stale,
    });
    expect(res).toMatchObject({ autoResolved: false, settledElsewhere: true });
    expect(agentMessages()).toEqual([]);
  });
});
