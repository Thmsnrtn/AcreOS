/**
 * How a workflow run in progress shows that somebody is still working on it.
 *
 * While a run is `running`, its row names the worker that has it
 * (`resume_state.worker`) and until when that holds (`resume_at`). The worker
 * keeps moving the time forward for as long as its process lives, through a
 * step of any length. When a restart kills the process the time runs out, and
 * the sweep in workflow-engine.ts (resumeDueWorkflowRuns) takes the run over.
 *
 * Every write a worker makes is conditional on its own name, so a process that
 * was only asleep finds out before its next step that the run is not its any more.
 */
import { clock } from "../utils/clock";
import { logger } from "../utils/logger";

/** Without a sign of life for this long, a run's worker is gone. */
const LEASE_MS = 5 * 60 * 1000;
const HEARTBEAT_MS = 30 * 1000;

export const runLeaseUntil = (): Date => new Date(clock.nowMs() + LEASE_MS);

/** Another worker has taken this run over, so this one must do nothing more to it. */
export class WorkflowRunTakenOverError extends Error {}

/** Keep a run's lease alive until the returned function is called. `renew` resolves false once the run is not ours. */
export function keepRunAlive(runId: number, renew: () => Promise<boolean>): () => void {
  const timer = setInterval(() => {
    renew()
      .then((ours) => {
        if (!ours) clearInterval(timer);
      })
      // The next beat tries again; ten in a row have to fail before the run is taken over.
      .catch((err: unknown) => logger.warn(`[WorkflowEngine] Run ${runId}: lease not renewed`, err instanceof Error ? err : undefined));
  }, HEARTBEAT_MS);
  timer.unref();
  return () => clearInterval(timer);
}
