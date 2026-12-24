/**
 * Short-term rental drill 3 — the resolver leg ("Pax told me X").
 *
 * Drives the REAL support resolver gate (mocked model, mocked db, the
 * buyHoldSupportDrillsResolver.test.ts pattern) through the drill's ticket:
 * the operator says Pax told them no stays are recorded on their cabin, but
 * they imported their Airbnb export last week. The model reads
 * get_str_stays_view and drafts the correction: two stays are recorded on the
 * property, with what was and was not recorded said plainly. High confidence
 * after a read means auto-resolve is correct because the reply is grounded
 * in the read. A second case: the model escalates instead of answering, and
 * the gate sends the ticket to a human.
 *
 * executeSupportTool is stubbed at the module seam with a payload carrying
 * the verbatim coverage text the real paxGetStrStays produces for this
 * fixture; the read itself runs for real in strSupportDrills.test.ts
 * (drill 3). No live LLM, no staging, stated plainly in the drill record.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const RESOLVER_NAMES = [
    "search_knowledge_base", "search_resolved_tickets", "get_similar_resolutions",
    "get_troubleshooting_steps", "diagnose_account", "check_data_integrity",
    "get_account_summary", "get_str_stays_view", "get_str_performance_view",
    "get_str_underwriting_decision_view",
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
  const PROPERTY_ID = 1501;
  const grounded = {
    success: true,
    data: {
      coverage: "Coverage: this answer lists the nightly stays recorded on this one property, newest check-in first. An amount shown as null was not recorded — it is not zero. Guest names are not included. It covers only the nightly stays and units entered or imported into THIS account — it does not include bookings that live only on Airbnb, VRBO or another channel, properties managed in another system, or any other account's stays. Eighty Chains has no live channel sync and suggests no market rate.",
      propertyId: PROPERTY_ID,
      statusFilter: null,
      totalStays: 2,
      returned: 2,
      truncated: false,
      stays: [
        { stayId: "stay-b", unitId: null, channel: "airbnb", checkIn: "2026-11-12", checkOut: "2026-11-14", nights: 2, status: "booked", grossBookingCents: 36000, channelFeeCents: null, cleaningFeeCents: null, taxesCents: null, payoutCents: null },
        { stayId: "stay-a", unitId: "3f8a2c61-9d4e-4b7a-8c15-6e2b0d9f7a43", channel: "airbnb", checkIn: "2026-11-06", checkOut: "2026-11-09", nights: 3, status: "booked", grossBookingCents: 54000, channelFeeCents: null, cleaningFeeCents: 8000, taxesCents: 6000, payoutCents: null },
      ],
    },
  };
  const performance = { current: grounded as unknown };
  return { db, inserted, updated, toolCalls, RESOLVER_NAMES, performance, grounded, PROPERTY_ID,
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
    if (name === "get_str_stays_view") return mocks.performance.current;
    return { success: true, data: {} };
  }),
}));

import { resolveTicketWithPax } from "../../server/ai/paxSupportResolver";
import type { ChatCompletionFn } from "../../server/ai/paxSupportResolver";
import type { Organization } from "@shared/schema";

const ORG = { id: 194, isFounder: false } as unknown as Organization;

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

describe("STR drill 3 — 'Pax told me X': the support reply corrects 'no stays recorded' from the stays read", () => {
  beforeEach(() => {
    mocks.reset();
    mocks.setTicket({ id: 9494, userId: "user-1", subject: "Pax says I have no bookings", description: `Pax told me no stays are recorded on property ${mocks.PROPERTY_ID}, but I imported my Airbnb export last week. Did the import fail?`, category: "general", aiResolutionAttempts: 0 });
  });

  it("(a) auto-resolves ONLY after reading the stays, with a reply that lists what is recorded and what is not", async () => {
    const reply =
      "I checked the stays recorded on this property, and the earlier answer was wrong: two Airbnb stays are recorded, November 6 to 9 and November 12 to 14. " +
      "The second stay has no cleaning fee, taxes or payout recorded, so those amounts are missing, not zero. " +
      "Eighty Chains only knows the stays you entered or imported; it has no live link to Airbnb. " +
      "Nothing was changed by this reply.";
    const result = await resolveTicketWithPax(9494, ORG, {
      createCompletion: groundedModel([["get_str_stays_view", { property_id: mocks.PROPERTY_ID }]], reply),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls).toEqual([{ name: "get_str_stays_view", args: { property_id: mocks.PROPERTY_ID } }]);
    expect(result.autoResolved).toBe(true);
    expect(result.escalated).toBe(false);
    expect(result.response).toContain("two Airbnb stays are recorded");
    expect(result.response).toContain("missing, not zero");
    expect(result.response).not.toMatch(/I('ll| will) (record|import|sync|charge|send)/i);
    expect(mocks.inserted).toHaveLength(1);
  });

  it("(b) when the model escalates after the read, the ticket goes to a human and is not auto-resolved", async () => {
    const result = await resolveTicketWithPax(9494, ORG, {
      createCompletion: escalatingModel(
        [["get_str_stays_view", { property_id: mocks.PROPERTY_ID }]],
        "The operator says the export had six stays and only two are recorded; a person should look at the file they imported.",
      ),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls.map((c) => c.name)).toEqual(["get_str_stays_view"]);
    expect(result.autoResolved).toBe(false);
    expect(result.escalated).toBe(true);
  });
});
