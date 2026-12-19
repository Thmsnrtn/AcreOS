/**
 * Subdivider drill 3 — the resolver leg ("Pax told me X").
 *
 * Drives the REAL support resolver gate (mocked model, mocked db, the
 * buyHoldSupportDrillsResolver.test.ts pattern) through the drill's ticket:
 * the operator says Pax quoted Lot 2 at the rules price, but they priced that
 * lot themselves. The model reads get_lot_pricing_view and drafts the
 * correction from the locked grid: Lot 2 is locked at the operator's own
 * $195,000, marked as an override, beside the $180,000 rules price. High
 * confidence after a read means auto-resolve is correct because the reply is
 * grounded in the read. A second case: the model escalates instead of
 * answering, and the gate sends the ticket to a human.
 *
 * executeSupportTool is stubbed at the module seam with a payload carrying
 * the verbatim note and coverage text the real paxGetLotPricing produces for
 * this fixture; the read itself runs for real in
 * subdividerSupportDrills.test.ts (drill 3). No live LLM, no staging, stated
 * plainly in the drill record.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const RESOLVER_NAMES = [
    "search_knowledge_base", "search_resolved_tickets", "get_similar_resolutions",
    "get_troubleshooting_steps", "diagnose_account", "check_data_integrity",
    "get_account_summary", "get_permit_gates_view", "get_subdivision_decision_view",
    "get_lot_pricing_view",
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
  const PARCEL_ID = 1307;
  const grounded = {
    success: true,
    data: {
      parcelId: PARCEL_ID,
      rules: { name: "SD drill rules", basePriceSource: "fixed_per_acre", fixedPerAcreCents: 4_000_000, premiumRules: [] },
      lockedGrid: {
        lockedAt: "2026-12-10T15:00:00.000Z",
        lotCount: 2,
        totalAskingCents: 37_500_000,
        lots: [
          { childParcelId: 1308, basePriceCents: 18_000_000, premiumPct: 0, askingPriceCents: 18_000_000, override: false },
          { childParcelId: 1309, basePriceCents: 18_000_000, premiumPct: 0, askingPriceCents: 19_500_000, override: true },
        ],
      },
      note: "The locked grid is the operator's frozen asking prices. The ruleset may have been edited since the lock; the grid is what was locked.",
      coverage: "Coverage: the lot-pricing ruleset and locked grid stored for this parcel. It covers only what is recorded in THIS account for this parcel — it does not include anything filed with or held by the county, or another account's records.",
    },
  };
  const performance = { current: grounded as unknown };
  return { db, inserted, updated, toolCalls, RESOLVER_NAMES, performance, grounded, PARCEL_ID,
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
    if (name === "get_lot_pricing_view") return mocks.performance.current;
    return { success: true, data: {} };
  }),
}));

import { resolveTicketWithPax } from "../../server/ai/paxSupportResolver";
import type { ChatCompletionFn } from "../../server/ai/paxSupportResolver";
import type { Organization } from "@shared/schema";

const ORG = { id: 192, isFounder: false } as unknown as Organization;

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

describe("SD drill 3 — 'Pax told me X': the support reply corrects a rules-price quote from the locked grid", () => {
  beforeEach(() => {
    mocks.reset();
    mocks.setTicket({ id: 9292, userId: "user-1", subject: "Pax quoted the wrong lot price", description: `Pax told me Lot 2 on parcel ${mocks.PARCEL_ID} is listed at $180,000, but I priced that lot myself. Which is right?`, category: "general", aiResolutionAttempts: 0 });
  });

  it("(a) auto-resolves ONLY after reading the lot pricing, with a reply that states the operator's own locked price", async () => {
    const reply =
      "I checked the locked price grid for this parcel, and the earlier answer was wrong. " +
      "Lot 2 is locked at your own price of $195,000, marked as an override; $180,000 is the price the rules give it. " +
      "The grid is what was locked on December 10, even if the rules were edited after. " +
      "Nothing has been changed by this reply.";
    const result = await resolveTicketWithPax(9292, ORG, {
      createCompletion: groundedModel([["get_lot_pricing_view", { parcel_id: mocks.PARCEL_ID }]], reply),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls).toEqual([{ name: "get_lot_pricing_view", args: { parcel_id: mocks.PARCEL_ID } }]);
    expect(result.autoResolved).toBe(true);
    expect(result.escalated).toBe(false);
    expect(result.response).toContain("locked at your own price of $195,000");
    expect(result.response).toContain("override");
    expect(result.response).not.toMatch(/I('ll| will) (change|update|relist|reprice|lock)/i);
    expect(mocks.inserted).toHaveLength(1);
  });

  it("(b) when the model escalates after the read, the ticket goes to a human and is not auto-resolved", async () => {
    const result = await resolveTicketWithPax(9292, ORG, {
      createCompletion: escalatingModel(
        [["get_lot_pricing_view", { parcel_id: mocks.PARCEL_ID }]],
        "The operator says the listing site shows a third price; a person should check where that listing price came from before anything is relied on.",
      ),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls.map((c) => c.name)).toEqual(["get_lot_pricing_view"]);
    expect(result.autoResolved).toBe(false);
    expect(result.escalated).toBe(true);
  });
});
