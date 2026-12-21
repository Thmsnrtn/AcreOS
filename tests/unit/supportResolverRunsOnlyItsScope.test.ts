/**
 * The support resolver runs only the tools it was given.
 *
 * `resolveTicketWithPax` offers the model a read / diagnose / draft subset of
 * the support catalog (RESOLVER_TOOL_NAMES) — "the broad self-healing mutators
 * stay in the interactive agent". Until 2026-12-08 that subset was enforced
 * only where tools were OFFERED: the dispatch loop handed whatever name the
 * model returned to `executeSupportTool`, which runs any tool in the catalog.
 * A model naming a tool it was never shown — from training, or because the
 * customer-written ticket text names one — ran it.
 *
 * Found by mutation: removing a vertical's cured `*_view` read from the subset
 * left every `*SupportDrillsResolver.test.ts` green, because the drills' model
 * called the tool by name and the loop dispatched it anyway. With the scope
 * enforced at dispatch those drills now go red when their cure leaves the
 * subset, which is what they were written to prove.
 *
 * Population: every tool in the REAL support catalog (`supportToolDefinitions`,
 * read through importOriginal) that the resolver did not offer on this turn —
 * the offer is read from the model call itself, not from a copy of the list.
 * Each one is called by the model; none may reach executeSupportTool.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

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
  const executed: string[] = [];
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
}));
vi.mock("../../server/ai/supportAgent", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/ai/supportAgent")>();
  return {
    ...real,
    executeSupportTool: vi.fn(async (name: string) => {
      mocks.executed.push(name);
      return { success: true, data: {} };
    }),
  };
});

import { resolveTicketWithPax, type ChatCompletionFn } from "../../server/ai/paxSupportResolver";
import { supportToolDefinitions } from "../../server/ai/supportAgent";
import type { Organization } from "@shared/schema";

const ORG = { id: 77, isFounder: false } as unknown as Organization;

type Call = { id: string; type: "function"; function: { name: string; arguments: string } };
const call = (id: string, name: string, args: Record<string, unknown> = {}): Call => ({
  id, type: "function", function: { name, arguments: JSON.stringify(args) },
});

/**
 * A model that reads the offer off its first request, then calls `pick(offered)`
 * by name, then escalates. Records every request it was sent.
 */
function scriptedModel(pick: (offered: string[]) => string[]) {
  const requests: Array<{ tools?: Array<{ function?: { name?: string } }>; messages: Array<Record<string, unknown>> }> = [];
  let offered: string[] = [];
  const fn = vi.fn(async (req: (typeof requests)[number]) => {
    requests.push(JSON.parse(JSON.stringify(req)));
    if (requests.length === 1) {
      offered = (req.tools ?? []).map((t) => String(t.function?.name));
      const names = pick(offered);
      return { choices: [{ message: { role: "assistant", content: null, tool_calls: names.map((n, i) => call(`c${i}`, n)) } }] };
    }
    return { choices: [{ message: { role: "assistant", content: null,
      tool_calls: [call("esc", "escalate_to_human", { summary: "Escalating." })] } }] };
  });
  return { fn: fn as unknown as ChatCompletionFn, requests, offered: () => offered };
}

const CATALOG = Object.keys(supportToolDefinitions as Record<string, unknown>);

describe("the support resolver dispatches only the tools it offered", () => {
  beforeEach(() => {
    mocks.reset();
    mocks.setTicket({ id: 9101, userId: "user-1", subject: "s", description: "d", category: "general", aiResolutionAttempts: 0 });
  });

  it("the catalog and the offer are both real and non-trivial (vacuity)", async () => {
    const model = scriptedModel(() => []);
    await resolveTicketWithPax(9101, ORG, { createCompletion: model.fn, tryGeniusOnEscalate: false });
    expect(CATALOG.length).toBeGreaterThanOrEqual(120); // 136 measured 2026-12-08
    expect(model.offered().length).toBeGreaterThanOrEqual(40);
    // Every offered tool is a real catalog entry — an offer with no definition
    // is a tool the model is told about and cannot call.
    expect(model.offered().filter((n) => !CATALOG.includes(n))).toEqual([]);
  });

  it("a tool in the catalog but not offered never runs, for every such tool", async () => {
    const model = scriptedModel((offered) => CATALOG.filter((n) => !offered.includes(n)));
    const result = await resolveTicketWithPax(9101, ORG, { createCompletion: model.fn, tryGeniusOnEscalate: false });
    const outOfScope = CATALOG.filter((n) => !model.offered().includes(n));
    // Vacuity floor: 50 -> 49 on 2026-12-20, when unlock_stuck_jobs moved from
    // "in the catalog, not offered" to offered (a diagnose read of the remedy
    // catalog). Measured: 49 catalog tools are not offered on this tree.
    expect(outOfScope.length, "the population this test reads").toBeGreaterThanOrEqual(49);
    expect(mocks.executed).toEqual([]);
    // The model is told, per call, that the tool did not run.
    const toolMessages = model.requests[1]!.messages.filter((m) => m.role === "tool");
    expect(toolMessages).toHaveLength(outOfScope.length);
    for (const m of toolMessages) {
      const body = JSON.parse(String(m.content));
      expect(body.success).toBe(false);
      expect(body.error).toMatch(/did not run/);
    }
    expect(result.toolsUsed.filter((n) => outOfScope.includes(n))).toEqual([]);
  });

  it("a name in no catalog at all never runs either", async () => {
    const model = scriptedModel(() => ["delete_everything", "stripe_resync_all"]);
    await resolveTicketWithPax(9101, ORG, { createCompletion: model.fn, tryGeniusOnEscalate: false });
    expect(mocks.executed).toEqual([]);
  });

  it("an offered read still runs (positive control — a loop that runs nothing is not 'scoped')", async () => {
    const model = scriptedModel((offered) => offered.filter((n) => n !== "draft_customer_response" && n !== "escalate_to_human").slice(0, 5));
    await resolveTicketWithPax(9101, ORG, { createCompletion: model.fn, tryGeniusOnEscalate: false });
    expect(mocks.executed).toHaveLength(5);
    expect(mocks.executed.every((n) => model.offered().includes(n))).toBe(true);
  });
});
