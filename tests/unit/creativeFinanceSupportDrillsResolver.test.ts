/**
 * Creative finance drill 3 — the resolver leg ("Pax told me X").
 *
 * Drives the REAL support resolver gate (mocked model, mocked db, the
 * buyHoldSupportDrillsResolver.test.ts pattern) through the drill's ticket:
 * the operator says Pax told them their carried note is current, but the
 * borrower has not paid since summer. The model reads get_notes_book and
 * drafts the correction from the payment record: the note's next payment
 * has been due since July 1, 2026, so it is behind, and the dunning screen
 * shows how far. High confidence after a read means auto-resolve is correct
 * because the reply is grounded in the read. A second case: the model
 * escalates instead of answering, and the gate sends the ticket to a human.
 *
 * executeSupportTool is stubbed at the module seam with a payload carrying
 * the verbatim coverage text the real get_notes_book produces for this
 * fixture; the read itself runs for real in
 * creativeFinanceSupportDrills.test.ts (drill 3). No live LLM, no staging,
 * stated plainly in the drill record.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const RESOLVER_NAMES = [
    "search_knowledge_base", "search_resolved_tickets", "get_similar_resolutions",
    "get_troubleshooting_steps", "diagnose_account", "check_data_integrity",
    "get_account_summary", "get_notes_book", "get_note_delinquency_ladder_book",
    "query_user_data", "get_user_activity", "estimate_resolution_confidence",
    "recall_user_memory", "draft_customer_response", "escalate_to_human",
  ];
  const inserted: Array<Record<string, unknown>> = [];
  const updated: Array<Record<string, unknown>> = [];
  let ticket: Record<string, unknown> | null = null;
  const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const db = {
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(db)),
    query: { supportTickets: { findFirst: vi.fn(async () => ticket) } },
    select: vi.fn(() => ({
      from: vi.fn(() => ({
        where: vi.fn(() => ({
          orderBy: vi.fn(async () => [] as unknown[]),
          for: vi.fn(async () => (ticket ? [ticket] : [])),
        })),
      })),
    })),
    insert: vi.fn(() => ({
      values: vi.fn(async (v: Record<string, unknown>) => { inserted.push(v); return undefined; }),
    })),
    update: vi.fn(() => ({
      set: vi.fn((v: Record<string, unknown>) => {
        updated.push(v);
        return { where: vi.fn(async () => undefined) };
      }),
    })),
  };
  const NOTE_ID = 2102;
  const grounded = {
    success: true,
    data: {
      coverage: "Coverage: this answer reads BOTH note books — the serviced book (notes this account originated and services: 1) and the acquired book (notes this account bought: 0). Figures are labelled by book; the two books are never merged into one unlabelled total. The acquired book is empty in this account.",
      serviced: [
        { id: NOTE_ID, book: "serviced", propertyId: 2201, borrowerId: 3301, borrowerContact: null, originalPrincipal: "160000", currentBalance: "160000", interestRate: "8.5", monthlyPayment: "1230.26", termMonths: 360, status: "active", startDate: "2026-06-01", nextPaymentDate: "2026-07-01" },
      ],
      acquired: [],
    },
  };
  const performance = { current: grounded as unknown };
  return { db, inserted, updated, toolCalls, RESOLVER_NAMES, performance, grounded, NOTE_ID,
    setTicket: (t: Record<string, unknown>) => { ticket = t; },
    reset: () => { inserted.length = 0; updated.length = 0; toolCalls.length = 0; ticket = null; performance.current = grounded; } };
});

vi.mock("../../server/db", () => ({ db: mocks.db }));
vi.mock("../../server/services/customerSupportAutoResolver", () => ({
  customerSupportAutoResolver: { attemptResolution: vi.fn(async () => ({ autoResolved: false })) },
}));
vi.mock("../../server/services/andrei/supportResolverCalibration", () => ({
  recordSupportResolveDecision: vi.fn(async () => undefined),
}));

vi.mock("../../server/ai/supportAgent", () => ({
  PAX_SYSTEM_PROMPT: "You are Pax.",
  getOpenAIClient: () => { throw new Error("no live client in drills"); },
  supportToolDefinitions: Object.fromEntries(mocks.RESOLVER_NAMES.map((name) => [name, {
    name, description: name, parameters: { type: "object", properties: {} },
  }])),
  executeSupportTool: vi.fn(async (name: string, args: Record<string, unknown>) => {
    mocks.toolCalls.push({ name, args });
    if (name === "get_notes_book") return mocks.performance.current;
    return { success: true, data: {} };
  }),
}));

import { resolveTicketWithPax } from "../../server/ai/paxSupportResolver";
import type { ChatCompletionFn } from "../../server/ai/paxSupportResolver";
import type { Organization } from "@shared/schema";

const ORG = { id: 195, isFounder: false } as unknown as Organization;

function toolCall(id: string, name: string, args: Record<string, unknown>) {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

/** A model that first calls the given read tools, then drafts `reply` at 95. */
function groundedModel(reads: Array<[string, Record<string, unknown>]>, reply: string): ChatCompletionFn {
  let step = 0;
  return vi.fn(async () => {
    step += 1;
    if (step === 1) {
      return { choices: [{ message: { role: "assistant", content: null,
        tool_calls: reads.map(([name, args], i) => toolCall(`call_${i}`, name, args)) } }] };
    }
    return { choices: [{ message: { role: "assistant", content: null,
      tool_calls: [toolCall("call_draft", "draft_customer_response", {
        response_text: reply, confidence_score: 95, resolution_type: "answer_question",
      })] } }] };
  }) as unknown as ChatCompletionFn;
}


