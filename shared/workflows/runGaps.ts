/**
 * What a workflow run did, read the same way by the engine that writes it,
 * the server that tallies it and the Workflows screen that shows it
 * (DEFECT-0258 (2), founder ruling (b)).
 *
 * A run whose steps all executed is `completed`. A run that reached its end
 * with at least one step that did not execute — the step's capability was
 * unavailable, or a gate blocked it — is `completed_with_gaps`, and its stored
 * error names the steps. Before this, the engine wrote the gapped status but
 * nothing read it: analytics counted such a run in the total and in neither
 * bucket, and the card showed no run at all, so an automation that silently
 * skipped half its work looked exactly like one that did it.
 */

/** The stored reason on a run whose workflow was turned off before it finished. */
export const WORKFLOW_TURNED_OFF =
  "Stopped because this workflow was turned off. The steps that were left did not run.";

/** A step status that means the step did not run. The engine's gap rule. */
export function isGapStepStatus(status: unknown): boolean {
  return status === "unavailable" || status === "blocked";
}

/** How many steps of a run's execution log did not run. */
export function countRunGaps(executionLog: unknown): number {
  if (!Array.isArray(executionLog)) return 0;
  let n = 0;
  for (const entry of executionLog) {
    if (entry && typeof entry === "object" && isGapStepStatus((entry as { status?: unknown }).status)) n++;
  }
  return n;
}

/** The latest run of a workflow, as `GET /api/workflows` attaches it to each card. */
export type LatestWorkflowRun = {
  id: number;
  status: string;
  error: string | null;
  startedAt: string | null;
  completedAt: string | null;
  /** Steps that did not run (counted from the execution log). */
  gapCount: number;
};

export type RunTally = { total: number; succeeded: number; gapped: number; failed: number; stopped: number };

/**
 * Bucket runs by outcome. A gapped run is its own bucket — never a success,
 * never silently dropped from every bucket but the total.
 */
export function tallyRunStatuses(runs: ReadonlyArray<{ status: string }>): RunTally {
  const t: RunTally = { total: 0, succeeded: 0, gapped: 0, failed: 0, stopped: 0 };
  for (const r of runs) {
    t.total++;
    if (r.status === "completed") t.succeeded++;
    else if (r.status === "completed_with_gaps") t.gapped++;
    else if (r.status === "failed") t.failed++;
    else if (r.status === "stopped") t.stopped++;
  }
  return t;
}

export type LatestRunLine = {
  tone: "ok" | "warn" | "bad" | "neutral";
  text: string;
  /** The run's stored error, shown under the line when there is one. */
  detail: string | null;
};

/** The card's "last run" line. */
export function latestRunLine(run: LatestWorkflowRun | null | undefined): LatestRunLine {
  if (!run) return { tone: "neutral", text: "Not run yet", detail: null };
  const detail = run.error && run.error.trim() ? run.error : null;
  switch (run.status) {
    case "completed":
      return { tone: "ok", text: "Last run completed", detail: null };
    case "completed_with_gaps": {
      const n = run.gapCount;
      const text =
        n > 0
          ? `Ran with gaps: ${n} step${n === 1 ? "" : "s"} did not run`
          : "Ran with gaps: some steps did not run";
      return { tone: "warn", text, detail };
    }
    case "failed":
      return { tone: "bad", text: "Last run failed", detail };
    case "stopped":
      return { tone: "neutral", text: "Last run stopped early", detail };
    case "waiting":
      return { tone: "neutral", text: "Running: waiting on a delay step", detail: null };
    case "pending":
    case "running":
      return { tone: "neutral", text: "Running now", detail: null };
    default:
      return { tone: "neutral", text: `Last run: ${run.status}`, detail };
  }
}
