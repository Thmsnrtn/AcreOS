/**
 * Mobile home / parks MH drill 3 — the resolver leg ("Pax told me X").
 *
 * Drives the REAL support resolver gate (mocked model, mocked db, the
 * buyHoldSupportDrillsResolver.test.ts pattern) through the drill's ticket:
 * the operator quotes a prior chat answer that their park is "full", while
 * the rent roll records six pads with one lease. The model reads
 * get_rent_roll_view and drafts the correction (1 of 6 pads leased, 16.7%;
 * a pad nobody has leased still counts as vacant). High confidence after a
 * read means auto-resolve is correct because the reply is grounded in the
 * read. A second case: the model escalates instead of answering, and the
 * gate sends the ticket to a human.
 *
 * executeSupportTool is stubbed at the module seam with a payload carrying
 * the verbatim coverage text the real paxGetRentRoll produces for this
 * fixture; the read itself runs for real in mobileHomeSupportDrills.test.ts
 * (drill 3). No live LLM, no staging, stated plainly in the drill record.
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
  const padLine = (n: string, leased: boolean) => ({
    unitId: `p-${n}`, propertyId: 1105, propertyAddress: "MH drill park", label: `Lot ${n}`, kind: "pad", status: "active",
    marketRentCents: null, occupied: leased, leaseId: leased ? "l-1" : null, monthlyRentCents: leased ? 57_500 : null,
    openBalanceCents: 0, overdueCents: 0,
  });
  const grounded = {
    success: true,
    data: {
      coverage: "Coverage: this answer reads THIS account's rent roll only — 6 units on record, 6 shown. An empty rent roll is reported as empty, never as fully paid or fully occupied. It covers only the units, leases and charges entered or imported into THIS account — it does not include properties or tenants managed in another system, or any other account's rentals.",
      asOf: "2026-12-19",
      occupancy: { rentableUnits: 6, occupiedUnits: 1, vacantUnits: 5, offlineUnits: 0, retiredUnits: 0, occupancyPct: 16.7 },
      totalOpenBalanceCents: 0,
      totalOverdueCents: 0,
      units: ["1", "2", "3", "4", "5", "6"].map((n) => padLine(n, n === "1")),
    },
  };
  const performance = { current: grounded as unknown };
  return { db, inserted, updated, toolCalls, RESOLVER_NAMES, performance, grounded,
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
    if (name === "get_rent_roll_view") return mocks.performance.current;
    return { success: true, data: {} };
  }),
}));

import { resolveTicketWithPax } from "../../server/ai/paxSupportResolver";
import type { ChatCompletionFn } from "../../server/ai/paxSupportResolver";
import type { Organization } from "@shared/schema";

const ORG = { id: 190, isFounder: false } as unknown as Organization;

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

describe("MH drill 3 — 'Pax told me X': the support reply corrects a 'full park' answer from the rent roll", () => {
  beforeEach(() => {
    mocks.reset();
    mocks.setTicket({ id: 9190, userId: "user-1", subject: "Pax said my park is full", description: "Pax told me my park is fully occupied, but I only have one lot lease signed. Which is right?", category: "general", aiResolutionAttempts: 0 });
  });

  it("(a) auto-resolves ONLY after reading the rent roll, with a reply that states 1 of 6 pads leased", async () => {
    const reply =
      "I checked the rent roll recorded in this account, and the earlier answer was wrong. " +
      "Your park has 6 pads on record and 1 of them is leased (Lot 1, $575 a month), so occupancy is 16.7%. " +
      "A pad nobody has leased yet still counts as vacant. " +
      "This covers only the pads and leases entered or imported into this account. Nothing has been recorded or changed by this reply.";
    const result = await resolveTicketWithPax(9190, ORG, {
      createCompletion: groundedModel([["get_rent_roll_view", {}]], reply),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls.map((c) => c.name)).toEqual(["get_rent_roll_view"]);
    expect(result.autoResolved).toBe(true);
    expect(result.escalated).toBe(false);
    expect(result.response).toContain("16.7%");
    expect(result.response).toContain("1 of them is leased");
    expect(result.response).not.toMatch(/I('ll| will) (record|send|charge|collect)/i);
    expect(mocks.inserted).toHaveLength(1);
  });

  it("(b) when the model escalates after the read, the ticket goes to a human and is not auto-resolved", async () => {
    const result = await resolveTicketWithPax(9190, ORG, {
      createCompletion: escalatingModel(
        [["get_rent_roll_view", {}]],
        "The operator disputes the occupancy figure and may have leases not yet entered; a person should confirm which leases exist.",
      ),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls.map((c) => c.name)).toEqual(["get_rent_roll_view"]);
    expect(result.autoResolved).toBe(false);
    expect(result.escalated).toBe(true);
  });
});
