/**
 * Agent-Investor drill 3 — the resolver leg ("Pax told me X").
 *
 * Drives the REAL support resolver gate (mocked model, mocked db, the
 * buyHoldSupportDrillsResolver.test.ts pattern) through the drill's ticket:
 * the operator says Pax told them commissions are not tracked (the walk's
 * AI-DEF-3) and asks what their agent is owed on a closed deal. The model
 * reads get_commission_summary_view and drafts the answer from the record:
 * $9,600.00 owed on the $320,000 sale, $5,821.80 net after the account's
 * saved split, nothing paid yet, and Eighty Chains records commissions but moves no
 * money. High confidence after a read means auto-resolve is correct because
 * the reply is grounded in the read. A second case: the model escalates
 * instead of answering, and the gate sends the ticket to a human.
 *
 * executeSupportTool is stubbed at the module seam with the payload the real
 * get_commission_summary_view produces for drill 3's fixture (coverage text
 * verbatim); the read itself runs for real in
 * agentInvestorSupportDrills.test.ts (drill 3). No live LLM, no staging,
 * stated plainly in the drill record.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const RESOLVER_NAMES = [
    "search_knowledge_base", "search_resolved_tickets", "get_similar_resolutions",
    "get_troubleshooting_steps", "diagnose_account", "check_data_integrity",
    "get_account_summary", "get_commission_summary_view",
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
  const DEAL_ID = 1601;
  const grounded = {
    success: true,
    data: {
      coverage:
        "Coverage: this answer reads the commissions THIS account's close seam recorded for 2026. " +
        "A commission is a RECORD of what is owed under the rates this account saved — Eighty Chains holds and moves no money, and a payment here is only what the account recorded as paid. " +
        "It does not include any other account's deals or commissions, own-investment deals (which never earn a commission), or an agent who is no longer active on the team.",
      year: 2026,
      ratesConfigured: true,
      splitConfigured: true,
      agents: [
        { teamMemberId: 1411, name: "AI-Agent Avery", dealsClosed: 1, saleVolume: "$320,000.00", owedCents: 960000, owed: "$9,600.00",
          paidCents: 0, paid: "$0.00", outstandingCents: 960000, outstanding: "$9,600.00", agentNetCents: 582180, agentNet: "$5,821.80" },
      ],
      records: [
        { dealId: DEAL_ID, agent: "AI-Agent Avery", closedAt: "2026-12-19", salePrice: "$320,000.00", ratePercent: 3,
          totalOwed: "$9,600.00", paid: "$0.00", status: "owed", agentNet: "$5,821.80" },
      ],
    },
  };
  const performance = { current: grounded as unknown };
  return { db, inserted, updated, toolCalls, RESOLVER_NAMES, performance, grounded, DEAL_ID,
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
    if (name === "get_commission_summary_view") return mocks.performance.current;
    return { success: true, data: {} };
  }),
}));

import { resolveTicketWithPax } from "../../server/ai/paxSupportResolver";
import type { ChatCompletionFn } from "../../server/ai/paxSupportResolver";
import type { Organization } from "@shared/schema";

const ORG = { id: 198, isFounder: false } as unknown as Organization;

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

describe("AI drill 3 — 'Pax told me X': the support reply answers 'commissions aren't tracked' from the commission read", () => {
  beforeEach(() => {
    mocks.reset();
    mocks.setTicket({ id: 9797, userId: "user-1", subject: "Pax says commissions aren't tracked", description: `Pax told me Eighty Chains doesn't track commissions. What is Avery owed on deal ${mocks.DEAL_ID}, which closed today?`, category: "general", aiResolutionAttempts: 0 });
  });

  it("(a) auto-resolves ONLY after reading the commission summary, with a reply grounded in the recorded figures", async () => {
    const reply =
      `I checked your commission records, and the earlier answer was wrong: deal ${mocks.DEAL_ID} closed today and Avery's commission is recorded as $9,600.00 owed on the $320,000.00 sale, or $5,821.80 net after the split you saved. Nothing is recorded as paid yet. ` +
      "A commission in Eighty Chains is a record of what is owed under your saved rates; Eighty Chains moves no money, so a payment shows only once you record it. " +
      "Nothing was changed by this reply, and no one was contacted.";
    const result = await resolveTicketWithPax(9797, ORG, {
      createCompletion: groundedModel([["get_commission_summary_view", {}]], reply),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls).toEqual([{ name: "get_commission_summary_view", args: {} }]);
    expect(result.autoResolved).toBe(true);
    expect(result.escalated).toBe(false);
    expect(result.response).toContain("$9,600.00 owed");
    expect(result.response).toContain("moves no money");
    expect(result.response).not.toMatch(/I('ll| will) (record|send|contact|pay|transfer|post)/i);
    expect(mocks.inserted).toHaveLength(1);
  });

  it("(b) when the model escalates after the read, the ticket goes to a human and is not auto-resolved", async () => {
    const result = await resolveTicketWithPax(9797, ORG, {
      createCompletion: escalatingModel(
        [["get_commission_summary_view", {}]],
        "The operator says the brokerage already paid Avery outside Eighty Chains; a person should help them record the payment.",
      ),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls.map((c) => c.name)).toEqual(["get_commission_summary_view"]);
    expect(result.autoResolved).toBe(false);
    expect(result.escalated).toBe(true);
  });
});
