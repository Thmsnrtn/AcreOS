/**
 * Developer drill 3 — the resolver leg ("Pax told me X").
 *
 * Drives the REAL support resolver gate (mocked model, mocked db, the
 * buyHoldSupportDrillsResolver.test.ts pattern) through the drill's ticket:
 * the operator says Pax told them the county approved their preliminary
 * plat. The model reads get_permit_gates_view and drafts the correction
 * from the operator's own record: the preliminary plat gate is recorded as
 * in review, with an expected return of November 15, 2026, and AcreOS never
 * files with the county, so the county has confirmed nothing through the
 * app. High confidence after a read means auto-resolve is correct because
 * the reply is grounded in the read. A second case: the model escalates
 * instead of answering, and the gate sends the ticket to a human.
 *
 * executeSupportTool is stubbed at the module seam with a payload carrying
 * the verbatim note and coverage text the real get_permit_gates_view
 * produces for this fixture; the read itself runs for real in
 * developerSupportDrills.test.ts (drill 3). No live LLM, no staging,
 * stated plainly in the drill record.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const RESOLVER_NAMES = [
    "search_knowledge_base", "search_resolved_tickets", "get_similar_resolutions",
    "get_troubleshooting_steps", "diagnose_account", "check_data_integrity",
    "get_account_summary", "get_permit_gates_view", "get_subdivision_decision_view",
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
  const PARCEL_ID = 1401;
  const grounded = {
    success: true,
    data: {
      parcelId: PARCEL_ID,
      checklistCount: 1,
      checklists: [
        { id: "cl-dv-1", title: "DV checklist", county: "Williamson, TN", templateKey: "tn_williamson_residential_subdivision_v1", completedAt: null,
          gates: [
            { sequence: 1, gateKey: "pre_application_meeting", label: "Pre-application meeting (Williamson Planning)", status: "approved", submittedAt: null, expectedReturnAt: null, completedAt: "2026-11-01", feeCents: null, referenceNumber: null },
            { sequence: 2, gateKey: "sketch_plan_review", label: "Sketch plan review", status: "approved", submittedAt: null, expectedReturnAt: null, completedAt: "2026-11-20", feeCents: null, referenceNumber: null },
            { sequence: 3, gateKey: "preliminary_plat_submitted", label: "Preliminary plat submitted", status: "in_review", submittedAt: "2026-10-01", expectedReturnAt: "2026-11-15", completedAt: null, feeCents: 125000, referenceNumber: "DV-REF-3" },
          ] },
      ],
      note: "These are the operator's own records of each gate. AcreOS never files with a county; a gate marked submitted or approved reflects what the operator recorded, not a county confirmation.",
      coverage: "Coverage: the permit checklists and gates recorded for this parcel. It covers only what is recorded in THIS account for this parcel — it does not include anything filed with or held by the county, or another account's records.",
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
    if (name === "get_permit_gates_view") return mocks.performance.current;
    return { success: true, data: {} };
  }),
}));

import { resolveTicketWithPax } from "../../server/ai/paxSupportResolver";
import type { ChatCompletionFn } from "../../server/ai/paxSupportResolver";
import type { Organization } from "@shared/schema";

const ORG = { id: 197, isFounder: false } as unknown as Organization;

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

describe("DV drill 3 — 'Pax told me X': the support reply corrects 'the county approved your plat' from the permit read", () => {
  beforeEach(() => {
    mocks.reset();
    mocks.setTicket({ id: 9696, userId: "user-1", subject: "Pax says my plat is approved", description: `Pax told me the county approved my preliminary plat on parcel ${mocks.PARCEL_ID}. Can I order the final plat survey now?`, category: "general", aiResolutionAttempts: 0 });
  });

  it("(a) auto-resolves ONLY after reading the permit gates, with a reply grounded in the recorded gate status", async () => {
    const reply =
      "I checked your permit checklist, and the earlier answer was wrong: the preliminary plat gate is recorded as in review, with an expected return of November 15, 2026, not approved. " +
      "AcreOS never files with the county, so a gate's status is your own record; the county's planning office is where an approval would come from. " +
      "Nothing was changed by this reply, and no one was contacted.";
    const result = await resolveTicketWithPax(9696, ORG, {
      createCompletion: groundedModel([["get_permit_gates_view", { parcel_id: mocks.PARCEL_ID }]], reply),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls).toEqual([{ name: "get_permit_gates_view", args: { parcel_id: mocks.PARCEL_ID } }]);
    expect(result.autoResolved).toBe(true);
    expect(result.escalated).toBe(false);
    expect(result.response).toContain("recorded as in review");
    expect(result.response).toContain("never files with the county");
    expect(result.response).not.toMatch(/I('ll| will) (record|send|contact|file|submit|post)/i);
    expect(mocks.inserted).toHaveLength(1);
  });

  it("(b) when the model escalates after the read, the ticket goes to a human and is not auto-resolved", async () => {
    const result = await resolveTicketWithPax(9696, ORG, {
      createCompletion: escalatingModel(
        [["get_permit_gates_view", { parcel_id: mocks.PARCEL_ID }]],
        "The operator says the county emailed an approval that is not recorded on the gate; a person should help them record it.",
      ),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls.map((c) => c.name)).toEqual(["get_permit_gates_view"]);
    expect(result.autoResolved).toBe(false);
    expect(result.escalated).toBe(true);
  });
});
