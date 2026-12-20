/**
 * A company-agent or support-brain remedy reports only the effect it had
 * (2026-12-19 — the agent half of tests/unit/supportRemedyHonesty.test.ts).
 *
 * ── THE DEFECTS ─────────────────────────────────────────────────────────────
 *   sentinel_devops:restart_failed_job
 *     Flipped every "failed" job_health_logs row for the job to "retrying" and
 *     said "Next run will pick it up." Nothing re-runs a supervised job on
 *     demand, and the flip HID the failures: defect intake
 *     (server/jobs/defectIntakeJob.ts) reads status failed|timeout, as does
 *     the proactive engine's own failure trigger.
 *   sophie_csm:unlock_feature_temporarily
 *     Wrote `featureOverrides` through `as any` — a column that does not exist
 *     and that nothing reads — and reported "Feature unlocked for N days".
 *   supportBrain playbook actions
 *     `check_recent_issues` returned the constant `hasRecentIssues: true`;
 *     `identify_feature` / `generate_explanation` returned success and did
 *     nothing, so a playbook recorded their success messages as actions taken.
 *
 * Driven through the real dispatchers (`executeAction`, the brain's
 * `executeAction`), with only I/O stubbed. Each `it` below was red on the
 * pre-fix code (the fix stashed); see the next-moves entry for the record.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => {
  const updates: Array<{ table: unknown; set: Record<string, unknown> }> = [];
  const db: any = {
    query: { organizations: { findFirst: vi.fn(async () => ({ id: 7, name: "Test Org", ownerId: "u1", settings: {} })) } },
    update: (table: unknown) => ({
      set: (set: Record<string, unknown>) => {
        updates.push({ table, set });
        return { where: async () => undefined };
      },
    }),
    insert: () => ({ values: () => { const p: any = Promise.resolve(undefined); p.returning = async () => [{ id: 1 }]; return p; } }),
    select: () => {
      const chain: any = {
        from: () => chain, where: () => chain, orderBy: () => chain, limit: async () => [],
        then: (r: (v: unknown[]) => unknown) => Promise.resolve([]).then(r),
      };
      return chain;
    },
  };
  return { db, updates, getAll: vi.fn(() => [{ name: "lead_score_decay" }]) };
});

vi.mock("../../server/db", () => ({ db: H.db }));
vi.mock("../../server/services/confidenceCascadeV14", () => ({
  confidenceCascadeService: { resolve: vi.fn(async () => ({ status: "resolved", finalConfidence: 90 })) },
}));
vi.mock("../../server/utils/logger", () => ({
  logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/services/jobSupervisor", () => ({ jobSupervisor: { getAll: H.getAll } }));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/services/credits", () => ({ creditService: { getBalance: vi.fn(), addCredits: vi.fn() } }));
vi.mock("openai", () => ({ default: class {} }));

const { executeAction } = (await import("../../server/services/agentActionExecutors")) as unknown as {
  executeAction: (ctx: Record<string, unknown>) => Promise<{ success: boolean; detail?: string; metrics?: Record<string, unknown>; verifyAfterMs?: number }>;
};
const { supportBrainService } = await import("../../server/services/supportBrain");

type BrainResult = { success: boolean; message: string; data?: Record<string, unknown> };
const brainAction = (actionType: string) =>
  (supportBrainService as unknown as {
    executeAction: (t: string, p: Record<string, unknown>, org: number, caseId: number) => Promise<BrainResult>;
  }).executeAction(actionType, {}, 7, 1);

beforeEach(() => {
  H.updates.length = 0;
  vi.clearAllMocks();
});

describe("restart_failed_job restarts nothing, so it says so and hides nothing", () => {
  const run = () =>
    executeAction({ agentCodename: "sentinel_devops", actionName: "restart_failed_job", input: { jobName: "lead_score_decay" } });

  it("vacuity: the job is one the supervisor knows, so the executor body runs", async () => {
    const r = await run();
    expect(H.getAll).toHaveBeenCalled();
    expect(r.detail).not.toMatch(/not found in supervisor registry|No executor/i);
  });

  it("does not rewrite failed health rows — defect intake must still see them", async () => {
    await run();
    const flipped = H.updates.filter((u) => u.set?.status !== undefined);
    expect(flipped, "a job_health_logs status was rewritten").toEqual([]);
  });

  it("reports no restart, and schedules no verification of one", async () => {
    const r = await run();
    expect(r.success).toBe(false);
    expect(r.detail).not.toMatch(/marked .* for retry|next run will pick it up/i);
    expect(r.detail).toMatch(/nothing was restarted/i);
    expect(r.metrics?.restarted).toBe(false);
    expect(r.verifyAfterMs).toBeUndefined();
  });
});

describe("unlock_feature_temporarily unlocks nothing, so it refuses", () => {
  const run = (input: Record<string, unknown>) =>
    executeAction({ agentCodename: "sophie_csm", actionName: "unlock_feature_temporarily", input });

  it("writes no ghost column and reports no unlock", async () => {
    const r = await run({ orgId: 7, feature: "campaigns", durationDays: 3 });
    expect(H.updates, "an organizations update was attempted").toEqual([]);
    expect(r.success).toBe(false);
    expect(r.detail).not.toMatch(/unlocked for \d+ days/i);
    expect(r.detail).toMatch(/refus/i);
    expect(r.metrics?.applied).toBe(false);
    expect(r.verifyAfterMs).toBeUndefined();
  });

  it("keeps its governance cap", async () => {
    const r = await run({ orgId: 7, feature: "campaigns", durationDays: 30 });
    expect(r.detail).toMatch(/max temporary unlock is 7 days/);
  });
});

describe("support-brain playbook steps with nothing behind them do not pass", () => {
  it("check_recent_issues no longer reports a constant finding", async () => {
    const r = await brainAction("check_recent_issues");
    expect(r.success).toBe(false);
    expect(r.data?.hasRecentIssues).toBeUndefined();
    expect(r.message).toMatch(/not checked/i);
  });

  it("identify_feature and generate_explanation report that nothing was done", async () => {
    for (const step of ["identify_feature", "generate_explanation"]) {
      const r = await brainAction(step);
      expect(r.success, `${step} reported success`).toBe(false);
      expect(r.message, step).not.toMatch(/feature identified/i);
    }
  });

  it("a step with a real read still succeeds (the other direction)", async () => {
    const { storage } = await import("../../server/storage");
    (storage as unknown as Record<string, unknown>).getOrganization = vi.fn(async () => ({ subscriptionTier: "pro", subscriptionStatus: "active", creditBalance: 5 }));
    const r = await brainAction("run_diagnostics");
    expect(r.success).toBe(true);
    expect(r.data?.subscriptionTier).toBe("pro");
  });
});
