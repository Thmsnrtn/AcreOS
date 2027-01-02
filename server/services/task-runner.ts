import { storage } from "../storage";
import { workflowEngine } from "./workflow-engine";
import type { ScheduledTask, InsertScheduledTask } from "@shared/schema";
import { logger } from "../utils/logger";
import { addMonths } from "../utils/dateUtils";
import { getPaxControls, paxControlsRefusalMessage } from "./paxControls";
import type { ScheduledWorkHold } from "./orgOperating";
import { plainRefusal, toolFailure, toolRefusal } from "@shared/refusal/plainRefusal";
import { clock } from "../utils/clock";
import { computeNextPromptRun, PROMPT_DEFAULT_TIMEZONE } from "./promptSchedule";
import { PAX_LABELS, PAX_PAUSE_COPY } from "@shared/pax-glossary";
import type { PaxMessage } from "./paxMessageCount";
import { screenPaxPrompt } from "./paxPromptScreen";
import { inPaxTurnScope } from "./paxTurnContext";
import { settlePaxTurn, type PaxTurnCharge } from "./paxTurnFunding";
import {
  limitFromTurnError,
  PROMPT_PERSON_LEFT,
  promptPersonLeft,
  recordPromptAtLimit,
  recordPromptPersonLeft,
  startScheduledTurn,
  type PromptLimit,
} from "./scheduledPromptStops";
import type { AgentRole } from "../ai/executive";

const log = (msg: string, meta?: Record<string, any>) => 
  logger.info(JSON.stringify({ level: 'INFO', timestamp: clock.now().toISOString(), source: 'task-runner', message: msg, ...meta }));

const logError = (msg: string, meta?: Record<string, any>) => 
  logger.error(JSON.stringify({ level: 'ERROR', timestamp: clock.now().toISOString(), source: 'task-runner', message: msg, ...meta }));

export function parseSchedule(schedule: string): Date {
  const now = clock.now();
  
  switch (schedule.toLowerCase()) {
    case "hourly":
      return new Date(now.getTime() + 60 * 60 * 1000);
    case "daily":
      return new Date(now.getTime() + 24 * 60 * 60 * 1000);
    case "weekly":
      return new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    case "monthly":
      return addMonths(new Date(now), 1);
    default:
      return parseCronExpression(schedule, now);
  }
}

function parseCronExpression(cron: string, from: Date): Date {
  const parts = cron.trim().split(/\s+/);
  if (parts.length < 5) {
    return new Date(from.getTime() + 60 * 60 * 1000);
  }

  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts;
  const next = new Date(from);
  next.setSeconds(0, 0);

  if (minute !== "*") {
    const minVal = parseInt(minute);
    if (!isNaN(minVal)) {
      if (next.getMinutes() >= minVal) {
        next.setHours(next.getHours() + 1);
      }
      next.setMinutes(minVal);
    }
  } else {
    next.setMinutes(next.getMinutes() + 1);
  }

  if (hour !== "*") {
    const hourVal = parseInt(hour);
    if (!isNaN(hourVal)) {
      if (next.getHours() > hourVal || (next.getHours() === hourVal && next.getMinutes() > parseInt(minute || "0"))) {
        next.setDate(next.getDate() + 1);
      }
      next.setHours(hourVal);
    }
  }

  if (dayOfMonth !== "*") {
    const dayVal = parseInt(dayOfMonth);
    if (!isNaN(dayVal)) {
      while (next.getDate() !== dayVal) {
        next.setDate(next.getDate() + 1);
      }
    }
  }

  return next;
}

// ── pax_prompt support (K8-2 / FQ-3) ────────────────────────────────────────
// The prompt executor branch below is a faithful port of paxScheduler.ts's
// executeTask / processPaxScheduledTasks semantics onto the canonical store.
// PR 2 deleted the Pax runner, so this is the only copy; the summary
// wording is customer-visible, and the schedule math stays parity-pinned
// against the retired original by tests/unit/promptScheduleParity.test.ts.

/** How soon a paused prompt run is re-aimed when the pause expiry is not known. */
const PROMPT_PAUSED_RETRY_MS = 15 * 60 * 1000;

// In-flight guard per org for prompt executions — prevents concurrent
// executions (mirrors paxScheduler's runningOrgs).
const runningPromptOrgs = new Set<number>();