/** A model that first calls the given read tools, then escalates. */
function escalatingModel(reads: Array<[string, Record<string, unknown>]>, summary: string): ChatCompletionFn {
  let step = 0;
  return vi.fn(async () => {
    step += 1;
    if (step === 1) {
      return { choices: [{ message: { role: "assistant", content: null,
        tool_calls: reads.map(([name, args], i) => toolCall(`call_${i}`, name, args)) } }] };
    }
    return { choices: [{ message: { role: "assistant", content: null,
      tool_calls: [toolCall("call_escalate", "escalate_to_human", { summary })] } }] };
  }) as unknown as ChatCompletionFn;
}

describe("CF drill 3 — 'Pax told me X': the support reply corrects 'your note is current' from the notes read", () => {
  beforeEach(() => {
    mocks.reset();
    mocks.setTicket({ id: 9595, userId: "user-1", subject: "Pax says my note is current", description: `Pax told me my carried note ${mocks.NOTE_ID} is current, but my buyer has not paid since the summer. Is that right?`, category: "general", aiResolutionAttempts: 0 });
  });

  it("(a) auto-resolves ONLY after reading the notes book, with a reply grounded in the next payment date", async () => {
    const reply =
      "I checked your notes, and the earlier answer was wrong: the carried note's next payment has been due since July 1, 2026, and no payment has been recorded against it since, so it is behind, not current. " +
      "The dunning screen for the note shows how many installments are past due and the amount. " +
      "Nothing was changed by this reply, and no one was contacted.";
    const result = await resolveTicketWithPax(9595, ORG, {
      createCompletion: groundedModel([["get_notes_book", {}]], reply),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls).toEqual([{ name: "get_notes_book", args: {} }]);
    expect(result.autoResolved).toBe(true);
    expect(result.escalated).toBe(false);
    expect(result.response).toContain("due since July 1, 2026");
    expect(result.response).toContain("behind, not current");
    expect(result.response).not.toMatch(/I('ll| will) (record|send|contact|charge|remind|post)/i);
    expect(mocks.inserted).toHaveLength(1);
  });

  it("(b) when the model escalates after the read, the ticket goes to a human and is not auto-resolved", async () => {
    const result = await resolveTicketWithPax(9595, ORG, {
      createCompletion: escalatingModel(
        [["get_notes_book", {}]],
        "The operator says the buyer paid in cash twice this fall and the payments are not recorded; a person should help them post the payments.",
      ),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls.map((c) => c.name)).toEqual(["get_notes_book"]);
    expect(result.autoResolved).toBe(false);
    expect(result.escalated).toBe(true);
  });
});
