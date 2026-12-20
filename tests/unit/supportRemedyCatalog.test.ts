/**
 * The support remedy catalog is what the autonomous support path may DO.
 *
 * Founder direction 2026-12-19: support should fix a technical problem, not
 * only answer it, and only what truly needs the founder should reach him. Until
 * this change the autonomous resolver (resolveTicketWithPax — the pass that
 * runs on every new ticket) could read and reply, and nothing else: every
 * state-changing support tool was reachable only from live chat.
 *
 * shared/support/remedyCatalog.ts is now the one registry of what that pass may
 * change, and the resolver consumes it — the remedies are in its dispatch set
 * and the playbook is in its prompt. What this file proves, against the REAL
 * offer the resolver sends the model (read off the model call, not a copy of
 * the list):
 *
 *   1. both directions of adoption — every admitted remedy is offered, and
 *      every side-effecting tool the resolver offers is an admitted remedy
 *      (a mutator cannot reach the autonomous loop without a catalog entry);
 *   2. no tool the catalog refuses is offered;
 *   3. every catalog tool exists as a definition AND a dispatch case;
 *   4. the lane the prompt states is the lane dispatch enforces
 *      (ALWAYS_ASK_SUPPORT_TOOLS), so the model is never told a confirm-lane
 *      fix runs on its own;
 *   5. a reply is written from a remedy's RESULT: a turn that runs a remedy
 *      cannot also record the reply.
 *
 * Population: the offered set (≥ 90 tools measured) and the catalog's own
 * lists, each with a vacuity floor.
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { stripComments } from "../helpers/stripComments";

const mocks = vi.hoisted(() => {
  let ticket: Record<string, unknown> | null = null;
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
    insert: vi.fn(() => ({ values: vi.fn(async () => undefined) })),
    update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(async () => undefined) })) })),
  };
  const executed: Array<{ name: string; userId: unknown }> = [];
  return {
    db,
    executed,
    setTicket: (t: Record<string, unknown>) => { ticket = t; },
    reset: () => { executed.length = 0; ticket = null; },
  };
});

vi.mock("../../server/db", () => ({ db: mocks.db }));
vi.mock("../../server/services/customerSupportAutoResolver", () => ({
  customerSupportAutoResolver: { attemptResolution: vi.fn(async () => ({ autoResolved: false })) },
}));
vi.mock("../../server/services/andrei/supportResolverCalibration", () => ({
  recordSupportResolveDecision: vi.fn(async () => undefined),
  gradeAutoResolvedTicket: vi.fn(async () => undefined),
}));
vi.mock("../../server/ai/supportAgent", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/ai/supportAgent")>();
  return {
    ...real,
    executeSupportTool: vi.fn(async (name: string, _args: unknown, _org: unknown, _t: unknown, opts?: { userId?: unknown }) => {
      mocks.executed.push({ name, userId: opts?.userId });
      return { success: true, data: { totalRetried: 2 } };
    }),
  };
});

import { resolveTicketWithPax, type ChatCompletionFn } from "../../server/ai/paxSupportResolver";
import { supportToolDefinitions, PAUSE_SAFE_SUPPORT_TOOLS } from "../../server/ai/supportAgent";
import { ALWAYS_ASK_SUPPORT_TOOLS } from "@shared/pax-controls";
import { REMEDY_CATALOG, admittedRemedyTools, renderRemedyPlaybook } from "@shared/support/remedyCatalog";

const SUPPORT_CASE_CLASSES = REMEDY_CATALOG.caseClasses;
const FOUNDER_SUPPORT_CASES = REMEDY_CATALOG.founderCases;
const REMEDY_TOOLS_NOT_ADMITTED = REMEDY_CATALOG.notAdmitted;
const catalogDiagnoseTools = REMEDY_CATALOG.diagnoseTools;
const remedyLane = REMEDY_CATALOG.laneOf;
import type { Organization } from "@shared/schema";

const ORG = { id: 77, isFounder: false } as unknown as Organization;
const TICKET = { id: 9201, userId: "user-9", subject: "s", description: "d", category: "general", aiResolutionAttempts: 0 };

type Call = { id: string; type: "function"; function: { name: string; arguments: string } };
const call = (id: string, name: string, args: Record<string, unknown> = {}): Call => ({
  id, type: "function", function: { name, arguments: JSON.stringify(args) },
});
type Req = { tools?: Array<{ function?: { name?: string } }>; messages: Array<Record<string, unknown>> };

/** A model that answers each request with the next scripted turn (escalating once the script runs out). */
function scriptedModel(turns: Array<Call[]>) {
  const requests: Req[] = [];
  const fn = vi.fn(async (req: Req) => {
    requests.push(JSON.parse(JSON.stringify(req)));
    const next = turns[requests.length - 1] ?? [call("esc", "escalate_to_human", { summary: "Escalating." })];
    return { choices: [{ message: { role: "assistant", content: null, tool_calls: next } }] };
  });
  return { fn: fn as unknown as ChatCompletionFn, requests };
}