/**
 * Count the asks a scheduled run left in the queue. The kernel returns a
 * pending artifact (`pendingApproval: true`, `pendingActionId`) INSTEAD of
 * executing whenever a tool freezes — every send at every stance, and every
 * record write at "Ask before everything" — so the count is read off the
 * run's own tool results, never guessed. Distinct rows only: the model may
 * re-propose the same frozen action within one run.
 */
function countAsksParked(toolCalls: unknown): number {
  if (!Array.isArray(toolCalls)) return 0;
  const ids = new Set<string>();
  for (const call of toolCalls) {
    const result = (call as { result?: unknown } | null)?.result;
    if (!result || typeof result !== "object") continue;
    const data = (result as { data?: unknown }).data;
    const artifact =
      data && typeof data === "object" && (data as { pendingApproval?: unknown }).pendingApproval === true
        ? (data as { pendingActionId?: unknown })
        : (result as { pendingApproval?: unknown }).pendingApproval === true
          ? (result as { pendingActionId?: unknown })
          : null;
    if (!artifact) continue;
    ids.add(String(artifact.pendingActionId ?? ids.size));
  }
  return ids.size;
}

/** "3 things waiting for your tap" — the glossary's queue label, counted. */
function waitingLine(count: number): string {
  const queue = PAX_LABELS.queue.charAt(0).toLowerCase() + PAX_LABELS.queue.slice(1);
  return `${count} ${count === 1 ? "thing" : "things"} ${queue}`;
}

class TaskRunnerService {
  /**
   * The next-run computation for a task: prompt tasks use the ported
   * timezone/preset semantics (promptSchedule.ts); every other type keeps
   * the runner's historical parseSchedule behaviour.
   */
  private nextRunFor(task: { type: string; schedule: string; config?: ScheduledTask["config"] | null }): Date {
    if (task.type === "pax_prompt") {
      return computeNextPromptRun(task.schedule, task.config?.timezone || PROMPT_DEFAULT_TIMEZONE);
    }
    return parseSchedule(task.schedule);
  }

  async scheduleTask(task: InsertScheduledTask): Promise<ScheduledTask> {
    const nextRunAt = task.nextRunAt || this.nextRunFor(task);
    const newTask = await storage.createScheduledTask({
      ...task,
      nextRunAt,
      status: task.status || "active",
      retryCount: 0,
    });
    log(`Scheduled task created`, { taskId: newTask.id, name: newTask.name, nextRunAt });
    return newTask;
  }

  async runTask(
    taskId: number,
  ): Promise<{ success: boolean; error?: string; skippedPaused?: boolean; skippedRunning?: boolean }> {
    const task = await storage.getScheduledTask(taskId);
    if (!task) {
      return { success: false, error: "Task not found" };
    }

    if (task.status === "paused") {
      return { success: false, error: "Task is paused" };
    }

    // pax_prompt tasks run under the Pax semantics port (K8-2 / FQ-3): their
    // org-pause behaviour (re-aim + skipped_paused stamp) and failure
    // behaviour (stamp + reschedule, never retry-to-failed) deliberately
    // differ from the generic flow below — see runPromptTask.
    if (task.type === "pax_prompt") {
      return inPaxTurnScope(() => this.runPromptTask(task));
    }

    // ── Pax controls: the one reader (AUTONOMY_SPEC.md §4.4) ──────────────
    // Scheduled tasks run workflows and agent skills unattended. While the
    // org is paused the task returns here exactly like the task-level
    // "paused" status above: nothing executes, nextRunAt is NOT advanced (so
    // the task is due again next tick and runs the moment the pause lifts),
    // retryCount is untouched, and the task is never marked failed. Fails
    // CLOSED on a failed controls read. The refusal is glossary copy.
    const controls = await getPaxControls(task.organizationId);
    if (controls.paused) {
      log(`Task skipped — Pax is paused for this org`, {
        reason: "skipped_paused",
        taskId,
        name: task.name,
        organizationId: task.organizationId,
        pausedUntil: controls.pausedUntil?.toISOString() ?? null,
        checkFailed: controls.checkFailed,
      });
      return { success: false, skippedPaused: true, error: paxControlsRefusalMessage(controls) };
    }
    if (controls.accountHold) return this.heldTask(task, controls.accountHold);

    log(`Running task`, { taskId, name: task.name, type: task.type });

    try {
      await this.executeTask(task);
      
      const nextRunAt = parseSchedule(task.schedule);
      await storage.updateScheduledTask(taskId, {
        lastRunAt: clock.now(),
        nextRunAt,
        retryCount: 0,
        lastError: null,
        status: "active",
      });

      log(`Task completed successfully`, { taskId, name: task.name, nextRunAt });
      return { success: true };
    } catch (error: any) {
      const errorMessage = error.message || "Unknown error";
      const newRetryCount = task.retryCount + 1;

      logError(`Task execution failed`, { taskId, name: task.name, error: errorMessage, retryCount: newRetryCount });

      if (newRetryCount >= task.maxRetries) {
        await storage.updateScheduledTask(taskId, {
          retryCount: newRetryCount,
          lastError: errorMessage,
          status: "failed",
          lastRunAt: clock.now(),
        });
        logError(`Task marked as failed after max retries`, { taskId, maxRetries: task.maxRetries });
        return { success: false, error: `Failed after ${task.maxRetries} retries: ${errorMessage}` };
      }

      const retryDelay = task.retryDelayMinutes * 60 * 1000;
      const nextRetryAt = new Date(clock.nowMs() + retryDelay);
      
      await storage.updateScheduledTask(taskId, {
        retryCount: newRetryCount,
        lastError: errorMessage,
        nextRunAt: nextRetryAt,
        lastRunAt: clock.now(),
      });

      log(`Task scheduled for retry`, { taskId, retryCount: newRetryCount, nextRetryAt });
      return { success: false, error: errorMessage };
    }
  }

