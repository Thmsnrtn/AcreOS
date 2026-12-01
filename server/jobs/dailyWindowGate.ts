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
 * The second defect (found 2026-12-01, the morning after the cure above
 * deployed): the caller reads that start time with a raw
 * `sql<Date | null>` max() expression, and the sql template bypasses the
 * column's Date parser — at runtime pg hands back a STRING
 * ("2026-11-27 00:26:37.353", the no-timezone timestamp's serialization),
 * not the Date the types promise. This gate then called .getTime() on the
 * string, threw a TypeError on every tick, and the tick's .catch swallowed
 * it: no lock, no health row, no fire — all three jobs silently missed
 * 2026-12-01 exactly as if the first cure had never landed. The unit tests
 * fed real Dates, so CI could not see it. The gate therefore accepts the
 * value in either runtime shape and coerces it here (and the caller
 * coerces too, so its own Date | null contract is honest): a value that
 * cannot be parsed is treated as "never succeeded", which fails toward
 * firing — the late-never-lost direction.
 *
 * Pure and dependency-free so the decision is unit-testable without
 * importing the scheduler (importing runScheduledJobs boots heavy chains;
 * see tests/unit/dailyWindowGate.test.ts).
 */

/**
 * Coerce a job_health_logs start time to a Date, accepting the two shapes
 * it actually arrives in: a real Date (typed column reads, tests) and the
 * raw string pg returns for a `sql<Date>` max() over the no-timezone
 * run_started_at column ("YYYY-MM-DD HH:mm:ss[.fff]"). That column's wall
 * clock is UTC, so the string shape is parsed as UTC explicitly — a bare
 * `new Date(text)` would read it in the host's local zone and skew the
 * gate's UTC day-boundary math. Unparseable values coerce to null.
 */
export function coerceDailyWindowSuccessAt(
  raw: Date | string | null | undefined,
): Date | null {
  if (raw == null) return null;
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? null : raw;
  }
  const text = String(raw).trim();
  const pgTimestamp = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/;
  const parsed = new Date(
    pgTimestamp.test(text) ? `${text.replace(" ", "T")}Z` : text,
  );
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function dailyWindowShouldFire(
  now: Date,
  windowHourUtc: number,
  lastSuccessStartedAt: Date | string | null,
): boolean {
  if (now.getUTCHours() < windowHourUtc) return false;
  const lastSuccess = coerceDailyWindowSuccessAt(lastSuccessStartedAt);
  if (lastSuccess == null) return true;
  const startOfTodayUtcMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
  );
  return lastSuccess.getTime() < startOfTodayUtcMs;
}
