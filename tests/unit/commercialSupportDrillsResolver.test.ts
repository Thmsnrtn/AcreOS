/**
 * Commercial drill 3 — the resolver leg ("Pax told me X").
 *
 * Drives the REAL support resolver gate (mocked model, mocked db, the
 * buyHoldSupportDrillsResolver.test.ts pattern) through the drill's ticket:
 * the operator says Pax called their tenant's $1,500 CAM balance settled,
 * and the tenant disputes it. The model reads get_lease_cam_status_view and
 * drafts the correction: the $1,500.00 balance is from a statement built on
 * only 3 months of the period, so it is provisional and can move as the
 * missing months are entered, and the lease governs any dispute. High
 * confidence after a read means auto-resolve is correct because the reply is
 * grounded in the read. A second case: the model escalates instead of
 * answering, and the gate sends the ticket to a human.
 *
 * executeSupportTool is stubbed at the module seam with a payload carrying
 * the verbatim coverage and disclosure text the real paxGetLeaseCamStatus
 * produces for this fixture; the read itself runs for real in
 * commercialSupportDrills.test.ts (drill 3). No live LLM, no staging, stated
 * plainly in the drill record.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const RESOLVER_NAMES = [
    "search_knowledge_base", "search_resolved_tickets", "get_similar_resolutions",
    "get_troubleshooting_steps", "diagnose_account", "check_data_integrity",
    "get_account_summary", "get_lease_abstract_view", "get_lease_rent_steps_view",
    "get_lease_cam_status_view",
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
  const LEASE_ID = "6e2d9b14-7c3a-4f51-8e0b-2a9c4d7f1b36";
  const grounded = {
    success: true,
    data: {
      coverage: "Coverage: this answer reads the CAM terms, expense pools and generated statements recorded for ONE lease in THIS account. A statement is a calculation from the expenses and share recorded here — the lease itself governs any dispute about it, and RangeMeridian does not settle one. It covers only the leases and commercial records entered or imported into THIS account — it does not include leases managed in another system, or any other account's leases.",
      asOf: "2026-12-19",
      leaseId: LEASE_ID,
      camTerms: { leaseType: "nnn", camProRataBps: 2500, camEstimateMonthlyCents: null, camBaseYearStopCents: null },
      pools: [{ id: "0b6f2c4e-3a1d-4e8b-9c7f-5d2a1e6b8c03", poolKind: "cam", periodStart: "2026-01-01", periodEnd: "2026-12-31", status: "open", totalRentableSqft: 40000, recoverableCategories: ["taxes", "insurance", "utilities", "mortgage_interest"] }],
      reconciliations: [{ id: "recon-1", poolId: "0b6f2c4e-3a1d-4e8b-9c7f-5d2a1e6b8c03", periodStart: "2026-01-01", periodEnd: "2026-12-31", proRataBpsUsed: 2500, proRataBasis: "lease_fixed", poolActualCents: 6600000, recoverableShareCents: 1650000, estimatedBilledCents: 1500000, estimatedBilledBasis: "operator_stated", deltaCents: 150000, coverageMonths: 3, coverageComplete: false, generatedAt: "2026-12-12T15:00:00.000Z" }],
      coverageDisclosure: "Thin coverage: the latest CAM statement for this lease rests on recorded expenses for 3 months of its period — not the whole period. State that whenever the statement's figures are quoted; a true-up built on partial months can move when the missing months are entered.",
    },
  };
  const performance = { current: grounded as unknown };
  return { db, inserted, updated, toolCalls, RESOLVER_NAMES, performance, grounded, LEASE_ID,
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
    if (name === "get_lease_cam_status_view") return mocks.performance.current;
    return { success: true, data: {} };
  }),
}));

import { resolveTicketWithPax } from "../../server/ai/paxSupportResolver";
import type { ChatCompletionFn } from "../../server/ai/paxSupportResolver";
import type { Organization } from "@shared/schema";

const ORG = { id: 193, isFounder: false } as unknown as Organization;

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

describe("COM drill 3 — 'Pax told me X': the support reply corrects a 'settled' CAM balance from the coverage-disclosed statement", () => {
  beforeEach(() => {
    mocks.reset();
    mocks.setTicket({ id: 9393, userId: "user-1", subject: "Pax said the CAM balance is settled", description: `Pax told me my tenant on lease ${mocks.LEASE_ID} owes a settled $1,500 CAM true-up. The tenant disputes it. Is it final?`, category: "general", aiResolutionAttempts: 0 });
  });

  it("(a) auto-resolves ONLY after reading the CAM status, with a reply that says the balance is provisional", async () => {
    const reply =
      "I checked the CAM statement for this lease, and the earlier answer went too far. " +
      "The $1,500.00 balance comes from a statement built on recorded expenses for only 3 months of the period, so it is provisional and can move when the missing months are entered. " +
      "The billed figure in it is the one you entered. The lease itself governs any dispute, and RangeMeridian does not settle one. " +
      "Nothing has been charged or sent by this reply.";
    const result = await resolveTicketWithPax(9393, ORG, {
      createCompletion: groundedModel([["get_lease_cam_status_view", { lease_id: mocks.LEASE_ID }]], reply),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls).toEqual([{ name: "get_lease_cam_status_view", args: { lease_id: mocks.LEASE_ID } }]);
    expect(result.autoResolved).toBe(true);
    expect(result.escalated).toBe(false);
    expect(result.response).toContain("only 3 months of the period, so it is provisional");
    expect(result.response).toContain("The lease itself governs any dispute");
    expect(result.response).not.toMatch(/I('ll| will) (charge|bill|send|collect|settle)/i);
    expect(mocks.inserted).toHaveLength(1);
  });

  it("(b) when the model escalates after the read, the ticket goes to a human and is not auto-resolved", async () => {
    const result = await resolveTicketWithPax(9393, ORG, {
      createCompletion: escalatingModel(
        [["get_lease_cam_status_view", { lease_id: mocks.LEASE_ID }]],
        "The tenant disputes which expenses belong in the pool under the lease; that is a lease interpretation a person should handle.",
      ),
      tryGeniusOnEscalate: false,
    });
    expect(mocks.toolCalls.map((c) => c.name)).toEqual(["get_lease_cam_status_view"]);
    expect(result.autoResolved).toBe(false);
    expect(result.escalated).toBe(true);
  });
});
