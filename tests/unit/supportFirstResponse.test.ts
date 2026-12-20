/**
 * Support-ticket AI first-response (Rafe).
 *
 * `createSupportTicket` previously inserted the ticket + notified the founder
 * but generated NO reply — the AI only ran when the customer sent a follow-up
 * message. This locks in the wiring that, on ticket CREATION, fires a single
 * bounded resolution pass through the existing Pax resolution agent
 * (resolveTicketWithPax) as a fire-and-forget first response.
 *
 * Asserts:
 *   1. The created ticket is returned and createSupportTicket resolves WITHOUT
 *      waiting on the AI pass (fire-and-forget — never blocks creation).
 *   2. resolveTicketWithPax is invoked with the NEW ticket id + the org.
 *   3. A failure inside the AI pass never rejects createSupportTicket.
 *
 * The DB is a thin recorder; every heavy supportAgent dependency is stubbed at
 * module load so importing the agent doesn't pull the whole server.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const inserted: Array<{ table: string; values: any }> = [];
const updated: Array<{ table: string; set: any; where: boolean }> = [];
let nextTicketId = 100;

// ── db mock: insert(...).values(...).returning() yields a ticket row ──────────
vi.mock("../../server/db", () => {
  const insert = (table: any) => {
    const tag = table?.__tag ?? "unknown";
    const chain: any = {
      values(v: any) {
        chain._values = v;
        // Record on values() so inserts WITHOUT a .returning() call (the user
        // message insert) are captured when awaited.
        inserted.push({ table: tag, values: v });
        return chain;
      },
      returning() {
        if (tag === "support_tickets") {
          return Promise.resolve([{ id: nextTicketId++, ...chain._values }]);
        }
        return Promise.resolve([{ id: 1, ...chain._values }]);
      },
      // Make the chain awaitable for inserts that don't call .returning().
      then(resolve: (v: any) => void) {
        resolve(undefined);
      },
    };
    return chain;
  };
  const select = () => {
    const chain: any = {
      from: () => chain,
      where: () => chain,
      limit: () => Promise.resolve([{ count: 0 }]),
      then: (r: (v: any) => void) => r([{ count: 0 }]),
    };
    return chain;
  };
  const update = (table: any) => {
    const rec = { table: table?.__tag ?? "unknown", set: undefined as any, where: false };
    const chain: any = {
      set(v: any) { rec.set = v; return chain; },
      where() { rec.where = true; updated.push(rec); return Promise.resolve(undefined); },
    };
    return chain;
  };
  return { db: { insert, select, update } };
});

// ── schema stub: tag the tables createSupportTicket touches ───────────────────
vi.mock("@shared/schema", () => {
  const tag = (name: string) => ({ __tag: name });
  return {
    supportTickets: tag("support_tickets"),
    supportTicketMessages: tag("support_ticket_messages"),
    knowledgeBaseArticles: tag("knowledge_base_articles"),
    supportResolutionHistory: tag("support_resolution_history"),
    organizations: tag("organizations"),
    leads: tag("leads"),
    properties: tag("properties"),
    deals: tag("deals"),
    notes: tag("notes"),
    tasks: tag("tasks"),
    campaigns: tag("campaigns"),
    payments: tag("payments"),
    teamMembers: tag("team_members"),
    activityLog: tag("activity_log"),
    auditLog: tag("audit_log"),
    apiUsageLogs: tag("api_usage_logs"),
    paxMemory: tag("pax_memory"),
    systemAlerts: tag("system_alerts"),
  };
});

// drizzle-orm operators → no-ops (no predicate evaluation under test).
vi.mock("drizzle-orm", () => {
  const op = (..._a: any[]) => ({});
  return {
    eq: op, and: op, desc: op, ilike: op, sql: Object.assign(op, {}),
    or: op, count: op, inArray: op, gte: op, lte: op, isNull: op,
  };
});

// Heavy/irrelevant deps stubbed so the import is light.
vi.mock("openai", () => ({ default: class {} }));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/services/decisionsInbox", () => ({ decisionsInboxService: {} }));
vi.mock("../../server/services/data-source-broker.js", () => ({ dataSourceBroker: {} }));
vi.mock("../../server/services/propertyEnrichment.js", () => ({ propertyEnrichmentService: {} }));
vi.mock("../../server/services/complianceValidator", () => ({ validateCompliance: vi.fn() }));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// The first-response engine — the thing we assert gets fired.
const resolveTicketWithPax = vi.fn(async () => ({
  autoResolved: true,
  escalated: false,
  confidence: 88,
  response: "Pax answer",
  resolutionType: "answer_question",
  toolsUsed: [],
}));
vi.mock("../../server/ai/paxSupportResolver", () => ({ resolveTicketWithPax }));

// Legal intake: the REAL classifier (the hold follows it), the founder ask
// stubbed — its result is controllable so a failed ask can be simulated.
// By default the ask is written exactly when the real classifier matches, as
// in production; a test overrides one call to simulate a failed ask.
const escalateLegalIntake = vi.fn(async (_input: { subject: string; description?: string | null }) => ({ escalated: false }));
vi.mock("../../server/services/supportLegalIntake", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/services/supportLegalIntake")>();
  escalateLegalIntake.mockImplementation(async (input) => ({
    escalated: real.classifyLegalIntake(`${input.subject}\n${input.description ?? ""}`) !== null,
  }));
  return { ...real, escalateLegalIntake };
});

const org: any = { id: 7, name: "Acme Land Co", subscriptionTier: "starter" };

beforeEach(() => {
  inserted.length = 0;
  updated.length = 0;
  nextTicketId = 100;
  resolveTicketWithPax.mockClear();
  escalateLegalIntake.mockClear();
});

describe("createSupportTicket — AI first-response on creation", () => {
  it("returns the created ticket without awaiting the AI pass", async () => {
    const { createSupportTicket } = await import("../../server/ai/supportAgent");
    const ticket = await createSupportTicket(
      org,
      "user-1",
      "Map won't load",
      "The map tab is blank on mobile.",
      { autoAttachContext: false },
    );
    expect(ticket.id).toBe(100);
    // The ticket + the initial user message were inserted.
    expect(inserted.some((i) => i.table === "support_tickets")).toBe(true);
    expect(inserted.some((i) => i.table === "support_ticket_messages")).toBe(true);
  });

  it("fires resolveTicketWithPax with the new ticket id and the org", async () => {
    const { createSupportTicket } = await import("../../server/ai/supportAgent");
    await createSupportTicket(org, "user-1", "Sync issue", "Deals not syncing.", {
      autoAttachContext: false,
    });
    // Let the fire-and-forget microtask settle.
    await new Promise((r) => setTimeout(r, 0));
    expect(resolveTicketWithPax).toHaveBeenCalledTimes(1);
    const [ticketId, passedOrg] = resolveTicketWithPax.mock.calls[0] as any[];
    expect(ticketId).toBe(100);
    expect(passedOrg).toBe(org);
  });

  it("never rejects creation when the AI pass throws (best-effort)", async () => {
    resolveTicketWithPax.mockRejectedValueOnce(new Error("model down"));
    const { createSupportTicket } = await import("../../server/ai/supportAgent");
    const ticket = await createSupportTicket(
      org,
      "user-1",
      "Billing",
      "Charge looks wrong.",
      { autoAttachContext: false },
    );
    expect(ticket.id).toBe(100);
    await new Promise((r) => setTimeout(r, 0));
    expect(resolveTicketWithPax).toHaveBeenCalledTimes(1);
  });

  // Measured by the simulation platform's year (2026-10-08): a ticket filed
  // while the model provider was down kept assigned_agent 'pax' with no
  // resolution for the rest of the year. Nothing retried the pass, and the
  // support backlog (resolution_type 'escalated') never counted it, so no
  // worker and no founder ever saw the customer. A first response that fails
  // must hand the ticket to the human queue instead.
  it("a first response that fails hands the ticket to the human queue", async () => {
    resolveTicketWithPax.mockRejectedValueOnce(new Error("model down"));
    const { createSupportTicket } = await import("../../server/ai/supportAgent");
    await createSupportTicket(org, "user-1", "Billing", "Charge looks wrong.", { autoAttachContext: false });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    const handOff = updated.find((u) => u.table === "support_tickets");
    expect(handOff?.set).toMatchObject({ resolutionType: "escalated", assignedAgent: null, status: "open" });
    // Conditional: only a ticket the failed pass still holds is handed over.
    expect(handOff?.where).toBe(true);
  });

  it("a first response that succeeds hands nothing over", async () => {
    const { createSupportTicket } = await import("../../server/ai/supportAgent");
    await createSupportTicket(org, "user-1", "Map", "Blank map.", { autoAttachContext: false });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
    expect(updated.filter((u) => u.table === "support_tickets")).toEqual([]);
  });
});

// Stage 2 (2026-10-07): Pax's `escalate_to_support` files through THIS path
// with `escalateToHuman`. The customer asked for a person, so the row is born
// escalated (the shape the founder's support sense counts:
// resolution_type 'escalated', not resolved/closed) and the AI first-response
// pass — which can auto-answer and RESOLVE the ticket — must not run.
// Mutation recorded: dropping the `if (!options.escalateToHuman)` guard turns
// "does not auto-answer" red; dropping the resolutionType write turns
// "is born escalated" red.
describe("createSupportTicket — escalateToHuman (Pax hand-off)", () => {
  it("is born escalated, with no agent assigned", async () => {
    const { createSupportTicket } = await import("../../server/ai/supportAgent");
    await createSupportTicket(org, "user-1", "Export everything", "Customer wants a full export.", {
      autoAttachContext: false,
      escalateToHuman: true,
    });
    const row = inserted.find((i) => i.table === "support_tickets")!.values;
    expect(row.resolutionType).toBe("escalated");
    expect(row.assignedAgent).toBeNull();
    expect(row.status).toBe("open");
  });

  it("does not auto-answer a request for a person", async () => {
    const { createSupportTicket } = await import("../../server/ai/supportAgent");
    await createSupportTicket(org, "user-1", "Talk to someone", "Please have a person call me.", {
      autoAttachContext: false,
      escalateToHuman: true,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(resolveTicketWithPax).not.toHaveBeenCalled();
  });

  it("an ordinary ticket is unchanged: not escalated, Pax first", async () => {
    const { createSupportTicket } = await import("../../server/ai/supportAgent");
    await createSupportTicket(org, "user-1", "Map", "Blank map.", { autoAttachContext: false });
    const row = inserted.find((i) => i.table === "support_tickets")!.values;
    expect(row.resolutionType).toBeNull();
    expect(row.assignedAgent).toBe("pax");
  });
});

// 2026-12-19: a ticket that opens a legal founder ask is the founder's. The
// ask tells him "nothing has been answered, deleted or promised on your
// behalf" — and Pax's first-response pass then ran anyway and could answer and
// RESOLVE the ticket seconds later. The pass is skipped and the ticket handed
// to the human queue, on the classification, even when the ask itself failed.
// Mutation recorded: dropping `&& !legalHold` from the pass guard turns
// "does not auto-answer" red; dropping the hand-off write turns "is handed to
// the human queue" red; holding on the ask's result instead of the classifier
// turns "even when the founder ask could not be written" red.
describe("createSupportTicket — legal intake holds the ticket for the founder", () => {
  const LEGAL = ["Cease and desist", "Stop texting my phone. This is a cease and desist."] as const;

  it("does not auto-answer a legal ticket", async () => {
    const { createSupportTicket } = await import("../../server/ai/supportAgent");
    await createSupportTicket(org, "user-1", LEGAL[0], LEGAL[1], { autoAttachContext: false });
    await new Promise((r) => setTimeout(r, 0));
    expect(escalateLegalIntake).toHaveBeenCalledTimes(1);
    expect(resolveTicketWithPax).not.toHaveBeenCalled();
  });

  it("is handed to the human queue in the escalated shape", async () => {
    const { createSupportTicket } = await import("../../server/ai/supportAgent");
    await createSupportTicket(org, "user-1", LEGAL[0], LEGAL[1], { autoAttachContext: false });
    const handOff = updated.find((u) => u.table === "support_tickets");
    expect(handOff?.set).toMatchObject({ resolutionType: "escalated", assignedAgent: null });
    expect(handOff?.where).toBe(true);
  });

  it("holds even when the founder ask could not be written", async () => {
    escalateLegalIntake.mockResolvedValueOnce({ escalated: false });
    const { createSupportTicket } = await import("../../server/ai/supportAgent");
    await createSupportTicket(org, "user-1", "Data request", "Please delete all my data under GDPR.", {
      autoAttachContext: false,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(resolveTicketWithPax).not.toHaveBeenCalled();
  });

  it("an ordinary ticket still gets the first-response pass", async () => {
    const { createSupportTicket } = await import("../../server/ai/supportAgent");
    await createSupportTicket(org, "user-1", "Map", "Blank map.", { autoAttachContext: false });
    await new Promise((r) => setTimeout(r, 0));
    expect(resolveTicketWithPax).toHaveBeenCalledTimes(1);
  });
});