  /**
   * Execute one pax_prompt task — the Pax scheduler's semantics on the
   * canonical store (K8-2 / FQ-3, decisions recorded in the PR):
   *
   * - FD5 contract is identical to paxScheduler.executeTask: processChat is
   *   called with origin:"scheduled" and the frozen scheduledTask {id, name},
   *   so every tool call is proposed with the task's provenance and the ask
   *   card can say "from your scheduled prompt '…'".
   * - agentRole is HONOURED from the row (config.agentRole), defaulting to
   *   "executive" — Pax hard-codes "executive" and ignores its column; the
   *   kernel normalizes unknown roles to "executive", so honouring the
   *   stored value cannot widen behaviour beyond the kernel's own fallback.
   * - Org pause keeps the Pax shape (decision b): the run does not execute,
   *   nextRunAt re-aims at the pause expiry (or +15 min when the read failed
   *   closed / expiry unknown), and the skip is stamped as a
   *   scheduled_task_runs row with status "skipped_paused" (the canonical
   *   store's status carrier — the task row has no last-run-status column).
   * - Failure keeps the Pax shape (decision a): stamp the error and
   *   reschedule per the preset math. The generic retry-to-failed machinery
   *   does NOT apply to prompt tasks — a prompt that errors tonight is
   *   expected to run again at its next scheduled time.
   * - A plan limit that would refuse the same message in the chat stops the
   *   run before the model is asked (scheduledPromptStops.ts). Each run that
   *   answers counts as one of the month's Pax messages.
   * - Every executed run writes a scheduled_task_runs row (success/error)
   *   and renames its conversation "[Scheduled] <name> — <date>", exactly
   *   as the Pax runner does.
   */
  private async runPromptTask(
    task: ScheduledTask,
  ): Promise<{ success: boolean; error?: string; skippedPaused?: boolean; skippedRunning?: boolean }> {
    const org = await storage.getOrganization(task.organizationId);
    if (!org) {
      return toolFailure("The scheduled task could not run");
    }

    // ── Pax controls: the one reader (AUTONOMY_SPEC.md §4.4) ──────────────
    // Paused ⇒ the run is skipped with a recorded reason — never silently —
    // and re-aimed at the moment the pause lifts (or shortly, when the read
    // failed and we are failing closed).
    const controls = await getPaxControls(task.organizationId);
    if (controls.paused) {
      const resumeAt = controls.pausedUntil ?? new Date(clock.nowMs() + PROMPT_PAUSED_RETRY_MS);
      const summary = controls.checkFailed
        ? PAX_PAUSE_COPY.checkFailedRefusal
        : PAX_PAUSE_COPY.skippedLine({ until: controls.pausedUntil, timeZone: controls.timezone });
      log(`Prompt task skipped — Pax is paused for this org`, {
        reason: "skipped_paused",
        taskId: task.id,
        name: task.name,
        organizationId: task.organizationId,
        pausedUntil: controls.pausedUntil?.toISOString() ?? null,
        checkFailed: controls.checkFailed,
      });
      await storage.updateScheduledTask(task.id, { nextRunAt: resumeAt }, task.organizationId);
      await storage.createScheduledTaskRun({
        taskId: task.id,
        organizationId: task.organizationId,
        runAt: clock.now(),
        status: "skipped_paused",
        summary,
      }).catch(() => {});
      return { success: false, skippedPaused: true, error: paxControlsRefusalMessage(controls) };
    }
    if (controls.accountHold) return this.heldTask(task, controls.accountHold);

    if (runningPromptOrgs.has(org.id)) return this.promptStillRunning(task);
    runningPromptOrgs.add(org.id);
    const startedAt = clock.nowMs();
    // The time zone of the person who scheduled it, as saved with it. The org's
    // came first until 2026-12-31, and every org has one (it starts as New
    // York), so "every day at 8 AM" set in Los Angeles ran at 8 once and at 5
    // from the second day on.
    const effectiveTimezone = task.config?.timezone || org.timezone || PROMPT_DEFAULT_TIMEZONE;
    let counted: PaxMessage | null = null;
    let charge: PaxTurnCharge | null = null;
    /** Skipped, not failed: it keeps its schedule, and the next run is the next try. */
    const atLimit = async (limit: PromptLimit) => {
      log(`Prompt task skipped — a limit was reached`, { taskId: task.id, organizationId: org.id, reason: limit.reason });
      await storage.updateScheduledTask(task.id, { nextRunAt: computeNextPromptRun(task.schedule, effectiveTimezone) }, task.organizationId);
      await recordPromptAtLimit(task, limit);
      return { success: false, skippedPaused: true, error: limit.reason };
    };
    try {
      const prompt = task.config?.prompt;
      const userId = task.config?.userId;
      if (!prompt || !userId) {
        throw new Error("The task was saved without the prompt it should run (config.prompt / config.userId)");
      }

      if (await promptPersonLeft(org, userId)) {
        log(`Prompt task turned off — its person is no longer on the team`, { taskId: task.id, organizationId: org.id });
        await storage.updateScheduledTask(task.id, { status: "paused" }, task.organizationId);
        await recordPromptPersonLeft(task);
        return { success: false, skippedPaused: true, error: PROMPT_PERSON_LEFT };
      }

      const start = await startScheduledTurn(org);
      if (!start.ok) return start.limit ? await atLimit(start.limit) : this.promptStillRunning(task);
      counted = start.message;
      charge = start.charge;
      const screened = await screenPaxPrompt(org.id, prompt);
      if (!screened.allowed) throw new Error(screened.message);

      // Dynamically import the Pax kernel to avoid circular dependencies
      // (the same pattern executeAgentSkillTask uses for the skill registry).
      const { processChat } = await import("../ai/executive");
      const result = await processChat(prompt, org, userId, {
        agentRole: (task.config?.agentRole || "executive") as AgentRole,
        conversationId: undefined,
        origin: "scheduled",
        scheduledTask: { id: task.id, name: task.name },
      });
      if (!result.noAnswer) counted.received(result.response);
      await counted.settle("empty answer");
      if (!counted.delivered) throw new Error("Pax couldn't produce an answer this time.");
      await settlePaxTurn(charge, {
        delivered: true,
        metadata: {
          scheduledTaskId: task.id,
          provider: result.provider,
          model: result.model,
          estimatedCost: result.estimatedCost,
          promptTokens: result.promptTokens,
          completionTokens: result.completionTokens,
        },
      });
      charge = null;

      const date = clock.now().toLocaleDateString("en-US", { month: "short", day: "numeric" });
      // The run summary leads with what is now waiting on the human — a
      // count read off the kernel's own pending artifacts — then the
      // model's own words.
      const parked = countAsksParked(result.toolCalls);
      const summary = (parked > 0 ? `${waitingLine(parked)}. ` : "") + result.response.slice(0, 400);

      await storage.updateScheduledTask(task.id, {
        lastRunAt: clock.now(),
        nextRunAt: computeNextPromptRun(task.schedule, effectiveTimezone),
        retryCount: 0,
        lastError: null,
        status: "active",
      }, task.organizationId);

      // Rename the conversation to make it identifiable
      await storage.updateAiConversation(org.id, userId, result.conversationId, {
        title: `[Scheduled] ${task.name} — ${date}`,
      });

      // Log run history (insert failures swallowed, as in the Pax runner —
      // a history-write failure must not fail the run itself)
      await storage.createScheduledTaskRun({
        taskId: task.id,
        organizationId: task.organizationId,
        runAt: clock.now(),
        status: "success",
        summary,
        conversationId: result.conversationId,
        durationMs: clock.nowMs() - startedAt,
      }).catch(() => {});

      log(`Prompt task completed`, { taskId: task.id, name: task.name, conversationId: result.conversationId, parked });
      return { success: true };
    } catch (err) {
      // Nothing was delivered: give back the message and any charge for it.
      await counted?.settle("scheduled prompt failed");
      if (charge) await settlePaxTurn(charge, { delivered: false, reason: "scheduled prompt failed" });
      const limit = limitFromTurnError(err);
      if (limit) return atLimit(limit);
      const rawMessage = (err as { message?: unknown } | null)?.message;
      const message = typeof rawMessage === "string" ? rawMessage.slice(0, 200) : "Unknown error";
      logError(`Prompt task execution failed`, { taskId: task.id, name: task.name, error: message });
      await storage.updateScheduledTask(task.id, {
        lastRunAt: clock.now(),
        nextRunAt: computeNextPromptRun(task.schedule, effectiveTimezone),
        lastError: message,
        // status stays "active" and retryCount is untouched — decision (a):
        // no retry-to-failed for prompt tasks.
      }, task.organizationId);
      await storage.createScheduledTaskRun({
        taskId: task.id,
        organizationId: task.organizationId,
        runAt: clock.now(),
        status: "error",
        summary: message,
        durationMs: clock.nowMs() - startedAt,
      }).catch(() => {});
      // The raw error text stays in lastError and the run history above,
      // where it is diagnostic; the returned refusal is plain words.
      return toolFailure("The scheduled task did not finish");
    } finally {
      runningPromptOrgs.delete(org.id);
    }
  }

