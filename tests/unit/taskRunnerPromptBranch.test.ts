/**
 * K8-2 / FQ-3 — the task-runner's pax_prompt branch keeps Pax semantics.
 *
 * The canonical runner executes scheduled Pax prompts after FQ-3. The
 * behaviours under test are the ones Step-0 §2.5/§6(c) named as the sharp
 * edges of the port — each maps to a decision recorded in the PR:
 *
 *   FD5 contract   → processChat is called with origin:"scheduled" and the
 *                    frozen scheduledTask {id, name}, the prompt, the owning
 *                    userId, and the row's agentRole (default "executive").
 *   decision (a)   → a failed run stamps the error and RESCHEDULES by the
 *                    preset math; the task is never marked "failed" and its
 *                    retryCount is never touched (no retry-to-failed).
 *   decision (b)   → an org pause does not execute: nextRunAt re-aims at the
 *                    pause expiry (or +15 min on a failed-closed read) and
 *                    the skip is stamped as a scheduled_task_runs row with
 *                    status "skipped_paused".
 *   run history    → executed runs write scheduled_task_runs rows
 *                    (success/error) and rename the conversation
 *                    "[Scheduled] <name> — <date>", as the Pax runner does.
 *   summary        → parked asks are counted off the run's own tool results
 *                    and lead the summary ("N things waiting for your tap").
 *
 * The REAL task-runner runs throughout, with storage / the Pax kernel /
 * the controls reader stood up as doubles in the house idiom (see
 * paxPauseUnattendedJobs.test.ts).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const H = vi.hoisted(() => ({
  processChat: vi.fn(),
  getPaxControls: vi.fn(),
  storage: {
    getScheduledTask: vi.fn(),
    updateScheduledTask: vi.fn(async (_id: number, _u: unknown) => undefined),
    getOrganization: vi.fn(),
    updateAiConversation: vi.fn(async (_orgId: number, _userId: string, _id: number, _u: unknown) => undefined),
    createScheduledTaskRun: vi.fn(async (_run: unknown) => ({})),
    getDueScheduledTasks: vi.fn(async () => [] as unknown[]),
  },
}));

vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/storage", () => ({ storage: H.storage, db: {} }));
vi.mock("../../server/ai/executive", () => ({ processChat: H.processChat }));
vi.mock("../../server/services/paxControls", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/services/paxControls")>();
  return { ...actual, getPaxControls: H.getPaxControls };
});
vi.mock("../../server/services/workflow-engine", () => ({
  workflowEngine: { executeWorkflow: vi.fn(async () => ({})) },
}));
// What a run counts, costs and is refused for is proved on a real database in
// scheduledPromptsMeetTheLimits.realdb.test.ts. Here every run may start.
vi.mock("../../server/services/scheduledPromptStops", () => ({
  startScheduledTurn: vi.fn(async () => {
    const message = { delivered: false, received: () => (message.delivered = true), settle: vi.fn(async () => undefined) };
    return { ok: true, message, charge: {} };
  }),
  promptPersonLeft: vi.fn(async () => false),
  limitFromTurnError: vi.fn(() => null),
}));
vi.mock("../../server/services/paxPromptScreen", () => ({ screenPaxPrompt: vi.fn(async () => ({ allowed: true })) }));
vi.mock("../../server/services/paxTurnFunding", () => ({ settlePaxTurn: vi.fn(async () => undefined) }));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { taskRunnerService } from "../../server/services/task-runner";
import { computeNextPromptRun } from "../../server/services/promptSchedule";
import { setSimulatedClockOffset } from "../../server/utils/clock";
import type { PaxControlsState } from "../../server/services/paxControls";

const ORG = { id: 7, timezone: "America/Chicago" };

function controls(over: Partial<PaxControlsState> = {}): PaxControlsState {
  return {
    paused: false,
    pausedUntil: null as Date | null,
    pausedBy: null as { userId: string; name: string } | null,
    checkFailed: false,
    stance: "ask_before_sending",
    leadScoring: true,
    borrowerReminders: true,
    inboxDrafts: true,
    rails: { records: { leads: "act_and_report", properties: "act_and_report", deals: "act_and_report", tasks: "act_and_report", follow_ups: "act_and_report", account: "act_and_report" }, sends: "ask" },
    limits: { asksPerDay: null, creditSpendPerDay: null, browseCallsPerDay: null, batchRowsPerDay: null },
    members: {},
    mySites: [],
    timezone: "America/Chicago",
    ...over,
  } as PaxControlsState;
}

function promptTask(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 42,
    organizationId: 7,
    name: "Morning briefing",
    type: "pax_prompt",
    config: {
      prompt: "Summarize overnight lead activity",
      userId: "user-1",
      timezone: "America/New_York",
      agentRole: "analyst",
    },
    schedule: "daily_8am",
    nextRunAt: new Date(),
    lastRunAt: null,
    status: "active",
    retryCount: 0,
    maxRetries: 3,
    retryDelayMinutes: 5,
    lastError: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...over,
  };
}

function lastUpdate(): Record<string, unknown> {
  const calls = H.storage.updateScheduledTask.mock.calls;
  return calls[calls.length - 1][1] as Record<string, unknown>;
}

function runRows(): Record<string, unknown>[] {
  return H.storage.createScheduledTaskRun.mock.calls.map((c) => c[0] as Record<string, unknown>);
}

beforeEach(() => {
  vi.clearAllMocks();
  H.storage.createScheduledTaskRun.mockResolvedValue({});
  H.getPaxControls.mockResolvedValue(controls());
  H.storage.getOrganization.mockResolvedValue(ORG);
  H.processChat.mockResolvedValue({ response: "All quiet overnight.", toolCalls: [], conversationId: 555 });
});

afterEach(() => {
  setSimulatedClockOffset(0);
});

describe("task-runner pax_prompt branch", () => {
  it("executes through processChat with the FD5 contract and the row's agentRole", async () => {
    H.storage.getScheduledTask.mockResolvedValue(promptTask());

    const result = await taskRunnerService.runTask(42);

    expect(result.success).toBe(true);
    expect(H.processChat).toHaveBeenCalledTimes(1);
    const [prompt, org, userId, options] = H.processChat.mock.calls[0];
    expect(prompt).toBe("Summarize overnight lead activity");
    expect(org).toBe(ORG);
    expect(userId).toBe("user-1");
    expect(options).toMatchObject({
      agentRole: "analyst",
      origin: "scheduled",
      scheduledTask: { id: 42, name: "Morning briefing" },
    });
  });

  it("defaults agentRole to executive when the row carries none", async () => {
    H.storage.getScheduledTask.mockResolvedValue(
      promptTask({ config: { prompt: "p", userId: "u", timezone: "America/New_York" } }),
    );

    await taskRunnerService.runTask(42);

    expect(H.processChat.mock.calls[0][3]).toMatchObject({ agentRole: "executive" });
  });

  it("on success: reschedules by the preset math in the PROMPT's timezone, writes a success run row, renames the conversation", async () => {
    setSimulatedClockOffset(new Date("2026-01-05T13:30:00.000Z").getTime() - Date.now());
    H.storage.getScheduledTask.mockResolvedValue(promptTask());

    const result = await taskRunnerService.runTask(42);

    expect(result.success).toBe(true);
    const updates = lastUpdate();
    // 2026-12-31: the zone saved with the prompt wins. The org's won before,
    // and every org has one (it starts as New York), so a prompt set for 8 AM
    // in Los Angeles ran at 5 from its second day.
    expect((updates.nextRunAt as Date).getTime()).toBe(
      computeNextPromptRun("daily_8am", "America/New_York").getTime(),
    );
    expect(computeNextPromptRun("daily_8am", "America/New_York").getTime()).not.toBe(
      computeNextPromptRun("daily_8am", "America/Chicago").getTime(),
    );
    expect(updates.lastError).toBeNull();
    expect(updates.status).toBe("active");
    expect(updates.retryCount).toBe(0);

    const rows = runRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ taskId: 42, organizationId: 7, status: "success", conversationId: 555, summary: "All quiet overnight." });

    // 2026-12-21: the rename names the person the prompt runs as, not only the organization.
    expect(H.storage.updateAiConversation).toHaveBeenCalledWith(
      7,
      "user-1",
      555,
      { title: expect.stringMatching(/^\[Scheduled\] Morning briefing — /) },
    );
  });

  it("a prompt saved without a timezone falls back to the org's", async () => {
    setSimulatedClockOffset(new Date("2026-01-05T13:30:00.000Z").getTime() - Date.now());
    H.storage.getScheduledTask.mockResolvedValue(promptTask({ config: { prompt: "p", userId: "user-1" } }));
    await taskRunnerService.runTask(42);
    expect((lastUpdate().nextRunAt as Date).getTime()).toBe(computeNextPromptRun("daily_8am", "America/Chicago").getTime());
  });

  it("leads the summary with the parked-ask count, distinct actions only", async () => {
    H.storage.getScheduledTask.mockResolvedValue(promptTask());
    H.processChat.mockResolvedValue({
      response: "Drafted two emails.",
      conversationId: 556,
      toolCalls: [
        { result: { data: { pendingApproval: true, pendingActionId: "a1" } } },
        { result: { data: { pendingApproval: true, pendingActionId: "a1" } } }, // same action re-proposed
        { result: { pendingApproval: true, pendingActionId: "a2" } },
        { result: { data: { ok: true } } },
      ],
    });

    await taskRunnerService.runTask(42);

    expect(runRows()[0].summary).toBe("2 things waiting for your tap. Drafted two emails.");
  });

  it("decision (a): a failed run stamps the error and reschedules — never failed, never retried", async () => {
    setSimulatedClockOffset(new Date("2026-01-05T13:30:00.000Z").getTime() - Date.now());
    H.storage.getScheduledTask.mockResolvedValue(promptTask());
    H.processChat.mockRejectedValue(new Error("kernel exploded"));

    const result = await taskRunnerService.runTask(42);

    expect(result.success).toBe(false);
    // The returned refusal is plain words (the refusals register pins
    // task-runner.ts's raw count); the raw error text is kept in the
    // diagnostic stamps — lastError and the run-history row.
    expect(result.error).toContain("The scheduled task did not finish");
    expect(result.error).not.toContain("kernel exploded");
    const updates = lastUpdate();
    expect(updates.lastError).toBe("kernel exploded");
    expect(updates.status).toBeUndefined(); // NOT marked failed
    expect(updates.retryCount).toBeUndefined(); // retry machinery untouched
    expect((updates.nextRunAt as Date).getTime()).toBe(
      computeNextPromptRun("daily_8am", "America/New_York").getTime(),
    );
    const rows = runRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "error", summary: "kernel exploded" });
  });

  it("decision (b): an org pause does not execute — re-aims at the pause expiry and stamps skipped_paused", async () => {
    const pausedUntil = new Date(Date.now() + 24 * 60 * 60 * 1000);
    H.getPaxControls.mockResolvedValue(controls({ paused: true, pausedUntil, pausedBy: { userId: "u-2", name: "Maria Lopez" } }));
    H.storage.getScheduledTask.mockResolvedValue(promptTask());

    const result = await taskRunnerService.runTask(42);

    expect(result.skippedPaused).toBe(true);
    expect(H.processChat).not.toHaveBeenCalled();
    expect(lastUpdate().nextRunAt).toBe(pausedUntil);
    const rows = runRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("skipped_paused");
    expect(typeof rows[0].summary).toBe("string");
  });

  it("decision (b): a failed-closed controls read re-aims +15 minutes and stamps the could-not-verify copy", async () => {
    H.getPaxControls.mockResolvedValue(controls({ paused: true, pausedUntil: null, checkFailed: true }));
    H.storage.getScheduledTask.mockResolvedValue(promptTask());

    const before = Date.now();
    const result = await taskRunnerService.runTask(42);
    const after = Date.now();

    expect(result.skippedPaused).toBe(true);
    expect(H.processChat).not.toHaveBeenCalled();
    const nextRunAt = (lastUpdate().nextRunAt as Date).getTime();
    expect(nextRunAt).toBeGreaterThanOrEqual(before + 15 * 60 * 1000 - 1000);
    expect(nextRunAt).toBeLessThanOrEqual(after + 15 * 60 * 1000 + 1000);
    expect(runRows()[0].status).toBe("skipped_paused");
  });

  it("a missing payload fails as an error run, without calling the kernel", async () => {
    H.storage.getScheduledTask.mockResolvedValue(promptTask({ config: { timezone: "America/New_York" } }));

    const result = await taskRunnerService.runTask(42);

    expect(result.success).toBe(false);
    expect(H.processChat).not.toHaveBeenCalled();
    expect(runRows()[0]).toMatchObject({ status: "error" });
    expect(lastUpdate().lastError).toContain("saved without the prompt it should run");
  });

  it("a missing organization fails cleanly, without calling the kernel", async () => {
    H.storage.getOrganization.mockResolvedValue(undefined);
    H.storage.getScheduledTask.mockResolvedValue(promptTask());

    const result = await taskRunnerService.runTask(42);

    expect(result.success).toBe(false);
    expect(H.processChat).not.toHaveBeenCalled();
  });

  it("processScheduledTasks tallies a paused prompt as skippedPaused, not failed", async () => {
    const pausedUntil = new Date(Date.now() + 60 * 60 * 1000);
    H.getPaxControls.mockResolvedValue(controls({ paused: true, pausedUntil }));
    H.storage.getScheduledTask.mockResolvedValue(promptTask());
    H.storage.getDueScheduledTasks.mockResolvedValue([promptTask()]);

    const summary = await taskRunnerService.processScheduledTasks();

    expect(summary.processed).toBe(1);
    expect(summary.skippedPaused).toBe(1);
    expect(summary.failed).toBe(0);
    expect(summary.skippedRunning).toBe(0);
  });
});
