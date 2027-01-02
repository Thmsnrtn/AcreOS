// Agent-workflows data layer: agent memory (usage-tracked), agent feedback
// (+ per-task stats), workflows (CRUD + trigger lookup + toggle), workflow
// runs, and scheduled tasks (incl. the due sweep). Extracted from the
// god-class server/storage.ts in the storage refactor. Methods are merged
// into DatabaseStorage.prototype at construction time; `this` refers to the
// full DatabaseStorage instance.

import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, getTableColumns, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { omitProtectedFields } from "../utils/updatePayload";
import { db } from "../db";
import { unscopedForPlatformOps } from "../utils/orgScopedDb";
import {
  agentMemory,
  agentTasks,
  agentFeedback,
  organizations,
  workflows,
  workflowRuns,
  scheduledTasks,
  scheduledTaskRuns,
  type AgentMemory,
  type AgentFeedback,
  type Workflow,
  type WorkflowRun,
  type ScheduledTask,
  type ScheduledTaskRun,
  type InsertScheduledTaskRun,
  type InsertAgentMemory,
  type InsertAgentFeedback,
  type InsertWorkflow,
  type InsertWorkflowRun,
  type InsertScheduledTask,
  type AgentTask,
  type InsertAgentTask,
} from "@shared/schema";
import type { DatabaseStorage } from "../storage";
import { assertWritablePatch } from "../utils/patch";
import { clock } from "../utils/clock";
import { scheduledWorkMayRunFilter } from "../services/orgOperating";
import { SERVICING_WORKFLOW_EVENTS } from "@shared/workflows/servicingEvents";
import { WORKFLOW_TURNED_OFF } from "@shared/workflows/runGaps";
import { runLeaseUntil } from "../services/workflowRunLease";

/** The saved place of a run, now in the hands of a new worker. */
const underNewWorker = () => sql`${workflowRuns.resumeState} || jsonb_build_object('worker', ${randomUUID()}::text)`;

/**
 * Turning a workflow off ends the runs that are waiting, there and then: a
 * lead parked on "wait 3 days, then email" is not emailed, and turning the
 * workflow back on does not bring the run back. Same transaction as the
 * switch, so the two cannot disagree.
 */
async function endWaitingRuns(tx: Pick<typeof db, "update">, workflowId: number): Promise<void> {
  await tx.update(workflowRuns)
    .set({
      status: "stopped",
      completedAt: clock.now(),
      error: WORKFLOW_TURNED_OFF,
      resumeAt: null,
      resumeState: null,
      executionLog: sql`(
        SELECT jsonb_agg(CASE WHEN e.step->>'status' IN ('pending', 'running', 'waiting')
                              THEN e.step || '{"status":"skipped"}'::jsonb ELSE e.step END ORDER BY e.n)
        FROM jsonb_array_elements(${workflowRuns.executionLog}) WITH ORDINALITY AS e(step, n))`,
    })
    .where(and(eq(workflowRuns.workflowId, workflowId), eq(workflowRuns.status, "waiting")));
}

/**
 * The Pax scheduled-prompt shape (K8-2 / FQ-3): the retired
 * pax_scheduled_tasks row, field for field, derived from a canonical
 * scheduled_tasks row of type 'pax_prompt' plus its scheduled_task_runs.
 * Derivation rules (the Pax store's own semantics, preserved):
 *   - prompt / userId / timezone / agentRole live in the task's config;
 *     userId falls back to "unknown", timezone to the platform default,
 *     agentRole to "executive" — the same defaults the Pax row carried.
 *   - isActive is status === 'active' (the canonical 'paused' is the old
 *     is_active = false).
 *   - lastRunAt is the task row's own stamp: written on success and on
 *     error, never on a pause-skip.
 *   - lastRunStatus / lastRunSummary come from the LATEST run of any
 *     status (a pause-skip is the latest run until a real run lands).
 *   - lastRunConversationId comes from the latest SUCCESS run only.
 *   - runCount counts successful runs.
 */
