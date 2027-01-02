/**
 * Why a scheduled Pax prompt does not run, and what happens then: the run is
 * written down as skipped with a plain reason, the team is told once, and the
 * prompt keeps its own schedule, so the next time it comes round is the next
 * time it is tried. A new month, a plan or added credits start it again with
 * nobody doing anything.
 */
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { scheduledTaskRuns, teamMembers, type Organization, type ScheduledTask } from "@shared/schema";
import { planLimitDetails, planLimitMessage } from "@shared/billing/plan-limit-copy";
import { db } from "../db";
import { dailyAiBudgetSpent } from "../middleware/expensiveEndpointGuard";
import { clock } from "../utils/clock";
import { logger } from "../utils/logger";
import { allowanceExhaustedMessage } from "./aiAllowance";
import type { PaxMessage } from "./paxMessageCount";
import type { PaxTurnCharge } from "./paxTurnFunding";
import { startPaxTurn } from "./paxTurnStart";
import { tellTeamPromptStopped } from "./teamNotices";
import { checkAiTurnGate } from "./usageLimits";

/** scheduled_task_runs.status for a run a plan limit stopped, and for one whose person has left the team. */
const SKIPPED_LIMIT = "skipped_limit";
const SKIPPED_PERSON_LEFT = "skipped_member_removed";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface PromptLimit {
  /** What the customer reads. The same words for the same limit, so a repeat is known as one. */
  reason: string;
  /** It clears by itself within days (a daily or 30-day budget), so it may come and go. */
  passing: boolean;
  /** Ours, not the account's: written down, but nobody is sent a notice about it. */
  ours?: boolean;
}

/** A limit in the words the chat uses for it, and what happens to the prompt. */
const stoppedBy = (why: string, passing: boolean): PromptLimit => ({
  reason: `${why} Scheduled prompts start again by themselves once the limit allows.`,
  passing,
});

type ScheduledTurn =
  | { ok: true; message: PaxMessage; charge: PaxTurnCharge }
  | { ok: false; limit: PromptLimit }
  /** Another message of this account is still running on the last of its trial. */
  | { ok: false; limit: null };

/** The limits /api/ai/chat puts on a message, for a prompt that runs on its own. */
export async function startScheduledTurn(org: Organization): Promise<ScheduledTurn> {
  const budget = await dailyAiBudgetSpent(org.id, org, { isFounder: org.isFounder === true, label: "scheduled-prompt" });
  if (budget) return { ok: false, limit: stoppedBy(budget.message, true) };

  const start = await startPaxTurn(org.id);
  if (start.ok) return start;
  if (start.usage) return { ok: false, limit: stoppedBy(planLimitMessage(planLimitDetails(start.usage)), false) };
  if (start.refusal.lane === "trial_busy") return { ok: false, limit: null };
  // Nothing pays for it. The words say whether an included amount ran out.
  const gate = await checkAiTurnGate(org.id).catch((err: unknown) => {
    logger.warn("[scheduled-prompt] the AI allowance could not be read", err instanceof Error ? err : undefined);
    return undefined;
  });
  const why =
    gate && !gate.allowed
      ? allowanceExhaustedMessage(gate.byokAvailable, true, gate.onTrial === true)
      : `A Pax message on this account costs $${(start.refusal.requiredCents / 100).toFixed(2)} of prepaid credit, and there isn't enough. Add credits to keep going.`;
  return { ok: false, limit: stoppedBy(why, false) };
}

/** The limit an error from the turn itself stands for (ai/executive.ts, aiAllowance.ts), if it is one. */
export function limitFromTurnError(err: unknown): PromptLimit | null {
  if (!(err instanceof Error)) return null;
  const { code, scope } = err as { code?: unknown; scope?: unknown };
  if (code === "PAX_AI_PAUSED" && scope === "platform") {
    return { reason: "Pax was paused for everyone today. Nothing is wrong on your account, and this prompt will run again at its usual time.", passing: true, ours: true };
  }
  if (code === "PAX_AI_PAUSED") return stoppedBy(err.message, true);
  if (code === "AI_ALLOWANCE_BYOK_REQUIRED") return stoppedBy(err.message, false);
  return null;
}