async function offeredAndPrompt(): Promise<{ offered: string[]; system: string }> {
  const model = scriptedModel([]);
  await resolveTicketWithPax(TICKET.id, ORG, { createCompletion: model.fn, tryGeniusOnEscalate: false });
  const first = model.requests[0]!;
  const offered = (first.tools ?? []).map((t) => String(t.function?.name));
  const system = String(first.messages.find((m) => m.role === "system")?.content ?? "");
  return { offered, system };
}

const DEFINED = Object.keys(supportToolDefinitions as Record<string, unknown>);
const DISPATCH_SOURCE = stripComments(readFileSync("server/ai/supportAgent.ts", "utf8"));
const hasCase = (tool: string) => DISPATCH_SOURCE.includes(`case "${tool}":`);
const TERMINAL = new Set(["draft_customer_response", "escalate_to_human"]);

describe("the support remedy catalog", () => {
  beforeEach(() => {
    mocks.reset();
    mocks.setTicket({ ...TICKET });
  });

  it("is non-trivial (vacuity floors)", () => {
    expect(SUPPORT_CASE_CLASSES.length).toBeGreaterThanOrEqual(5);
    expect(admittedRemedyTools().length).toBeGreaterThanOrEqual(6);
    expect(catalogDiagnoseTools().length).toBeGreaterThanOrEqual(8);
    expect(FOUNDER_SUPPORT_CASES.length).toBeGreaterThanOrEqual(5);
    expect(REMEDY_TOOLS_NOT_ADMITTED.length).toBeGreaterThanOrEqual(3);
    // Both lanes are populated — a catalog whose every remedy waits for a tap
    // (or none does) would pass the lane check below vacuously.
    expect(admittedRemedyTools().filter((t) => remedyLane(t) === "auto").length).toBeGreaterThanOrEqual(1);
    expect(admittedRemedyTools().filter((t) => remedyLane(t) === "customer_confirm").length).toBeGreaterThanOrEqual(1);
  });

  it("names only real support tools: a definition AND a dispatch case for each", () => {
    const named = [...admittedRemedyTools(), ...catalogDiagnoseTools(), ...REMEDY_TOOLS_NOT_ADMITTED.map((r) => r.tool)];
    expect(named.filter((t) => !DEFINED.includes(t))).toEqual([]);
    expect(named.filter((t) => !hasCase(t))).toEqual([]);
  });

  it("states each remedy's lane from the set dispatch enforces", () => {
    for (const t of admittedRemedyTools()) {
      expect(remedyLane(t), t).toBe(ALWAYS_ASK_SUPPORT_TOOLS.has(t) ? "customer_confirm" : "auto");
    }
    const playbook = renderRemedyPlaybook();
    for (const t of admittedRemedyTools()) {
      const label = ALWAYS_ASK_SUPPORT_TOOLS.has(t) ? "[waits for the customer's tap]" : "[runs now]";
      expect(playbook, t).toContain(`${t} ${label}`);
    }
  });

  it("is adopted by the resolver: every admitted remedy and diagnose read is offered", async () => {
    const { offered, system } = await offeredAndPrompt();
    expect(offered.length, "the offer this test reads").toBeGreaterThanOrEqual(90);
    expect(admittedRemedyTools().filter((t) => !offered.includes(t))).toEqual([]);
    expect(catalogDiagnoseTools().filter((t) => !offered.includes(t))).toEqual([]);
    // The playbook the model reads is the catalog's own rendering.
    expect(system).toContain(renderRemedyPlaybook());
  });

  it("the reverse: every side-effecting tool the resolver offers is an admitted remedy", async () => {
    const { offered } = await offeredAndPrompt();
    const sideEffecting = offered.filter((t) => !PAUSE_SAFE_SUPPORT_TOOLS.has(t) && !TERMINAL.has(t));
    expect(sideEffecting.length, "side-effecting tools offered").toBeGreaterThanOrEqual(admittedRemedyTools().length);
    expect(sideEffecting.filter((t) => !admittedRemedyTools().includes(t))).toEqual([]);
  });

  it("never offers a tool the catalog refuses", async () => {
    const { offered } = await offeredAndPrompt();
    expect(REMEDY_TOOLS_NOT_ADMITTED.map((r) => r.tool).filter((t) => offered.includes(t))).toEqual([]);
  });

  it("a refused tool never runs even when the model names it (dispatch guard)", async () => {
    const model = scriptedModel([REMEDY_TOOLS_NOT_ADMITTED.map((r, i) => call(`n${i}`, r.tool))]);
    await resolveTicketWithPax(TICKET.id, ORG, { createCompletion: model.fn, tryGeniusOnEscalate: false });
    expect(mocks.executed).toEqual([]);
  });

  it("a remedy runs through executeSupportTool as the ticket's own user", async () => {
    const model = scriptedModel([[call("r1", "retry_failed_jobs", { job_type: "all" })]]);
    const result = await resolveTicketWithPax(TICKET.id, ORG, { createCompletion: model.fn, tryGeniusOnEscalate: false });
    expect(mocks.executed).toEqual([{ name: "retry_failed_jobs", userId: "user-9" }]);
    expect(result.toolsUsed).toContain("retry_failed_jobs");
  });

  it("a turn that runs a remedy cannot also record the reply — the reply comes from the result", async () => {
    const model = scriptedModel([
      [
        call("r1", "retry_failed_jobs", { job_type: "all" }),
        call("d1", "draft_customer_response", { response_text: "All fixed!", confidence_score: 95 }),
      ],
      [call("d2", "draft_customer_response", { response_text: "I re-queued 2 failed jobs.", confidence_score: 15 })],
    ]);
    const result = await resolveTicketWithPax(TICKET.id, ORG, { createCompletion: model.fn, tryGeniusOnEscalate: false });
    expect(mocks.executed.map((e) => e.name)).toEqual(["retry_failed_jobs"]);
    // The same-turn draft was refused, and the model was told so…
    const secondRequestTools = model.requests[1]!.messages.filter((m) => m.role === "tool");
    const refusal = secondRequestTools.find((m) => m.tool_call_id === "d1");
    expect(JSON.parse(String(refusal?.content)).success).toBe(false);
    // …and the reply that counted is the one written after the result.
    expect(result.confidence).toBe(15);
    expect(result.autoResolved).toBe(false);
  });

  it("a draft with no remedy in its turn is still recorded at once (positive control)", async () => {
    const model = scriptedModel([
      [call("d1", "draft_customer_response", { response_text: "Here is how.", confidence_score: 20 })],
    ]);
    const result = await resolveTicketWithPax(TICKET.id, ORG, { createCompletion: model.fn, tryGeniusOnEscalate: false });
    expect(model.requests).toHaveLength(1);
    expect(result.confidence).toBe(20);
  });
});
