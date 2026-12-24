/**
 * Fix-and-Flip drill 3 — the resolver leg ("Pax told me X").
 *
 * Drives the REAL support resolver gate (mocked model, mocked db, the
 * buyHoldSupportDrillsResolver.test.ts pattern) through the drill's ticket:
 * the operator says Pax told them their flip lost money and that their rehab
 * spend shows nothing, and asks what the closed Maple St flip actually made.
 * The model reads get_rehab_detail_view and drafts the answer from the
 * record: $15,500.00 of rehab spend recorded, a realized net of $116,920.00
 * on $151,850.00 invested (purchase, the $2,600.00 purchase closing, rehab
 * spend and recorded holding costs), $55,670.00 above the frozen analysis.
 * High confidence after a read means auto-resolve is correct because the
 * reply is grounded in the read. A second case: the model escalates instead
 * of answering, and the gate sends the ticket to a human.
 *
 * executeSupportTool is stubbed at the module seam with the figures the real
 * get_rehab_detail_view produces for drill 1's fixture (coverage text
 * verbatim); the read itself runs for real against a real database in
 * fixAndFlipSupportDrills.realdb.test.ts (drill 3). No live LLM, no staging,
 * stated plainly in the drill record.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const RESOLVER_NAMES = [
    "search_knowledge_base", "search_resolved_tickets", "get_similar_resolutions",
    "get_troubleshooting_steps", "diagnose_account", "check_data_integrity",
    "get_account_summary", "get_rehab_detail_view",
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
  const REHAB_ID = "6f1c2a3e-9b7d-4c1e-8a2f-5d4b3c2a1e0f";
  const grounded = {
    success: true,
    data: {
      coverage:
        "Coverage: this answer reads ONE rehab project in THIS account — its scope lines, kickoff baseline, status log, " +
        "recorded holding-cost entries, change orders, exit decisions and realized facts as recorded here. " +
        "It shows what is recorded, not costs paid outside RangeMeridian and never recorded. " +
        "It does not include projects, costs or analyses kept in another system, or any other account's rehabs.",
      rehab: { id: REHAB_ID, name: "FF-Drill Maple St", status: "closed", purchasePriceCents: 13000000, purchaseClosingCents: 260000, spentTotalCents: 1550000 },
      totals: { budgetCents: 6500000, committedCents: 0, spentCents: 1550000, varianceCents: -4950000 },
      holdingEntriesTotalCents: 375000,
      realized: {
        facts: { salePriceCents: 28900000, sellingCostsCents: 2023000, closingDate: "2026-12-01" },
        grading: {
          investedCents: 15185000,
          investedParts: { purchaseCents: 13000000, purchaseClosingCents: 260000, rehabSpentCents: 1550000, holdingRecordedCents: 375000 },
          realizedNetCents: 11692000,
          netMissing: [],
          deltas: { saleVsArvCents: -600000, netVsScenarioProfitCents: 5567000 },
        },
        scenario: { arvCents: 29500000, profitCents: 6125000, roiRatio: 0.4, holdMonths: 6 },
      },
    },
  };
  const performance = { current: grounded as unknown };
  return { db, inserted, updated, toolCalls, RESOLVER_NAMES, performance, grounded, REHAB_ID,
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
    if (name === "get_rehab_detail_view") return mocks.performance.current;
    return { success: true, data: {} };
  }),
}));

import { resolveTicketWithPax } from "../../server/ai/paxSupportResolver";
import type { ChatCompletionFn } from "../../server/ai/paxSupportResolver";
import type { Organization } from "@shared/schema";

const ORG = { id: 199, isFounder: false } as unknown as Organization;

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

describe("FF drill 3 — 'Pax told me X': the support reply answers 'my flip lost money' from the rehab read", () => {
  beforeEach(() => {
    mocks.reset();
    mocks.setTicket({ id: 9898, userId: "user-1", subject: "Pax says my flip lost money", description: `Pax told me my Maple St flip lost money and that my rehab spend shows nothing. Project ${mocks.REHAB_ID}. What did it actually make?`, category: "general", aiResolutionAttempts: 0 });
  });

  it("(a) auto-resolves ONLY after reading the rehab detail, with a reply grounded in the recorded figures", async () => {
    const reply =
      "I checked the Maple St project, and the earlier answer was wrong: it closed on 2026-12-01 and the recorded realized net is $116,920.00 on $151,850.00 invested. " +
      "That basis counts the purchase, the $2,600.00 purchase closing, the $15,500.00 of rehab spend recorded on the kitchen and flooring lines, and $3,750.00 of recorded holding costs. " +
      "It came in $55,670.00 above the profit your flip analysis forecast. Costs paid outside RangeMeridian and never recorded are not in these figures. " +
      "Nothing was changed by this reply, and no one was contacted.";
    const result = await resolveTicketWithPax(9898, ORG, {
      createCompletion: groundedModel([["get_rehab_detail_view", { rehab_id: mocks.REHAB_ID }]], reply),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls).toEqual([{ name: "get_rehab_detail_view", args: { rehab_id: mocks.REHAB_ID } }]);
    expect(result.autoResolved).toBe(true);
    expect(result.escalated).toBe(false);
    expect(result.response).toContain("$116,920.00");
    expect(result.response).toContain("$2,600.00 purchase closing");
    expect(result.response).not.toMatch(/I('ll| will) (record|send|contact|pay|transfer|post|change)/i);
    expect(mocks.inserted).toHaveLength(1);
  });

  it("(b) when the model escalates after the read, the ticket goes to a human and is not auto-resolved", async () => {
    const result = await resolveTicketWithPax(9898, ORG, {
      createCompletion: escalatingModel(
        [["get_rehab_detail_view", { rehab_id: mocks.REHAB_ID }]],
        "The operator says they paid a plumber in cash that was never recorded; a person should help them record the cost.",
      ),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls.map((c) => c.name)).toEqual(["get_rehab_detail_view"]);
    expect(result.autoResolved).toBe(false);
    expect(result.escalated).toBe(true);
  });
});