  /** Left due: it is tried again on a later tick. */
  private promptStillRunning(task: ScheduledTask) {
    log(`Prompt task skipped — org already has a prompt running`, { taskId: task.id, organizationId: task.organizationId });
    return {
      success: false,
      skippedRunning: true,
      error: plainRefusal({
        what: "A scheduled prompt is already running for this organization",
        why: "Only one scheduled prompt runs at a time for an organization, so this run was skipped",
        unlock: "Nothing to do — it will run again at its next scheduled time",
      }),
    };
  }

  /**
   * The account is read-only. The task is left as it is, still due and with no
   * failure counted, and it runs once when the account is back.
   */
  private heldTask(task: ScheduledTask, hold: ScheduledWorkHold) {
    log(`Task held: the account is read-only`, { taskId: task.id, organizationId: task.organizationId, reason: hold });
    return {
      ...toolRefusal({
        what: "This task is on hold",
        why: hold === "subscription_paused" ? "Your subscription is paused" : "A payment is past due",
        unlock: "It runs once your account is back",
      }),
      skippedPaused: true,
    };
  }

  private async executeTask(task: ScheduledTask): Promise<void> {
    switch (task.type) {
      case "workflow":
        await this.executeWorkflowTask(task);
        break;
      case "agent_skill":
        await this.executeAgentSkillTask(task);
        break;
      case "custom":
        await this.executeCustomTask(task);
        break;
      default:
        throw new Error(`Unknown task type: ${task.type}`);
    }
  }