export interface PaxPromptTaskView {
  id: number;
  organizationId: number;
  userId: string;
  name: string;
  prompt: string;
  schedule: string;
  timezone: string;
  agentRole: string;
  isActive: boolean;
  lastRunAt: Date | null;
  lastRunStatus: string | null;
  lastRunSummary: string | null;
  lastRunConversationId: number | null;
  nextRunAt: Date | null;
  runCount: number;
  createdAt: Date | null;
  updatedAt: Date | null;
}

/**
 * What Pax answered on a scheduled run belongs to the conversation of the
 * person who scheduled the prompt, and a Pax conversation is private
 * (aiRepo.ts). The team still sees that the prompt exists, when it runs and
 * whether it succeeded; the answer's text and the link to the conversation go
 * only to that person. A prompt whose person was never recorded ("unknown")
 * shows its answer to no one.
 */
export function promptTaskAsSeenBy(view: PaxPromptTaskView, userId: string): PaxPromptTaskView {
  return view.userId === userId ? view : { ...view, lastRunSummary: null, lastRunConversationId: null };
}

const PRIVATE_RUN_SUMMARY = "Only the person who scheduled this prompt can see Pax's answer.";

/** The same rule on a task's run history. Tasks that are not Pax prompts are unchanged. */
export function taskRunsAsSeenBy(
  task: Pick<ScheduledTask, "type" | "config">,
  runs: ScheduledTaskRun[],
  userId: string,
): ScheduledTaskRun[] {
  if (task.type !== "pax_prompt" || task.config?.userId === userId) return runs;
  // Only a successful run's summary is Pax's answer; a failed or skipped run
  // carries the system's own words about the run, which the team may read.
  return runs.map((r) => (r.status === "success" ? { ...r, summary: PRIVATE_RUN_SUMMARY, conversationId: null } : r));
}

