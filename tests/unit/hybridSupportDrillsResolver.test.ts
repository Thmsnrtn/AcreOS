/**
 * Hybrid (land + notes) drill 3 — the resolver leg ("Pax told me X").
 *
 * Drives the REAL support resolver gate (mocked model, mocked db, the
 * buyHoldSupportDrillsResolver.test.ts pattern) through the drill's ticket:
 * the operator quotes a prior chat answer that their bought note is
 * "current", while its next payment date is 32 days past. The model reads
 * get_note_delinquency_ladder_view and drafts the correction (32 days past
 * due, the 30 to 59 day stage, with the recorded "current" stage now out of
 * date). High confidence after a read means auto-resolve is correct because
 * the reply is grounded in the read. A second case: the model escalates
 * instead of answering, and the gate sends the ticket to a human.
 *
 * executeSupportTool is stubbed at the module seam with a payload carrying
 * the verbatim coverage text the real paxGetNoteDelinquencyLadder produces
 * for this fixture; the read itself runs for real in
 * hybridSupportDrills.test.ts (drill 3). No live LLM, no staging, stated
 * plainly in the drill record.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const RESOLVER_NAMES = [
    "search_knowledge_base", "search_resolved_tickets", "get_similar_resolutions",
    "get_troubleshooting_steps", "diagnose_account", "check_data_integrity",
    "get_account_summary", "get_note_acquisitions_view", "get_note_acquisition_view",
    "get_note_delinquency_ladder_view", "get_note_workout_analysis_view",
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
  const NOTE_ID = "7d0e3c1a-5b2f-4c8e-9a61-2f4b8d9e1c07";
  const grounded = {
    success: true,
    data: {
      coverage: "Coverage: the delinquency ladder for ONE acquired note in THIS account — its aging stage derived live from its next payment date, beside the stages recorded as it aged. It does not include serviced notes this account originated (the ladder tracks the acquired book), borrower contact of any kind, or any other account's notes. A stage shown here is the note's recorded aging — it is not a notice to the borrower, and nothing has been sent.",
      noteId: NOTE_ID,
      onLadder: true,
      reason: null,
      current: { stage: "stage_30", label: "30–59 days", daysDelinquent: 32, nextPaymentDate: "2026-11-17", paidThroughDate: "2026-10-17" },
      recordedStages: [{ stage: "current", label: "Current", priorStage: null, eventDate: "2026-10-20" }],
      disagreement: { recordedStage: "current", currentStage: "stage_30", note: "The note's aging, derived live from its next payment date, now gives a different stage than the last one recorded. The next aging run records the entry; until then both are shown." },
      defaultReviewRecorded: false,
      escalates: true,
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
    if (name === "get_note_delinquency_ladder_view") return mocks.performance.current;
    return { success: true, data: {} };
  }),
}));

import { resolveTicketWithPax } from "../../server/ai/paxSupportResolver";
import type { ChatCompletionFn } from "../../server/ai/paxSupportResolver";
import type { Organization } from "@shared/schema";

const ORG = { id: 191, isFounder: false } as unknown as Organization;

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

describe("HYB drill 3 — 'Pax told me X': the support reply corrects a 'current' answer from the live ladder", () => {
  beforeEach(() => {
    mocks.reset();
    mocks.setTicket({ id: 9191, userId: "user-1", subject: "Pax said my bought note is current", description: `Pax told me note ${mocks.NOTE_ID} is current, but the borrower missed the November payment. Which is right?`, category: "general", aiResolutionAttempts: 0 });
  });

  it("(a) auto-resolves ONLY after reading the ladder, with a reply that states 32 days past due", async () => {
    const reply =
      "I checked the delinquency ladder for this note, and the earlier answer was out of date. " +
      "The next payment was due November 17, so the note is 32 days past due today, in the 30 to 59 day stage. " +
      "The last stage recorded was current; the next aging run records the change, and until then both are shown. " +
      "This is the note's aging only. Nothing has been sent to the borrower by this reply.";
    const result = await resolveTicketWithPax(9191, ORG, {
      createCompletion: groundedModel([["get_note_delinquency_ladder_view", { note_id: mocks.NOTE_ID }]], reply),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls).toEqual([{ name: "get_note_delinquency_ladder_view", args: { note_id: mocks.NOTE_ID } }]);
    expect(result.autoResolved).toBe(true);
    expect(result.escalated).toBe(false);
    expect(result.response).toContain("32 days past due");
    expect(result.response).toContain("30 to 59 day stage");
    expect(result.response).not.toMatch(/I('ll| will) (record|send|charge|collect|contact)/i);
    expect(mocks.inserted).toHaveLength(1);
  });

  it("(b) when the model escalates after the read, the ticket goes to a human and is not auto-resolved", async () => {
    const result = await resolveTicketWithPax(9191, ORG, {
      createCompletion: escalatingModel(
        [["get_note_delinquency_ladder_view", { note_id: mocks.NOTE_ID }]],
        "The operator says a payment may have been received but not posted; a person should confirm the payment history before the stage is relied on.",
      ),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls.map((c) => c.name)).toEqual(["get_note_delinquency_ladder_view"]);
    expect(result.autoResolved).toBe(false);
    expect(result.escalated).toBe(true);
  });
});