  private async executeWorkflowTask(task: ScheduledTask): Promise<void> {
    const workflowId = task.config?.workflowId;
    if (!workflowId) {
      throw new Error("No workflowId specified in task config");
    }

    const workflow = await storage.getWorkflow(task.organizationId, workflowId);
    if (!workflow) {
      throw new Error(`Workflow ${workflowId} not found`);
    }

    // TODO(tsc): WORKFLOW_TRIGGER_EVENTS has no "scheduled_run" member. Since
    // executeWorkflow runs all actions regardless of `event` (it's metadata,
    // not a gate), record the real trigger in `data` and use a valid enum value.
    await workflowEngine.executeWorkflow(workflow, {
      event: "deal.updated",
      data: { trigger: "scheduled_run", scheduledTaskId: task.id, scheduledTaskName: task.name },
    });
  }

  private async executeAgentSkillTask(task: ScheduledTask): Promise<void> {
    const skillId = task.config?.skillId;
    if (!skillId) {
      throw new Error("No skillId specified in task config");
    }

    log(`Executing agent skill`, { taskId: task.id, skillId, params: task.config?.skillParams });
    
    // Dynamically import skill registry to avoid circular dependencies
    const { skillRegistry } = await import("./agent-skills");
    
    // The scheduledTasks.config schema only carries skill fields; any
    // entity-scoping context is passed through skillParams when present.
    const skillParams = task.config?.skillParams || {};
    const result = await skillRegistry.executeSkill(
      skillId,
      skillParams,
      {
        organizationId: task.organizationId,
        userId: skillParams.userId,
        relatedLeadId: skillParams.relatedLeadId,
        relatedPropertyId: skillParams.relatedPropertyId,
        relatedDealId: skillParams.relatedDealId,
      }
    );
    
    if (!result.success) {
      throw new Error(result.error || result.message || "Skill execution failed");
    }
    
    log(`Agent skill completed`, { taskId: task.id, skillId, result: result.message });
  }

