/**
 * One ticket, at most one standing Pax answer — on PostgreSQL.
 *
 * The defect (notes drill 3, N9-DEF-2, ticket half): a ticket is worked by
 * two resolution passes — the first-response pass fired at creation and an
 * explicit pax-resolve. Each read the ticket, spent seconds with the model,
 * then wrote unconditionally. One pass posted a confident wrong answer; the
 * other escalated and re-opened the ticket with that answer still standing on
 * the thread, and both wrote the same attempts count.
 *
 * A mock cannot hold a row lock, so this drives the real resolver
 * (resolveTicketWithPax) and the real settlement against a real database; only
 * the model and the tool executor are stand-ins. The passes are interleaved
 * deliberately: every pass has read the ticket before any pass settles.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
useRealDb("ticketSingleStandingAnswer.realdb.test.ts");

vi.mock("../../server/ai/supportAgent", () => ({
  PAX_SYSTEM_PROMPT: "You are Pax.",
  getOpenAIClient: () => { throw new Error("no live client in this test"); },
  supportToolDefinitions: new Proxy({}, {
    get: (_t, name) => ({ name: String(name), description: String(name), parameters: { type: "object", properties: {} } }),
  }),
  executeSupportTool: vi.fn(async () => ({ success: true, data: {} })),
}));
vi.mock("../../server/services/customerSupportAutoResolver", () => ({
  customerSupportAutoResolver: { attemptResolution: vi.fn(async () => ({ autoResolved: false })) },
}));
vi.mock("../../server/services/andrei/supportResolverCalibration", async (importActual) => ({
  ...(await importActual<typeof import("../../server/services/andrei/supportResolverCalibration")>()),
  recordSupportResolveDecision: vi.fn(async () => undefined),
}));

import type { ChatCompletionFn } from "../../server/ai/paxSupportResolver";
import type { Organization } from "@shared/schema";

const tag = `single-answer-${randomUUID().slice(0, 8)}`;
// The customer-facing withdrawal, pinned word for word: changing what a customer
// reads when an answer is taken back is a decision, not a refactor.
// 2026-12-22 (founder ruling, #1043): it said "A specialist is reviewing this
// ticket". No people staff support, so it now says what really happens next.
const WITHDRAWAL_MESSAGE =
  "I'm withdrawing the answer I posted above. On a second check I could not confirm it, " +
  "so please don't rely on it. I've passed this ticket to the RangeMeridian team. I can't tell you when they will answer. " +
  "The ticket stays open, and a reply will appear here.";
const FABRICATION = "Serviced Notes: 0 / Acquired Notes: 0 — no active notes in either book.";

/** A gate every pass waits at after reading the ticket and before settling. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  return { opened, open };
}

function modelSaying(tool: "draft_customer_response" | "escalate_to_human", args: Record<string, unknown>, wait: Promise<void>, arrived: () => void): ChatCompletionFn {
  return (async () => {
    arrived();
    await wait;
    return { choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: tool, arguments: JSON.stringify(args) } }] } }] };
  }) as unknown as ChatCompletionFn;
}

describe.runIf(realDbAvailable)("one ticket carries at most one standing Pax answer", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
  let org: Organization;
  let otherOrgId: number;

  beforeAll(async () => {
    const { db } = await import("../../server/db"); const { organizations } = await import("@shared/schema");
    [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning();
    const [other] = await db.insert(organizations).values({ name: `${tag}-b`, slug: `${tag}-b`, ownerId: `${tag}-b-o` } as never).returning();
    otherOrgId = other.id;
  });
  afterAll(async () => {
    const { db } = await import("../../server/db"); const { organizations, supportTickets, supportTicketMessages } = await import("@shared/schema"); const { eq, inArray } = await import("drizzle-orm");
    const ids = (await db.select({ id: supportTickets.id }).from(supportTickets).where(eq(supportTickets.organizationId, org.id))).map((r) => r.id);
    if (ids.length) await db.delete(supportTicketMessages).where(inArray(supportTicketMessages.ticketId, ids));
    await db.delete(supportTickets).where(eq(supportTickets.organizationId, org.id));
    await db.delete(organizations).where(inArray(organizations.id, [org.id, otherOrgId]));
  });

  async function newTicket(): Promise<number> {
    const { db } = await import("../../server/db"); const { supportTickets } = await import("@shared/schema");
    const [t] = await db.insert(supportTickets).values({
      organizationId: org.id, userId: `${tag}-u`, subject: "How many notes do I have?",
      description: "Tell me how many notes are in each of my books.", category: "general", assignedAgent: "pax",
    }).returning();
    return t.id;
  }
  async function state(ticketId: number) {
    const { db } = await import("../../server/db"); const { supportTickets, supportTicketMessages } = await import("@shared/schema"); const { eq, asc } = await import("drizzle-orm");
    const [ticket] = await db.select().from(supportTickets).where(eq(supportTickets.id, ticketId));
    const messages = await db.select().from(supportTicketMessages).where(eq(supportTicketMessages.ticketId, ticketId)).orderBy(asc(supportTicketMessages.id));
    return { ticket, agent: messages.filter((m) => m.role === "agent").map((m) => m.content) };
  }
  /** Start passes that have ALL read the ticket before any may settle; returns their release handles. */
  async function startPasses(ticketId: number, kinds: Array<"answer" | "escalate">, tryGeniusOnEscalate = false) {
    const { resolveTicketWithPax } = await import("../../server/ai/paxSupportResolver");
    let arrivedCount = 0; let allArrived!: () => void;
    const everyoneRead = new Promise<void>((r) => { allArrived = r; });
    const arrived = () => { if (++arrivedCount === kinds.length) allArrived(); };
    const passes = kinds.map((kind) => {
      const g = gate();
      const model = kind === "answer"
        ? modelSaying("draft_customer_response", { response_text: FABRICATION, confidence_score: 95, resolution_type: "answer_question" }, g.opened, arrived)
        : modelSaying("escalate_to_human", { summary: "Could not confirm the counts." }, g.opened, arrived);
      return { release: g.open, done: resolveTicketWithPax(ticketId, org, { createCompletion: model, tryGeniusOnEscalate }) };
    });
    await everyoneRead;
    return passes;
  }

  it("the drill: the answering pass settles first, the escalating pass withdraws its answer", async () => {
    const id = await newTicket();
    const [answer, escalate] = await startPasses(id, ["answer", "escalate"]);
    answer.release(); expect((await answer.done).autoResolved).toBe(true);
    expect((await state(id)).ticket.status).toBe("resolved");
    escalate.release(); const second = await escalate.done;
    expect(second.escalated).toBe(true);
    const after = await state(id);
    expect(after.agent).toEqual([FABRICATION, WITHDRAWAL_MESSAGE]);
    expect(after.ticket).toMatchObject({ status: "open", resolutionType: "escalated", assignedAgent: null, resolution: null, resolvedAt: null });
    expect(after.ticket.aiResolutionAttempts).toBe(2);
    // the withdrawn auto-resolve is labelled a miss on the calibration loop
    expect(after.ticket).toMatchObject({ aiResolutionOutcome: "reopened", aiResolutionReopened: true });
  });

  it("the other order: once a pass has escalated, a slower pass does not post its answer", async () => {
    const id = await newTicket();
    const [answer, escalate] = await startPasses(id, ["answer", "escalate"]);
    escalate.release(); expect((await escalate.done).escalated).toBe(true);
    answer.release(); const late = await answer.done;
    expect(late).toMatchObject({ autoResolved: false, escalated: false, superseded: true, response: "" });
    const after = await state(id);
    expect(after.agent).toEqual([]);
    expect(after.ticket).toMatchObject({ status: "open", resolutionType: "escalated", resolution: null });
    expect(after.ticket.aiResolutionAttempts).toBe(1);
  });

  it("eight passes that all want to answer post exactly one answer", async () => {
    const id = await newTicket();
    const passes = await startPasses(id, Array.from({ length: 8 }, () => "answer" as const));
    passes.forEach((p) => p.release());
    const results = await Promise.all(passes.map((p) => p.done));
    expect(results.filter((r) => r.autoResolved)).toHaveLength(1);
    expect(results.filter((r) => r.superseded)).toHaveLength(7);
    const after = await state(id);
    expect(after.agent).toEqual([FABRICATION]);
    expect(after.ticket).toMatchObject({ status: "resolved", resolvedBy: "pax" });
    expect(after.ticket.aiResolutionAttempts).toBe(1);
  });

  it("released together, in whatever order they land, no answer is left standing over an escalation", async () => {
    for (let round = 0; round < 6; round++) {
      const id = await newTicket();
      const passes = await startPasses(id, ["answer", "escalate", "answer", "escalate"]);
      passes.forEach((p) => p.release());
      await Promise.all(passes.map((p) => p.done));
      const after = await state(id);
      expect(after.ticket.status, `round ${round}`).toBe("open");
      expect(after.ticket.resolution, `round ${round}`).toBeNull();
      expect(after.agent.filter((m) => m === FABRICATION).length, `round ${round}`).toBeLessThanOrEqual(1);
      // an answer that was posted is always followed by its withdrawal
      if (after.agent.includes(FABRICATION)) expect(after.agent, `round ${round}`).toEqual([FABRICATION, WITHDRAWAL_MESSAGE]);
      else expect(after.agent, `round ${round}`).toEqual([]);
    }
  });

  it("a pass never re-opens, or answers on, a ticket a person closed while it was working", async () => {
    const { db } = await import("../../server/db"); const { supportTickets } = await import("@shared/schema"); const { eq } = await import("drizzle-orm");
    for (const kind of ["answer", "escalate"] as const) {
      const id = await newTicket();
      const [pass] = await startPasses(id, [kind]);
      await db.update(supportTickets).set({ status: "closed", resolution: "Handled by phone." }).where(eq(supportTickets.id, id));
      pass.release();
      expect((await pass.done).superseded, kind).toBe(true);
      const after = await state(id);
      expect(after.agent, kind).toEqual([]);
      expect(after.ticket, kind).toMatchObject({ status: "closed", resolution: "Handled by phone." });
    }
  });

  it("the second-opinion path, which writes on its own, is not entered once another pass has settled", async () => {
    const { customerSupportAutoResolver } = await import("../../server/services/customerSupportAutoResolver");
    const secondOpinion = vi.mocked(customerSupportAutoResolver.attemptResolution);
    secondOpinion.mockClear();
    const id = await newTicket();
    const [first, second] = await startPasses(id, ["escalate", "escalate"], true);
    first.release(); await first.done;
    expect(secondOpinion).toHaveBeenCalledTimes(1);
    second.release(); await second.done;
    expect(secondOpinion).toHaveBeenCalledTimes(1);
    expect((await state(id)).ticket).toMatchObject({ status: "open", resolutionType: "escalated" });
  });

  it("writes nothing for a ticket in another organization", async () => {
    const { settleResolutionPass } = await import("../../server/services/support/ticketResolutionSettlement");
    const id = await newTicket();
    for (const outcome of [
      { kind: "answer" as const, response: FABRICATION, confidence: 95, toolsUsed: [] },
      { kind: "escalate" as const, confidence: 0 },
    ]) {
      expect(await settleResolutionPass({ ticketId: id, organizationId: otherOrgId, attemptsAtStart: 0, outcome })).toEqual({ settled: "missing" });
    }
    const after = await state(id);
    expect(after.agent).toEqual([]);
    expect(after.ticket).toMatchObject({ status: "open", resolutionType: null, aiResolutionAttempts: 0 });
  });
});
