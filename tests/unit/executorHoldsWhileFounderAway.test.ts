/**
 * Safe when away — the autonomous decision executor HOLDS every card while the
 * founder is away (server/services/founderAway.ts): no triage, no model, no
 * execution; the card stays pending and is stamped as held so the Letter can
 * list it. When the founder is present the executor proceeds as before.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  update: vi.fn(),
  model: vi.fn(),
  triage: vi.fn(),
  held: vi.fn(),
  away: { away: true, summary: "You've been away 6 days" },
}));

vi.mock("../../server/db", () => ({
  db: {
    update: h.update,
    select: () => ({
      from: () => ({
        where: () => ({
          orderBy: () => ({
            limit: async () => [{ id: 11, itemType: "support_escalation", organizationId: null, urgencyScore: 50 }],
          }),
        }),
      }),
    }),
  },
}));
vi.mock("../../server/services/aiRouter", () => ({ routeAITask: h.model, routeCriticalTask: h.model, TaskComplexity: {} }));
vi.mock("../../server/services/companyMind", () => ({ getCrossWingContext: vi.fn() }));
vi.mock("../../server/services/emailService", () => ({ emailService: {} }));
vi.mock("../../server/services/companyAgents", () => ({
  companyAgentService: { getOwnerForDecisionType: () => null, recordActivity: vi.fn() },
}));
vi.mock("../../server/services/intelligence/triage", () => ({ triageWithLog: h.triage }));
vi.mock("../../server/services/founderAway", () => ({
  awayStatus: async () => h.away,
  markHeldForFounder: h.held,
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

beforeEach(() => {
  h.update.mockReset();
  h.update.mockReturnValue({ set: () => ({ where: async () => undefined }) });
  h.model.mockReset();
  h.triage.mockReset();
  h.triage.mockReturnValue({ kind: "auto-defer", deferMinutes: 60, reason: "test" });
  h.held.mockReset();
  h.held.mockResolvedValue(undefined);
});

describe("the executor while the founder is away", () => {
  it("holds the card: no triage, no model, stamped as held, left pending", async () => {
    vi.stubEnv("AUTONOMOUS_EXECUTOR_ENABLED", "true");
    vi.resetModules();
    h.away = { away: true, summary: "You've been away 6 days" };
    const { runAutonomousDecisionExecutor } = await import("../../server/services/autonomousDecisionExecutor");
    const result = await runAutonomousDecisionExecutor();
    expect(result.results).toHaveLength(1);
    expect(result.results[0].executedAction).toBe("held_founder_away");
    expect(result.results[0].executed).toBe(false);
    expect(h.triage).not.toHaveBeenCalled();
    expect(h.model).not.toHaveBeenCalled();
    expect(h.held).toHaveBeenCalledWith(expect.objectContaining({ id: 11 }), "autonomous_executor", "You've been away 6 days");
    // Only the executor's own deferred re-open ran — the held card was not written to.
    expect(h.update).toHaveBeenCalledTimes(1);
    vi.unstubAllEnvs();
  });

  it("proceeds normally when the founder is present", async () => {
    vi.stubEnv("AUTONOMOUS_EXECUTOR_ENABLED", "true");
    vi.resetModules();
    h.away = { away: false, summary: "present" };
    const { runAutonomousDecisionExecutor } = await import("../../server/services/autonomousDecisionExecutor");
    const result = await runAutonomousDecisionExecutor();
    expect(result.results[0].executedAction).not.toBe("held_founder_away");
    expect(h.triage).toHaveBeenCalledTimes(1);
    expect(h.held).not.toHaveBeenCalled();
    vi.unstubAllEnvs();
  });
});
