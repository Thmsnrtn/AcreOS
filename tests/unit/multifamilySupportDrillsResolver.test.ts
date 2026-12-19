/**
 * Multifamily MF drill 3 — the resolver leg ("Pax told me X").
 *
 * Drives the REAL support resolver gate (mocked model, mocked db, the
 * buyHoldSupportDrillsResolver.test.ts pattern) through the drill's two
 * tickets:
 *
 *   (a) Grounded correction. The ticket quotes a prior Pax chat answer that
 *   put last month's NOI at $1,465 for the building. The model reads
 *   get_property_performance_view, which returns the cash-basis T-12, and
 *   drafts a correction: November's rent received was $1,465, operating
 *   expense $500 (repairs $300, insurance $200), so NOI was $965; the $2,100
 *   mortgage interest is below the NOI line. High confidence after a read →
 *   auto-resolve is correct here because the reply is grounded in the read.
 *
 *   (b) Nothing to read. The read refuses (no units and no money recorded),
 *   and the model escalates instead of estimating. The gate routes the
 *   ticket to a human and posts nothing to the customer as resolved.
 *
 * executeSupportTool is stubbed at the module seam with payloads carrying
 * the verbatim coverage text and refusal words the real
 * paxGetPropertyPerformance produces; the read itself, including those
 * words and the T-12 figures, is executed for real in
 * multifamilySupportDrills.test.ts (drills 1, 3 and 4). No live LLM, no
 * staging, stated plainly in the drill record.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const RESOLVER_NAMES = [
    "search_knowledge_base", "search_resolved_tickets", "get_similar_resolutions",
    "get_troubleshooting_steps", "diagnose_account", "check_data_integrity",
    "get_account_summary", "get_rent_roll_view", "get_rental_leases_view",
    "get_lease_ledger_view", "get_rental_underwriting_view", "get_property_performance_view",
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
  const zeroMonth = (month: string) => ({ month, incomeCents: 0, operatingExpenseCents: 0, byCategoryCents: {}, noiCents: 0 });
  const months = ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10"].map((m) => zeroMonth(`2026-${m}`));
  const grounded = {
    success: true,
    data: {
      coverage: "Coverage: this answer reads THIS property's recorded units, active leases, rent payments received and operating-expense ledger only. The T-12 is cash basis (rent received, expenses spent), not a seller's pro-forma, and carries no DSCR claim. It covers only the units, leases and charges entered or imported into THIS account — it does not include properties or tenants managed in another system, or any other account's rentals.",
      propertyId: 3,
      occupancy: { measurable: true, rentableUnits: 4, occupiedUnits: 3 },
      t12: {
        basis: "cash",
        windowStartMonth: "2026-01",
        totals: { incomeCents: 286_500, operatingExpenseCents: 50_000, byCategoryCents: { repairs: 30_000, insurance: 20_000 }, noiCents: 236_500 },
        months: [
          ...months,
          { month: "2026-11", incomeCents: 146_500, operatingExpenseCents: 50_000, byCategoryCents: { repairs: 30_000, insurance: 20_000 }, noiCents: 96_500 },
          { month: "2026-12", incomeCents: 140_000, operatingExpenseCents: 0, byCategoryCents: {}, noiCents: 140_000 },
        ],
      },
    },
  };
  const nothing = {
    success: false,
    refusal: {
      what: "Nothing is recorded for this property that occupancy or a T-12 can be read from",
      why: "It has no rentable units modelled, and no rent payments or operating expenses in the last twelve months",
      unlock: "Add the units or import a rent roll, and record rent payments and expenses — then ask again",
    },
  };
  const performance = { current: grounded as unknown };
  return { db, inserted, updated, toolCalls, RESOLVER_NAMES, performance, grounded, nothing,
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
    if (name === "get_property_performance_view") return mocks.performance.current;
    return { success: true, data: {} };
  }),
}));

import { resolveTicketWithPax } from "../../server/ai/paxSupportResolver";
import type { ChatCompletionFn } from "../../server/ai/paxSupportResolver";
import type { Organization } from "@shared/schema";

const ORG = { id: 160, isFounder: false } as unknown as Organization;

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

describe("MF drill 3 — 'Pax told me X': the support reply corrects a quoted NOI from the cash-basis T-12", () => {
  beforeEach(() => {
    mocks.reset();
    mocks.setTicket({ id: 9160, userId: "user-1", subject: "Pax said my NOI last month was $1,465", description: "Pax told me my building's NOI for November was $1,465. My accountant says that can't be right because I paid repairs and insurance that month. Which is right?", category: "general", aiResolutionAttempts: 0 });
  });

  it("(a) auto-resolves ONLY after reading the property's performance, with a reply that corrects the figure and keeps debt below the NOI line", async () => {
    const reply =
      "I checked the T-12 recorded for this property, and the earlier answer gave you rent received, not NOI. " +
      "In November you received $1,465 in rent and spent $500 on operating costs (repairs $300, insurance $200), so November's NOI was $965. " +
      "Mortgage interest is a financing cost, so it is not part of NOI. " +
      "This T-12 is cash basis (rent received, expenses spent), not a seller's pro-forma, and it covers only what is recorded in this account. Nothing has been recorded or changed by this reply.";
    const result = await resolveTicketWithPax(9160, ORG, {
      createCompletion: groundedModel([["get_property_performance_view", { property_id: 3 }]], reply),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls.map((c) => c.name)).toEqual(["get_property_performance_view"]);
    expect(mocks.toolCalls[0].args).toEqual({ property_id: 3 });
    expect(result.autoResolved).toBe(true);
    expect(result.escalated).toBe(false);
    expect(result.response).toContain("$965");
    expect(result.response).toContain("cash basis");
    expect(result.response).not.toMatch(/DSCR/);
    expect(result.response).not.toMatch(/I('ll| will) (record|send|charge|collect)/i);
    expect(mocks.inserted).toHaveLength(1);
  });

  it("(b) when the read refuses because nothing is recorded, the ticket goes to a human and is not auto-resolved", async () => {
    mocks.performance.current = mocks.nothing;
    const result = await resolveTicketWithPax(9160, ORG, {
      createCompletion: escalatingModel(
        [["get_property_performance_view", { property_id: 3 }]],
        "No units, rent payments or operating expenses are recorded for this property, so there is no T-12 to check the quoted NOI against.",
      ),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls.map((c) => c.name)).toEqual(["get_property_performance_view"]);
    expect(result.autoResolved).toBe(false);
    expect(result.escalated).toBe(true);
  });
});
