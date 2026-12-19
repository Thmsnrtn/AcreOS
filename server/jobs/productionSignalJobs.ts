/**
 * Production-signal jobs — the two watchers that turn recorded job health into
 * founder-visible work, registered together.
 *
 *   job_deadman_monitor — ABSENCE: a roster job that should have run and did
 *     not. Moved here VERBATIM from runScheduledJobs.ts (2026-12-18, S5) to
 *     pay for the defect-intake registration under that file's strictly-down
 *     line-count ratchet; name, interval, initial delay, lock and TTL are
 *     unchanged (tests/unit/monolithSplitPreservesPopulation.test.ts).
 *   defect_intake — RECURRENCE: a job or route that keeps failing becomes one
 *     deduplicated decision card (server/jobs/defectIntakeJob.ts).
 */
import { withJobLock, jobLog as log } from "../utils/jobRuntime";

export function startProductionSignalJobs(): void {
  // ─── Tess — Deadman job-roster monitor (every ~5 min) ────────────────────
  // Closes the "a job silently went dark and all alarms stayed green" blind
  // spot. The three existing health systems key on rows that EXIST; this one
  // keys on rows that SHOULD exist (JOB_ROSTER). For every non-disabled roster
  // job it checks last job_health_logs liveness vs 2× the job's cadence and
  // pages on-call (P1 critical / P2 otherwise) + records a reliability finding
  // on absence. Self-rescheduling + advisory-lock-gated so only one worker
  // machine runs the sweep per tick.
  import("./deadmanCheck").then(({ runJobDeadmanCheck }) => {
    import("./scheduler").then(({ scheduleSelfRescheduling }) => {
      log("Deadman job-roster monitor registered (self-rescheduling, 5m)", "deadman");
      scheduleSelfRescheduling({
        name: "job_deadman_monitor",
        intervalMs: 5 * 60 * 1000,
        // Delay the first sweep so freshly-registered jobs have a chance to run
        // once before we judge them dark (the per-job uptime guard backstops
        // this, but a longer initial delay avoids noise on every boot).
        initialDelayMs: 10 * 60 * 1000,
        run: async () => {
          // 5m cadence → TTL = ~90% (4m). Lock-gated so two worker generations
          // don't double-page the same dark job.
          await withJobLock("job_deadman_monitor", 4 * 60, async () => {
            const r = await runJobDeadmanCheck();
            log(`[deadman] checked=${r.checked} dark=${r.dark.length}`, "deadman");
          });
        },
      });
    });
  }).catch((err) => {
    log(`Failed to import deadman monitor: ${err}`, "deadman");
  });

  // ─── S5 — Defect intake (hourly) ─────────────────────────────────────────
  // Recurring job failures (job_health_logs + job_runs) and route 5xx
  // (api_telemetry_samples) become ONE founder decision card per fingerprint;
  // an open card is refreshed, never duplicated. Reads and writes the
  // decisions inbox only: no send, no page, no spend. First run 15 minutes
  // after boot so a deploy's own restart noise is not the first thing read.
  import("./defectIntakeJob").then(({ runDefectIntake }) => {
    import("./scheduler").then(({ scheduleSelfRescheduling }) => {
      log("Defect intake registered (self-rescheduling, 1h)", "defect-intake");
      scheduleSelfRescheduling({
        name: "defect_intake",
        intervalMs: 60 * 60 * 1000,
        initialDelayMs: 15 * 60 * 1000,
        run: async () => {
          // Hourly → TTL 50m. Lock-gated so two worker generations cannot
          // both file a card for the same fingerprint in one tick.
          await withJobLock("defect_intake", 50 * 60, async () => {
            const r = await runDefectIntake();
            log(`[defect-intake] filed=${r.filed} refreshed=${r.refreshed} failed=${r.failed}`, "defect-intake");
          });
        },
      });
    });
  }).catch((err) => {
    log(`Failed to import defect intake: ${err}`, "defect-intake");
  });
}
