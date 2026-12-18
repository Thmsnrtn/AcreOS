/**
 * S5 — a defect-intake card is never resolved by a machine.
 *
 * The opt-in autonomous executor may resolve routine pending cards. A
 * defect-intake card records an observed failure for the founder: it has no
 * executable recommendation, and closing it would hide the defect. So the
 * executor's pending query excludes the type, and processInboxItem hard-stops
 * it before any model call even if a stale row is handed back. The card's
 * "If you do nothing" sentence states exactly that, and nothing more.
 */
import { describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const h = vi.hoisted(() => ({ update: vi.fn(), where: vi.fn(), model: vi.fn(), triage: vi.fn() }));
vi.mock("../../server/db", () => ({ db: {
  update: h.update,
  select: () => ({ from: () => ({ where: (predicate: unknown) => { h.where(predicate); return { orderBy: () => ({ limit: async () => [{ id: 1, itemType: "defect_intake", organizationId: null, actionPayload: null }] }) }; } }) }),
} }));
vi.mock("../../server/services/aiRouter", () => ({ routeAITask: h.model, routeCriticalTask: h.model, TaskComplexity: {} }));
vi.mock("../../server/services/companyMind", () => ({ getCrossWingContext: h.triage }));
vi.mock("../../server/services/emailService", () => ({ emailService: {} }));
vi.mock("../../server/services/companyAgents", () => ({ companyAgentService: {} }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { DEFECT_INTAKE_ITEM_TYPE } from "../../shared/decisions/defectIntake";
import { doNothingContract, DEFAULT_DO_NOTHING } from "../../shared/decisions/doNothing";

describe("the autonomous executor never triages or resolves a defect-intake card", () => {
  it("filters the type out of the pending query and hard-stops a stale returned row before any evaluation", async () => {
    vi.stubEnv("AUTONOMOUS_EXECUTOR_ENABLED", "true");
    h.update.mockReturnValue({ set: () => ({ where: vi.fn() }) });
    const { runAutonomousDecisionExecutor } = await import("../../server/services/autonomousDecisionExecutor");
    const result = await runAutonomousDecisionExecutor();
    expect(result.itemsHardStopped).toBe(1);
    expect(result.itemsApproved + result.itemsRejected).toBe(0);
    expect(result.results[0].executed).toBe(false);
    expect(h.model).not.toHaveBeenCalled();
    expect(h.triage).not.toHaveBeenCalled();
    // The only update is the generic deferred re-open; no status write for the card.
    expect(h.update).toHaveBeenCalledTimes(1);
    const pendingQuery = new PgDialect().sqlToQuery(h.where.mock.calls[0][0] as SQL);
    expect(pendingQuery.sql).toContain('"item_type" <>');
    expect(pendingQuery.params).toContain(DEFECT_INTAKE_ITEM_TYPE);
    vi.unstubAllEnvs();
  });
});

describe("the card's do-nothing sentence matches that behaviour", () => {
  it("has its own sentence: nothing is fixed, it refreshes in place, the executor never resolves it", () => {
    const s = doNothingContract(DEFECT_INTAKE_ITEM_TYPE);
    expect(s).not.toBe(DEFAULT_DO_NOTHING);
    expect(s).toMatch(/nothing is fixed/i);
    expect(s).toMatch(/instead of filing another/i);
    expect(s).toMatch(/autonomous executor never resolves/i);
    // It must not borrow the executor caveat, which would be false here.
    expect(s).not.toContain("Auto-handled");
  });
});

describe("a decision default can never apply to a defect-intake card", () => {
  // S3's decision defaults (decisionDefaultApplyJob) approve pending cards of
  // a class the founder turned on, through the founder's own approve path.
  // A defect card is the founder's to read, so its class must stay
  // structurally ineligible: the founder cannot even turn a default on for
  // it, and a hand-written policy row is re-derived away on every pass.
  // Today that holds because the class has no recommended action; this pins
  // it, so adding one is the thing that fails.
  it("is structurally ineligible, and no card of the class carries a recommendation", async () => {
    const { structuralDefaultApplyVerdict, defaultApplyStateForCard } = await import("../../shared/decisions/defaultApply");
    const v = structuralDefaultApplyVerdict(DEFECT_INTAKE_ITEM_TYPE);
    expect(v.eligible).toBe(false);
    expect(v.recommendedAction).toBeNull();
    expect(v.executor).toBeNull();
    // Even a hand-enabled policy and a card whose payload names an action
    // yields no default-apply state for this class.
    const policy = { enabled: true, afterDays: 1, okWhileAway: true };
    for (const action of ["approve", "resolve", "dismiss"]) {
      expect(defaultApplyStateForCard(DEFECT_INTAKE_ITEM_TYPE, { action }, policy)).toBeNull();
    }
  });
});
