/**
 * The 30-minute autonomous executor sends support replies too, so it keeps
 * the same founder ruling default-apply keeps (2026-12-19, recorded with the
 * auto-send confirmation): a billing, legal or account-standing support
 * ticket is never answered by a machine.
 *
 * - A card `createFromEscalation` marked (`contextBundle.defaultApplyExcluded`)
 *   is filtered out of the executor's pending query, and hard-stopped before
 *   any model call if a stale row is handed back anyway.
 * - A card created before the mark existed is classified from its own ticket
 *   by the same rule (`supportAutoSendExclusion`).
 * - A ticket that cannot be read keeps the card for the founder (fail closed).
 * - An ordinary ticket is not held: the executor goes on to evaluate it.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  update: vi.fn(),
  pendingWhere: vi.fn(),
  ticketWhere: vi.fn(),
  model: vi.fn(),
  triage: vi.fn(),
  card: {} as Record<string, unknown>,
  ticket: null as Record<string, unknown> | null,
  ticketThrows: false,
}));

vi.mock("../../server/db", () => ({
  db: {
    update: h.update,
    select: (fields?: unknown) => ({
      from: () => ({
        where: (predicate: unknown) => {
          if (fields === undefined) {
            h.pendingWhere(predicate);
            return { orderBy: () => ({ limit: async () => [h.card] }) };
          }
          h.ticketWhere(predicate);
          return {
            limit: async () => {
              if (h.ticketThrows) throw new Error("connection reset");
              return h.ticket ? [h.ticket] : [];
            },
          };
        },
      }),
    }),
  },
}));
vi.mock("../../server/services/aiRouter", () => ({ routeAITask: h.model, routeCriticalTask: h.model, TaskComplexity: {} }));
vi.mock("../../server/services/companyMind", () => ({ getCrossWingContext: h.triage }));
vi.mock("../../server/services/emailService", () => ({ emailService: {} }));
vi.mock("../../server/services/companyAgents", () => ({ companyAgentService: {} }));
vi.mock("../../server/services/paxPause", () => ({ getPaxPauseState: async () => ({ paused: false }) }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { DEFAULT_APPLY_EXCLUDED_KEY } from "../../shared/decisions/defaultApply";

function supportCard(extra: Row = {}): Row {
  return {
    id: 41,
    itemType: "support_escalation",
    organizationId: 7,
    sourceTicketId: 900,
    actionPayload: null,
    contextBundle: {},
    urgencyScore: 50,
    ...extra,
  };
}

async function runOnce() {
  vi.stubEnv("AUTONOMOUS_EXECUTOR_ENABLED", "true");
  h.update.mockReturnValue({ set: () => ({ where: vi.fn() }) });
  const { runAutonomousDecisionExecutor } = await import("../../server/services/autonomousDecisionExecutor");
  return runAutonomousDecisionExecutor();
}

function expectKeptForFounder(result: Awaited<ReturnType<typeof runOnce>>, reason: RegExp) {
  expect(result.itemsHardStopped).toBe(1);
  expect(result.itemsApproved + result.itemsRejected).toBe(0);
  const r = result.results[0];
  expect(r.executed).toBe(false);
  expect(r.executedAction).toBe("kept_for_founder");
  expect(r.decision.reasoning).toMatch(/^Kept for the founder: /);
  expect(r.decision.reasoning).toMatch(reason);
  // No model call, no triage, and no status write for the card: the only
  // update is the generic re-open of expired deferrals.
  expect(h.model).not.toHaveBeenCalled();
  expect(h.triage).not.toHaveBeenCalled();
  expect(h.update).toHaveBeenCalledTimes(1);
}

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  h.ticket = null;
  h.ticketThrows = false;
});

describe("the executor keeps billing, legal and account-standing support cards for the founder", () => {
  it("filters marked support cards out of its pending query", async () => {
    h.card = supportCard({ contextBundle: { [DEFAULT_APPLY_EXCLUDED_KEY]: "a billing ticket" } });
    await runOnce();
    const q = new PgDialect().sqlToQuery(h.pendingWhere.mock.calls[0][0] as SQL);
    expect(q.sql).toContain('"context_bundle" ->>');
    expect(q.sql).toMatch(/NOT \(/);
    expect(q.params).toContain(DEFAULT_APPLY_EXCLUDED_KEY);
    expect(q.params).toContain("support_escalation");
  });

  it("hard-stops a marked card handed back anyway, before reading its ticket or calling a model", async () => {
    h.card = supportCard({ contextBundle: { [DEFAULT_APPLY_EXCLUDED_KEY]: "a billing ticket" } });
    const result = await runOnce();
    expectKeptForFounder(result, /a billing ticket/);
    expect(h.ticketWhere).not.toHaveBeenCalled();
  });

  it("classifies an unmarked (older) card from its ticket: billing", async () => {
    h.card = supportCard();
    h.ticket = { subject: "Charged twice", description: "I see two charges this month.", category: "billing" };
    expectKeptForFounder(await runOnce(), /a billing ticket/);
    // The ticket read is scoped to the card's own org.
    const q = new PgDialect().sqlToQuery(h.ticketWhere.mock.calls[0][0] as SQL);
    expect(q.sql).toContain('"organization_id" =');
    expect(q.params).toEqual(expect.arrayContaining([900, 7]));
  });

  it("classifies an unmarked card from its ticket: legal", async () => {
    h.card = supportCard();
    h.ticket = { subject: "Letter", description: "This is a cease and desist regarding your texts.", category: "general" };
    expectKeptForFounder(await runOnce(), /legal or compliance/);
  });

  it("classifies an unmarked card from its ticket: account standing", async () => {
    h.card = supportCard();
    h.ticket = { subject: "Leaving", description: "Please cancel my subscription.", category: "general" };
    expectKeptForFounder(await runOnce(), /standing/);
  });

  it("keeps the card when its ticket cannot be read (fails closed)", async () => {
    h.card = supportCard();
    h.ticketThrows = true;
    expectKeptForFounder(await runOnce(), /could not be read/);
  });

  it("does not hold an ordinary ticket: the executor goes on to evaluate it", async () => {
    h.card = supportCard();
    h.ticket = { subject: "Map won't load", description: "The parcel map is blank on my laptop.", category: "technical" };
    const result = await runOnce();
    expect(h.ticketWhere).toHaveBeenCalled(); // classified first, then read again to build the evaluation context
    expect(result.results[0].executedAction).not.toBe("kept_for_founder");
    expect(result.results[0].decision.reasoning ?? "").not.toMatch(/Kept for the founder/);
  });

  it("does not hold a blank mark", async () => {
    h.card = supportCard({ contextBundle: { [DEFAULT_APPLY_EXCLUDED_KEY]: "   " } });
    h.ticket = { subject: "Map won't load", description: "The parcel map is blank.", category: "technical" };
    const result = await runOnce();
    expect(result.results[0].executedAction).not.toBe("kept_for_founder");
  });
});