  private async executeCustomTask(task: ScheduledTask): Promise<void> {
    const handler = task.config?.customHandler;
    if (!handler) {
      throw new Error("No customHandler specified in task config");
    }

    log(`Executing custom handler`, { taskId: task.id, handler, params: task.config?.customParams });
    
    // Custom handlers are pre-defined functions that can be called by name
    const customHandlers: Record<string, (params: any, context: { organizationId: number }) => Promise<void>> = {
      // Add custom handlers here as needed
      "send_digest": async (params, context) => {
        // Example: Send daily digest email
        log(`Sending digest for organization`, { organizationId: context.organizationId });
      },
      "cleanup_old_data": async (params, context) => {
        // Example: Clean up old temporary data
        log(`Cleaning up old data`, { organizationId: context.organizationId, days: params.days });
      },
      "sync_external_data": async (params, context) => {
        // Example: Sync data from external source
        log(`Syncing external data`, { organizationId: context.organizationId, source: params.source });
      },
    };
    
    const handlerFn = customHandlers[handler];
    if (!handlerFn) {
      throw new Error(`Unknown custom handler: ${handler}. Available handlers: ${Object.keys(customHandlers).join(", ")}`);
    }
    
    await handlerFn(task.config?.customParams || {}, { organizationId: task.organizationId });
    log(`Custom handler completed`, { taskId: task.id, handler });
  }

  async processScheduledTasks(): Promise<{
    processed: number;
    succeeded: number;
    failed: number;
    skippedPaused: number;
    skippedRunning: number;
  }> {
    const now = clock.now();
    const dueTasks = await storage.getDueScheduledTasks(now);

    let processed = 0;
    let succeeded = 0;
    let failed = 0;
    let skippedPaused = 0;
    let skippedRunning = 0;

    for (const task of dueTasks) {
      processed++;
      const result = await this.runTask(task.id);
      if (result.success) {
        succeeded++;
      } else if (result.skippedPaused) {
        // A pause skip is not a failure — tally it as what it is.
        skippedPaused++;
      } else if (result.skippedRunning) {
        // A prompt skipped because its org already has one running is not
        // a failure either — it stays due and runs on a later tick.
        skippedRunning++;
      } else {
        failed++;
      }
    }

    if (processed > 0) {
      log(`Processed scheduled tasks`, { processed, succeeded, failed, skippedPaused, skippedRunning });
    }

    return { processed, succeeded, failed, skippedPaused, skippedRunning };
  }

  async pauseTask(organizationId: number, taskId: number): Promise<ScheduledTask | undefined> {
    return storage.updateScheduledTask(taskId, { status: "paused" }, organizationId);
  }

  async resumeTask(organizationId: number, taskId: number): Promise<ScheduledTask | undefined> {
    const task = await storage.getScheduledTask(taskId);
    if (!task || task.organizationId !== organizationId) return undefined;

    const nextRunAt = this.nextRunFor(task);
    return storage.updateScheduledTask(taskId, { 
      status: "active",
      retryCount: 0,
      lastError: null,
      nextRunAt,
    }, organizationId);
  }
}

export const taskRunnerService = new TaskRunnerService();
