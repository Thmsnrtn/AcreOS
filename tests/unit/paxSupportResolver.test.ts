/**
 * Tahoe E4 — Pax-Support resolution variant confidence gate.
 *
 * Proves the gate routes a ticket to AUTO-RESOLVE vs ESCALATE based on the
 * confidence the model returns, using a mocked model (no network) and a mocked
 * db. The model is injected via `createCompletion`; we assert which db writes
 * fire (resolved vs escalated) and what the result reports.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// ── Mock db ──────────────────────────────────────────────────────────────────
// The resolver does:
//   db.query.supportTickets.findFirst(...)        → the ticket
//   db.select().from().where().orderBy()          → prior messages (empty)
//   db.insert().values()                          → persisted reply (auto-resolve)
//   db.update().set().where()                     → ticket status write
// We record insert/update calls so the test can assert the chosen path.

const mocks = vi.hoisted(() => {
  const inserted: Array<Record<string, unknown>> = [];
  const updated: Array<Record<string, unknown>> = [];
  let ticket: Record<string, unknown> | null = null;

  const db = {
    // The resolver settles its outcome in a transaction under a row lock
    // (ticketResolutionSettlement.ts); the recorder runs it against this same mock.
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(db)),
    query: {
      supportTickets: {
        findFirst: vi.fn(async () => ticket),
      },
    },
    // select chain → resolves to [] (no prior messages)
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          orderBy: vi.fn(async () => [] as unknown[]),
          // the settlement's locked read of the ticket row
          for: vi.fn(async () => (ticket ? [ticket] : [])),
        })),
      })),
    })),
    insert: vi.fn(() => ({
      values: vi.fn(async (v: Record<string, unknown>) => {
        inserted.push(v);
        return undefined;
      }),
    })),
    update: vi.fn(() => ({
      set: vi.fn((v: Record<string, unknown>) => {
        updated.push(v);
        return { where: vi.fn(async () => undefined) };
      }),
    })),
  };

  return {
    db,
    inserted,
    updated,
    setTicket: (t: Record<string, unknown>) => {
      ticket = t;
    },
    reset: () => {
      inserted.length = 0;
      updated.length = 0;
      ticket = null;
    },
  };
});

vi.mock("../../server/db", () => ({ db: mocks.db }));

// Keep the genius/Opus second-opinion path out of the gate test — we are testing
// the variant's own confidence gate, not the escalation substrate.
vi.mock("../../server/services/customerSupportAutoResolver", () => ({
  customerSupportAutoResolver: {
    attemptResolution: vi.fn(async () => ({ autoResolved: false })),
  },
}));

import { resolveTicketWithPax, getResolveConfidenceThreshold } from "../../server/ai/paxSupportResolver";
import type { ChatCompletionFn } from "../../server/ai/paxSupportResolver";
import type { Organization } from "@shared/schema";

const ORG = { id: 1, isFounder: false } as unknown as Organization;

// Build a one-shot model fn that immediately emits a draft_customer_response
// tool call with the given confidence — the terminal decision the gate reads.
function modelDraftingConfidence(confidence: number, text = "Here is your answer."): ChatCompletionFn {
  return vi.fn(async () => ({
    choices: [
      {
        message: {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: {
                name: "draft_customer_response",
                arguments: JSON.stringify({
                  response_text: text,
                  confidence_score: confidence,
                  resolution_type: "answer_question",
                }),
              },
            },
          ],
        },
      },
    ],
  })) as unknown as ChatCompletionFn;
}

describe("Pax-Support resolution variant — confidence gate", () => {
  beforeEach(() => {
    mocks.reset();
    process.env.SOPHIE_CONFIDENCE_MODE = "balanced"; // threshold = 70 for general
  });
  afterEach(() => {
    vi.clearAllMocks();
    delete process.env.SOPHIE_CONFIDENCE_MODE;
  });

  it("AUTO-RESOLVES when confidence >= threshold", async () => {
    mocks.setTicket({
      id: 10,
      organizationId: 1,
      category: "general",
      subject: "How do I add a lead?",
      description: "Need help adding a lead.",
      aiResolutionAttempts: 0,
    });

    const result = await resolveTicketWithPax(10, ORG, {
      createCompletion: modelDraftingConfidence(85),
      tryGeniusOnEscalate: false,
    });

    expect(result.autoResolved).toBe(true);
    expect(result.escalated).toBe(false);
    expect(result.confidence).toBe(85);

    // A customer-facing reply was persisted as "Pax" (never an internal codename).
    const reply = mocks.inserted.find((m) => m.role === "agent");
    expect(reply).toBeTruthy();
    expect(reply?.agentName).toBe("Pax");

    // The ticket was marked resolved by the auto path.
    const statusWrite = mocks.updated.find((u) => u.status === "resolved");
    expect(statusWrite).toBeTruthy();
    expect(statusWrite?.resolutionType).toBe("auto_fixed");
    expect(statusWrite?.resolvedBy).toBe("pax");
  });

  it("ESCALATES when confidence < threshold", async () => {
    mocks.setTicket({
      id: 11,
      organizationId: 1,
      category: "general",
      subject: "Weird bug",
      description: "Something is broken and I don't know what.",
      aiResolutionAttempts: 0,
    });

    const result = await resolveTicketWithPax(11, ORG, {
      createCompletion: modelDraftingConfidence(40),
      tryGeniusOnEscalate: false,
    });

    expect(result.autoResolved).toBe(false);
    expect(result.escalated).toBe(true);
    expect(result.confidence).toBe(40);

    // No customer-facing auto-reply was sent on escalate.
    const reply = mocks.inserted.find((m) => m.role === "agent");
    expect(reply).toBeFalsy();

    // The ticket was flagged escalated, not resolved.
    const statusWrite = mocks.updated.find((u) => u.resolutionType === "escalated");
    expect(statusWrite).toBeTruthy();
    expect(mocks.updated.find((u) => u.status === "resolved")).toBeFalsy();
  });

  it("holds billing tickets to the stricter 90% bar", async () => {
    expect(getResolveConfidenceThreshold("billing")).toBe(90);
    expect(getResolveConfidenceThreshold("general")).toBe(70);

    mocks.setTicket({
      id: 12,
      organizationId: 1,
      category: "billing",
      subject: "Charge question",
      description: "Why was I charged?",
      aiResolutionAttempts: 0,
    });

    // 85% clears the general bar but NOT the billing bar → escalate.
    const result = await resolveTicketWithPax(12, ORG, {
      createCompletion: modelDraftingConfidence(85),
      tryGeniusOnEscalate: false,
    });

    expect(result.autoResolved).toBe(false);
    expect(result.escalated).toBe(true);
  });
});