export const agentWorkflowsRepo = {
  // Agent Tasks — extracted from the god-class 2026-09-06 alongside the
  // empty-patch guard below. They belong here rather than in storage.ts:
  // this repo already owns agent feedback, and joins agentTasks to it.
  async getAgentTask(this: DatabaseStorage, orgId: number, id: number): Promise<AgentTask | undefined> {
    const [task] = await db.select().from(agentTasks)
      .where(and(eq(agentTasks.organizationId, orgId), eq(agentTasks.id, id)));
    return task;
  },

  async updateAgentTask(
    this: DatabaseStorage,
    id: number,
    updates: Partial<InsertAgentTask>,
    organizationId?: number,
  ): Promise<AgentTask> {
    const conditions = [eq(agentTasks.id, id)];
    if (organizationId) conditions.push(eq(agentTasks.organizationId, organizationId));
    const [updated] = await db.update(agentTasks)
      .set(assertWritablePatch(updates, "agent_tasks.updateAgentTask"))
      .where(and(...conditions))
      .returning();
    return updated;
  },

  // Agent Memory
  async createAgentMemory(this: DatabaseStorage, memory: InsertAgentMemory): Promise<AgentMemory> {
    const [created] = await db.insert(agentMemory).values(memory).returning();
    return created;
  },

  async getAgentMemories(this: DatabaseStorage, orgId: number, agentType?: string, limit: number = 50): Promise<AgentMemory[]> {
    let query = db.select().from(agentMemory).where(eq(agentMemory.organizationId, orgId));
    if (agentType) {
      query = db.select().from(agentMemory).where(
        and(eq(agentMemory.organizationId, orgId), eq(agentMemory.agentType, agentType))
      );
    }
    return await query.orderBy(desc(agentMemory.usageCount)).limit(limit);
  },

  async updateAgentMemoryUsage(this: DatabaseStorage, id: number, organizationId?: number): Promise<AgentMemory> {
    const conditions = [eq(agentMemory.id, id)];
    if (organizationId) conditions.push(eq(agentMemory.organizationId, organizationId));
    const [updated] = await db.update(agentMemory)
      .set({
        usageCount: sql`${agentMemory.usageCount} + 1`,
        lastUsedAt: clock.now(),
      })
      .where(and(...conditions))
      .returning();
    return updated;
  },

  async deleteAgentMemory(this: DatabaseStorage, id: number, organizationId?: number): Promise<void> {
    const conditions = [eq(agentMemory.id, id)];
    if (organizationId) conditions.push(eq(agentMemory.organizationId, organizationId));
    await db.delete(agentMemory).where(and(...conditions));
  },

  // Agent Feedback
  async createAgentFeedback(this: DatabaseStorage, feedback: InsertAgentFeedback): Promise<AgentFeedback> {
    const [created] = await db.insert(agentFeedback).values(feedback).returning();
    return created;
  },

  async getAgentFeedbackStats(this: DatabaseStorage, orgId: number, agentType?: string): Promise<{
    totalFeedback: number;
    averageRating: number;
    helpfulCount: number;
    unhelpfulCount: number;
    byRating: { rating: number; count: number }[];
  }> {
    let feedbackQuery = db.select().from(agentFeedback)
      .innerJoin(agentTasks, eq(agentFeedback.agentTaskId, agentTasks.id))
      .where(eq(agentFeedback.organizationId, orgId));

    if (agentType) {
      feedbackQuery = db.select().from(agentFeedback)
        .innerJoin(agentTasks, eq(agentFeedback.agentTaskId, agentTasks.id))
        .where(and(
          eq(agentFeedback.organizationId, orgId),
          eq(agentTasks.agentType, agentType)
        ));
    }

    const feedbackList = await feedbackQuery;
    
    const totalFeedback = feedbackList.length;
    const avgRating = totalFeedback > 0 
      ? feedbackList.reduce((sum, f) => sum + f.agent_feedback.rating, 0) / totalFeedback 
      : 0;
    const helpfulCount = feedbackList.filter(f => f.agent_feedback.helpful).length;
    const unhelpfulCount = totalFeedback - helpfulCount;

    const ratingCounts = [1, 2, 3, 4, 5].map(rating => ({
      rating,
      count: feedbackList.filter(f => f.agent_feedback.rating === rating).length
    }));

    return {
      totalFeedback,
      averageRating: Number(avgRating.toFixed(2)),
      helpfulCount,
      unhelpfulCount,
      byRating: ratingCounts,
    };
  },

  async getAgentFeedbackByTask(this: DatabaseStorage, taskId: number): Promise<AgentFeedback | undefined> {
    const [feedback] = await db.select().from(agentFeedback).where(eq(agentFeedback.agentTaskId, taskId));
    return feedback;
  },

  // Workflows
  async getWorkflows(this: DatabaseStorage, orgId: number): Promise<Workflow[]> {
    return await db.select().from(workflows)
      .where(eq(workflows.organizationId, orgId))
      .orderBy(desc(workflows.createdAt));
  },

  async getWorkflow(this: DatabaseStorage, orgId: number, id: number): Promise<Workflow | undefined> {
    const [workflow] = await db.select().from(workflows)
      .where(and(eq(workflows.id, id), eq(workflows.organizationId, orgId)));
    return workflow;
  },

  /**
   * Workflow lookup by primary key with NO org scope. Deliberately narrow:
   * the only caller is the durable-delay resume path, which starts from a
   * workflow_runs row (that table carries no organization_id) and needs the
   * workflow's own organizationId to rebuild the execution context. Never
   * expose this to a request handler — org-scoped `getWorkflow` exists for
   * that.
   *
   * The bypass goes through `unscopedForPlatformOps` rather than raw `db` so
   * it is logged with its reason and shows up in the single greppable audit
   * surface for tenancy bypasses (and so the org-scoped-fetch lint can see it
   * is deliberate rather than an oversight).
   */
  async getWorkflowById(this: DatabaseStorage, id: number): Promise<Workflow | undefined> {
    const platformDb = unscopedForPlatformOps(
      "workflow durable-delay resume: workflow_runs carries no organization_id, " +
        "so the parked run's workflow must be read by primary key to recover its org",
    );
    const [workflow] = await platformDb.select().from(workflows).where(eq(workflows.id, id));
    return workflow;
  },

  async getActiveWorkflowsByTrigger(this: DatabaseStorage, orgId: number, event: string): Promise<Workflow[]> {
    const allWorkflows = await db.select().from(workflows)
      .where(and(
        eq(workflows.organizationId, orgId),
        eq(workflows.isActive, true)
      ));
    return allWorkflows.filter(w => w.trigger?.event === event);
  },

  async createWorkflow(this: DatabaseStorage, workflow: InsertWorkflow): Promise<Workflow> {
    const [created] = await db.insert(workflows).values(workflow).returning();
    return created;
  },

  async updateWorkflow(this: DatabaseStorage, id: number, updates: Partial<InsertWorkflow>, organizationId?: number): Promise<Workflow> {
    const conditions = [eq(workflows.id, id)];
    if (organizationId) conditions.push(eq(workflows.organizationId, organizationId));
    return db.transaction(async (tx) => {
      const [updated] = await tx.update(workflows)
        .set({ ...omitProtectedFields(updates), updatedAt: clock.now() })
        .where(and(...conditions))
        .returning();
      if (updates.isActive !== undefined && updated && !updated.isActive) await endWaitingRuns(tx, updated.id);
      return updated;
    });
  },

  async deleteWorkflow(this: DatabaseStorage, id: number, organizationId?: number): Promise<void> {
    const conditions = [eq(workflows.id, id)];
    if (organizationId) conditions.push(eq(workflows.organizationId, organizationId));
    await db.delete(workflows).where(and(...conditions));
  },

  async toggleWorkflow(this: DatabaseStorage, orgId: number, id: number, isActive: boolean): Promise<Workflow> {
    return db.transaction(async (tx) => {
      const [updated] = await tx.update(workflows)
        .set({ isActive, updatedAt: clock.now() })
        .where(and(eq(workflows.id, id), eq(workflows.organizationId, orgId)))
        .returning();
      if (updated && !updated.isActive) await endWaitingRuns(tx, updated.id);
      return updated;
    });
  },

  // Workflow Runs
  // workflow_runs carries no organization column; the read is constrained to
  // a workflow of this organization in the same statement.
  async getWorkflowRuns(this: DatabaseStorage, organizationId: number, workflowId: number, limit: number = 50): Promise<WorkflowRun[]> {
    const orgWorkflow = db.select({ id: workflows.id })
      .from(workflows)
      .where(and(eq(workflows.id, workflowId), eq(workflows.organizationId, organizationId)));
    return await db.select().from(workflowRuns)
      .where(and(
        eq(workflowRuns.workflowId, workflowId),
        inArray(workflowRuns.workflowId, orgWorkflow),
      ))
      .orderBy(desc(workflowRuns.startedAt))
      .limit(limit);
  },

  async getWorkflowRun(this: DatabaseStorage, id: number): Promise<WorkflowRun | undefined> {
    const [run] = await db.select().from(workflowRuns).where(eq(workflowRuns.id, id));
    return run;
  },

  async createWorkflowRun(this: DatabaseStorage, run: InsertWorkflowRun): Promise<WorkflowRun> {
    const [created] = await db.insert(workflowRuns).values(run as any).returning();
    return created;
  },

  /** With `worker`: only while that worker still has the run. Undefined when it does not. */
  async updateWorkflowRun(this: DatabaseStorage, id: number, updates: Partial<InsertWorkflowRun>, worker?: string): Promise<WorkflowRun | undefined> {
    const [updated] = await db.update(workflowRuns)
      .set(assertWritablePatch(updates, "workflow_runs.updateWorkflowRun") as any)
      .where(worker === undefined
        ? eq(workflowRuns.id, id)
        : and(
            eq(workflowRuns.id, id),
            sql`${workflowRuns.resumeState}->>'worker' = ${worker}`,
          ))
      .returning();
    return updated;
  },

  // ── Durable `delay` support (Wave B "Wire the engine", 2026-07-29) ────────
  // A run that hits a long `delay` parks with status "waiting" + resume_at.
  // The workflow_delay_resume job sweeps for due parked runs and continues
  // them. See server/services/workflow-engine.ts (executeDelay / resumeRun).

  /**
   * Parked runs whose wake time has passed, oldest wake first. A read-only
   * account's runs stay parked and out of this list until it may act again, so
   * they neither run nor take up the batch. Runs a loan or rent payment started
   * are servicing and go on.
   */
  async getDueWaitingWorkflowRuns(this: DatabaseStorage, now: Date, limit: number = 25): Promise<WorkflowRun[]> {
    return await db.select(getTableColumns(workflowRuns)).from(workflowRuns)
      .innerJoin(workflows, eq(workflowRuns.workflowId, workflows.id))
      .innerJoin(organizations, eq(workflows.organizationId, organizations.id))
      .where(and(
        eq(workflowRuns.status, "waiting"),
        lte(workflowRuns.resumeAt, now),
        or(
          scheduledWorkMayRunFilter(),
          inArray(sql`${workflowRuns.triggerData}->>'event'`, [...SERVICING_WORKFLOW_EVENTS]),
        ),
      ))
      .orderBy(workflowRuns.resumeAt)
      .limit(limit);
  },

  /**
   * Atomically take ownership of a parked run: "waiting" → "running" under a
   * new worker, but ONLY if the row is still parked. Returns undefined when
   * another process got there first, so a double-sweep can never execute the
   * same remaining steps twice.
   */
  async claimWaitingWorkflowRun(this: DatabaseStorage, id: number): Promise<WorkflowRun | undefined> {
    const [claimed] = await db.update(workflowRuns)
      .set({ status: "running", resumeAt: runLeaseUntil(), resumeState: underNewWorker() })
      .where(and(eq(workflowRuns.id, id), eq(workflowRuns.status, "waiting")))
      .returning();
    return claimed;
  },

  /**
   * Take over one run whose worker has shown no sign of life since its lease
   * ran out, oldest first. Undefined when there is none, or when another
   * process took that one at the same moment. A run no worker ever
   * put its name on comes back with no saved place: how far it got is unknown.
   */
  async claimLapsedWorkflowRun(this: DatabaseStorage, now: Date): Promise<WorkflowRun | undefined> {
    const lapsed = and(eq(workflowRuns.status, "running"), lte(workflowRuns.resumeAt, now));
    const [claimed] = await db.update(workflowRuns)
      .set({
        resumeAt: runLeaseUntil(),
        resumeState: sql`CASE WHEN ${workflowRuns.resumeState}->>'worker' IS NOT NULL THEN ${underNewWorker()} END`,
      })
      .where(and(
        lapsed,
        eq(workflowRuns.id, db.select({ id: workflowRuns.id }).from(workflowRuns)
          .where(lapsed).orderBy(workflowRuns.resumeAt).limit(1)),
      ))
      .returning();
    return claimed;
  },

  /**
   * Runs started before 2027-01-01 carry no lease. Each gets one, long enough
   * for a process that may still be working on it to finish; after that it has
   * lapsed like any other.
   */
  async leaseUnleasedWorkflowRuns(this: DatabaseStorage, until: Date): Promise<void> {
    await db.update(workflowRuns)
      .set({ resumeAt: until })
      .where(and(eq(workflowRuns.status, "running"), isNull(workflowRuns.resumeAt)));
  },

  // Scheduled Tasks CRUD
  async getScheduledTasks(this: DatabaseStorage, orgId: number): Promise<ScheduledTask[]> {
    return await db.select().from(scheduledTasks)
      .where(eq(scheduledTasks.organizationId, orgId))
      .orderBy(desc(scheduledTasks.createdAt));
  },

  async getScheduledTask(this: DatabaseStorage, id: number): Promise<ScheduledTask | undefined> {
    const [task] = await db.select().from(scheduledTasks)
      .where(eq(scheduledTasks.id, id));
    return task;
  },

  async getScheduledTaskByOrg(this: DatabaseStorage, orgId: number, id: number): Promise<ScheduledTask | undefined> {
    const [task] = await db.select().from(scheduledTasks)
      .where(and(eq(scheduledTasks.id, id), eq(scheduledTasks.organizationId, orgId)));
    return task;
  },

  /** Tasks due now. A read-only account's tasks stay due, untouched, until it may act again. */
  async getDueScheduledTasks(this: DatabaseStorage, now: Date): Promise<ScheduledTask[]> {
    return await db.select(getTableColumns(scheduledTasks)).from(scheduledTasks)
      .innerJoin(organizations, eq(scheduledTasks.organizationId, organizations.id))
      .where(and(
        scheduledWorkMayRunFilter(),
        eq(scheduledTasks.status, "active"),
        lte(scheduledTasks.nextRunAt, now)
      ))
      .orderBy(scheduledTasks.nextRunAt);
  },

  async createScheduledTask(this: DatabaseStorage, task: InsertScheduledTask): Promise<ScheduledTask> {
    const [created] = await db.insert(scheduledTasks).values(task as any).returning();
    return created;
  },

  async updateScheduledTask(this: DatabaseStorage, id: number, updates: Partial<InsertScheduledTask>, organizationId?: number): Promise<ScheduledTask | undefined> {
    const conditions = [eq(scheduledTasks.id, id)];
    if (organizationId) conditions.push(eq(scheduledTasks.organizationId, organizationId));
    const [updated] = await db.update(scheduledTasks)
      .set({ ...omitProtectedFields(updates), updatedAt: clock.now() } as any)
      .where(and(...conditions))
      .returning();
    return updated;
  },

  async deleteScheduledTask(
    this: DatabaseStorage,
    id: number,
    organizationId?: number,
    opts: { byUserId?: string | null } = {},
  ): Promise<void> {
    const conditions = [eq(scheduledTasks.id, id)];
    if (organizationId) conditions.push(eq(scheduledTasks.organizationId, organizationId));
    const deleted = await db
      .delete(scheduledTasks)
      .where(and(...conditions))
      .returning({ id: scheduledTasks.id, organizationId: scheduledTasks.organizationId });
    // Revocation kills queued work (RW-P3 slice 1): a deleted standing
    // assignment's still-pending asks are withdrawn here, at the one delete
    // every route goes through, so no caller can delete an assignment and
    // leave its asks approvable. The approval kernel also refuses an ask whose
    // assignment no longer exists, which covers a withdrawal that fails here.
    for (const row of deleted) {
      if (typeof row.organizationId !== "number") continue;
      const { withdrawAsksForDeletedAssignment } = await import("../services/approvalKernel");
      await withdrawAsksForDeletedAssignment({
        organizationId: row.organizationId,
        scheduledTaskId: row.id,
        withdrawnByUserId: opts.byUserId ?? null,
      });
    }
  },

  // Scheduled Task Runs (K8-2 / FQ-3: canonical run history — the successor
  // to pax_scheduled_task_runs, same columns and meaning)
  async createScheduledTaskRun(this: DatabaseStorage, run: InsertScheduledTaskRun): Promise<ScheduledTaskRun> {
    const [created] = await db.insert(scheduledTaskRuns).values(run as typeof scheduledTaskRuns.$inferInsert).returning();
    return created;
  },

  async getScheduledTaskRuns(this: DatabaseStorage, taskId: number, organizationId: number, limit = 20): Promise<ScheduledTaskRun[]> {
    return await db.select().from(scheduledTaskRuns)
      .where(and(
        eq(scheduledTaskRuns.taskId, taskId),
        eq(scheduledTaskRuns.organizationId, organizationId)
      ))
      .orderBy(desc(scheduledTaskRuns.runAt), desc(scheduledTaskRuns.id))
      .limit(limit);
  },

  // Pax scheduled prompts (K8-2 / FQ-3 PR 2: the Pax API reads canonical
  // scheduled_tasks rows of type 'pax_prompt' through this view — the
  // successor to paxRepo.getPaxScheduledTasks). Order is a caller choice
  // because the retired store's two readers disagreed: the task list API
  // read createdAt ASC, the controls page read it DESC.
  async getPaxPromptTaskViews(this: DatabaseStorage, orgId: number, order: "asc" | "desc" = "desc"): Promise<PaxPromptTaskView[]> {
    const tasks = await db.select().from(scheduledTasks)
      .where(and(
        eq(scheduledTasks.organizationId, orgId),
        eq(scheduledTasks.type, "pax_prompt"),
      ))
      .orderBy(order === "asc" ? asc(scheduledTasks.createdAt) : desc(scheduledTasks.createdAt));
    if (tasks.length === 0) return [];
    const runs = await db.select().from(scheduledTaskRuns)
      .where(and(
        eq(scheduledTaskRuns.organizationId, orgId),
        inArray(scheduledTaskRuns.taskId, tasks.map((t) => t.id)),
      ))
      .orderBy(desc(scheduledTaskRuns.runAt), desc(scheduledTaskRuns.id));
    const runsByTask = new Map<number, ScheduledTaskRun[]>();
    for (const run of runs) {
      const list = runsByTask.get(run.taskId);
      if (list) list.push(run);
      else runsByTask.set(run.taskId, [run]);
    }
    return tasks.map((task) => {
      const taskRuns = runsByTask.get(task.id) ?? [];
      const latest = taskRuns[0];
      const latestSuccess = taskRuns.find((r) => r.status === "success");
      const config = task.config ?? {};
      return {
        id: task.id,
        organizationId: task.organizationId,
        userId: config.userId ?? "unknown",
        name: task.name,
        prompt: config.prompt ?? "",
        schedule: task.schedule,
        timezone: config.timezone ?? "America/New_York",
        agentRole: config.agentRole ?? "executive",
        isActive: task.status === "active",
        lastRunAt: task.lastRunAt ?? null,
        lastRunStatus: latest?.status ?? null,
        lastRunSummary: latest?.summary ?? null,
        lastRunConversationId: latestSuccess?.conversationId ?? null,
        nextRunAt: task.nextRunAt ?? null,
        runCount: taskRuns.filter((r) => r.status === "success").length,
        createdAt: task.createdAt,
        updatedAt: task.updatedAt,
      };
    });
  },

  // The successor to paxRepo.getPaxPendingTaskResults: prompts whose last
  // run at/after `since` SUCCEEDED, newest first (the rail's "your
  // scheduled prompt finished" surface).
  async getPaxPendingPromptResults(this: DatabaseStorage, orgId: number, since: Date): Promise<PaxPromptTaskView[]> {
    const views = await this.getPaxPromptTaskViews(orgId);
    return views
      .filter((v) => v.lastRunAt !== null && v.lastRunAt >= since && v.lastRunStatus === "success")
      .sort((a, b) => (b.lastRunAt as Date).getTime() - (a.lastRunAt as Date).getTime());
  },

};

export type AgentWorkflowsRepo = typeof agentWorkflowsRepo;
