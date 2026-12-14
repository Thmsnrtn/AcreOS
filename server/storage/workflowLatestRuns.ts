/**
 * The latest run of each of an org's workflows (DEFECT-0258 (2), founder
 * ruling (b)): the Workflows screen shows it on every card, so a run that
 * ended with gaps reads "Ran with gaps" instead of nothing at all.
 *
 * `workflow_runs` carries no organization column; it is scoped through its
 * workflow, exactly as the analytics route scopes it. "Latest" is the run
 * created last (highest id): `started_at` is nullable, and a pending run with
 * no start time is still the newest thing that happened to the workflow.
 */
import { desc, eq } from "drizzle-orm";
import { db } from "../db";
import { workflows, workflowRuns } from "@shared/schema";
import { countRunGaps, type LatestWorkflowRun } from "@shared/workflows/runGaps";

export async function latestRunsByWorkflow(orgId: number): Promise<Map<number, LatestWorkflowRun>> {
  const rows = await db
    .selectDistinctOn([workflowRuns.workflowId], {
      workflowId: workflowRuns.workflowId,
      id: workflowRuns.id,
      status: workflowRuns.status,
      error: workflowRuns.error,
      startedAt: workflowRuns.startedAt,
      completedAt: workflowRuns.completedAt,
      executionLog: workflowRuns.executionLog,
    })
    .from(workflowRuns)
    .innerJoin(workflows, eq(workflowRuns.workflowId, workflows.id))
    .where(eq(workflows.organizationId, orgId))
    .orderBy(workflowRuns.workflowId, desc(workflowRuns.id));

  const out = new Map<number, LatestWorkflowRun>();
  for (const r of rows) {
    out.set(r.workflowId, {
      id: r.id,
      status: r.status,
      error: r.error ?? null,
      startedAt: r.startedAt ? r.startedAt.toISOString() : null,
      completedAt: r.completedAt ? r.completedAt.toISOString() : null,
      gapCount: countRunGaps(r.executionLog),
    });
  }
  return out;
}