/**
 * Write the skipped run down, and tell the team unless they already know.
 * They know when the account's prompts were last stopped for this same reason
 * and none has finished since; for a budget that comes and goes, when they
 * were stopped for it in the last 30 days. Never throws.
 */
export async function recordPromptAtLimit(task: ScheduledTask, limit: PromptLimit): Promise<void> {
  try {
    const told = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`scheduled_prompt_stop:${task.organizationId}`}))`);
      const [last] = await tx
        .select({ id: scheduledTaskRuns.id, runAt: scheduledTaskRuns.runAt })
        .from(scheduledTaskRuns)
        .where(
          and(
            eq(scheduledTaskRuns.organizationId, task.organizationId),
            eq(scheduledTaskRuns.status, SKIPPED_LIMIT),
            eq(scheduledTaskRuns.summary, limit.reason),
          ),
        )
        .orderBy(desc(scheduledTaskRuns.id))
        .limit(1);
      let known = false;
      if (last && limit.passing) known = last.runAt.getTime() > clock.nowMs() - 30 * DAY_MS;
      else if (last) {
        const [finished] = await tx
          .select({ id: scheduledTaskRuns.id })
          .from(scheduledTaskRuns)
          .where(
            and(
              eq(scheduledTaskRuns.organizationId, task.organizationId),
              eq(scheduledTaskRuns.status, "success"),
              gt(scheduledTaskRuns.id, last.id),
            ),
          )
          .limit(1);
        known = !finished;
      }
      const [run] = await tx
        .insert(scheduledTaskRuns)
        .values({
          taskId: task.id,
          organizationId: task.organizationId,
          runAt: clock.now(),
          status: SKIPPED_LIMIT,
          summary: limit.reason,
        })
        .returning({ id: scheduledTaskRuns.id });
      return { known, runId: run.id };
    });
    if (told.known || limit.ours) return;
    await tellTeamPromptStopped({
      orgId: task.organizationId,
      taskId: task.id,
      runId: told.runId,
      madeBy: task.config?.userId ?? null,
      title: "Your scheduled prompts are not running",
      message: `"${task.name}" did not run. ${limit.reason}`,
    });
  } catch (err) {
    logger.error("[scheduled-prompt] a skipped run was not recorded", err instanceof Error ? err : undefined, {
      metadata: { organizationId: task.organizationId, taskId: task.id },
    });
  }
}

/**
 * Whether the person a prompt runs as was taken off the team: they had a place
 * on it and every one is off. Someone with no place on file is not "removed".
 */
export async function promptPersonLeft(org: Pick<Organization, "id" | "ownerId">, userId: string): Promise<boolean> {
  if (org.ownerId === userId) return false;
  const places = await db
    .select({ isActive: teamMembers.isActive })
    .from(teamMembers)
    .where(and(eq(teamMembers.organizationId, org.id), eq(teamMembers.userId, userId)));
  return places.length > 0 && places.every((p) => p.isActive === false);
}

/** The words for a prompt turned off because its person left. The caller turns it off. */
export const PROMPT_PERSON_LEFT =
  "The person who set up this prompt is no longer on your team, so it was turned off. Set it up again yourself to keep it going.";

/** Write down that it was turned off, and tell the team. Never throws. */
export async function recordPromptPersonLeft(task: ScheduledTask): Promise<void> {
  try {
    const [run] = await db
      .insert(scheduledTaskRuns)
      .values({
        taskId: task.id,
        organizationId: task.organizationId,
        runAt: clock.now(),
        status: SKIPPED_PERSON_LEFT,
        summary: PROMPT_PERSON_LEFT,
      })
      .returning({ id: scheduledTaskRuns.id });
    await tellTeamPromptStopped({
      orgId: task.organizationId,
      taskId: task.id,
      runId: run.id,
      madeBy: task.config?.userId ?? null,
      title: "A scheduled prompt was turned off",
      message: `"${task.name}": ${PROMPT_PERSON_LEFT}`,
    });
  } catch (err) {
    logger.error("[scheduled-prompt] a turned-off prompt was not recorded", err instanceof Error ? err : undefined, {
      metadata: { organizationId: task.organizationId, taskId: task.id },
    });
  }
}
