/**
 * Daily window-job gate — the tick decision for the three daily jobs that
 * were gated on an hourly interval tick LANDING inside a narrow UTC minute
 * window (daily_ai_cost_guard 00:00–00:29, anthropic_watch 03:00–03:04,
 * npm_watch 04:00–04:04; the jobs now live in server/jobs/dailyWindowJobs.ts,
 * carved out of runScheduledJobs.ts with this cure).
 *
 * The defect: `trackInterval` is a plain setInterval anchored at process
 * boot (server/utils/jobRuntime.ts), so whether a tick ever lands inside
 * the window is a coin flip re-rolled by every worker restart. The
 * 2026-11-27→29 deploy waves (staging v203–v208) rolled daily_ai_cost_guard's
 * phase out of its window and the job silently never ran for three days —
 * no liveness row since 2026-11-27T00:27Z, paged by the deadman
 * 2026-11-30T00:27Z. The two 5-minute watch windows are even more
 * phase-sensitive: on the worker boot of 2026-11-30T00:07:33Z (ticks at
 * ≈:07) neither watch could fire at all. This is the same defect
 * startSoleneMorningPulseJob was cured of (2026-06-05 audit; see its
 * comment in runScheduledJobs.ts).
 *
 * The rule (mirrors the morning-pulse cure): on every hourly tick, at or
 * after the window hour, fire UNLESS the job already has a successful run
 * that started today (UTC). The caller supplies the start time of the job's
 * latest status='success' job_health_logs row — the same table the deadman
 * reads — so the decision survives restarts: a restart can make a run
 * LATE, never lost. A failed run does not suppress: the next hourly tick
 * retries.
 *
 * Pure and dependency-free so the decision is unit-testable without
 * importing the scheduler (importing runScheduledJobs boots heavy chains;
 * see tests/unit/dailyWindowGate.test.ts).
 */
export function dailyWindowShouldFire(
  now: Date,
  windowHourUtc: number,
  lastSuccessStartedAt: Date | null,
): boolean {
  if (now.getUTCHours() < windowHourUtc) return false;
  if (lastSuccessStartedAt == null) return true;
  const startOfTodayUtcMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  return lastSuccessStartedAt.getTime() < startOfTodayUtcMs;
}
