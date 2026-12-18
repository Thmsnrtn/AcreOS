/**
 * Safe when away — the PURE half of the founder's away posture.
 *
 * Away is computed from recorded founder-activity signals (read by
 * server/services/founderAway.ts), never stored, so it ends on the founder's
 * next activity with no write and no stale flag. No signal at all, or every
 * signal unreadable, reads as AWAY — the direction that holds, not acts.
 * The away period is a founder setting in the existing settings registry
 * (platform_settings key FOUNDER_AWAY_AFTER_DAYS_KEY, seeded in
 * server/services/settingsSeeder.ts).
 */

export const FOUNDER_AWAY_AFTER_DAYS_KEY = "founder.away_after_days";
export const FOUNDER_AWAY_AFTER_DAYS_DEFAULT = 3;
export const FOUNDER_AWAY_AFTER_DAYS_MIN = 1;
export const FOUNDER_AWAY_AFTER_DAYS_MAX = 60;
const DAY_MS = 24 * 60 * 60 * 1000;

export type FounderActivitySource = "route" | "sign_in" | "decision" | "audit";

export interface AwayStatus {
  /** True when the system is holding for the founder. */
  away: boolean;
  /** Most recent recorded founder activity, or null when none is recorded. */
  lastActivityAt: string | null;
  lastActivitySource: FounderActivitySource | null;
  /** Whole days since lastActivityAt; null when no activity is recorded. */
  daysAway: number | null;
  awayAfterDays: number;
  /** Signals that could not be read this time (ignored — errs toward away). */
  unreadSignals: FounderActivitySource[];
  /** Plain-language line for the Letter / Decisions door. */
  summary: string;
}

export function clampAwayAfterDays(n: unknown): number {
  const v = typeof n === "number" ? n : Number(n);
  if (!Number.isFinite(v)) return FOUNDER_AWAY_AFTER_DAYS_DEFAULT;
  return Math.min(FOUNDER_AWAY_AFTER_DAYS_MAX, Math.max(FOUNDER_AWAY_AFTER_DAYS_MIN, Math.floor(v)));
}

export interface ActivitySignals {
  route: Date | null;
  sign_in: Date | null;
  decision: Date | null;
  audit: Date | null;
}

/**
 * Pure: the posture from the signals. Exported for the unit test, which pins
 * the arithmetic and the fail-closed edges independent of the database.
 */
export function computeAwayStatus(
  signals: Partial<ActivitySignals>,
  awayAfterDays: number,
  nowMs: number,
  unreadSignals: FounderActivitySource[] = [],
): AwayStatus {
  let last: Date | null = null;
  let source: FounderActivitySource | null = null;
  for (const key of ["route", "sign_in", "decision", "audit"] as const) {
    const d = signals[key];
    if (d && Number.isFinite(d.getTime()) && d.getTime() <= nowMs + 60_000) {
      if (!last || d.getTime() > last.getTime()) {
        last = d;
        source = key;
      }
    }
  }
  const threshold = clampAwayAfterDays(awayAfterDays);
  if (!last) {
    return {
      away: true,
      lastActivityAt: null,
      lastActivitySource: null,
      daysAway: null,
      awayAfterDays: threshold,
      unreadSignals,
      summary:
        unreadSignals.length === 4
          ? "Your recent activity could not be read, so the system is holding consequential actions for you."
          : "No founder activity is recorded yet, so the system is holding consequential actions for you.",
    };
  }
  const elapsed = Math.max(0, nowMs - last.getTime());
  const daysAway = Math.floor(elapsed / DAY_MS);
  const away = elapsed >= threshold * DAY_MS;
  return {
    away,
    lastActivityAt: last.toISOString(),
    lastActivitySource: source,
    daysAway,
    awayAfterDays: threshold,
    unreadSignals,
    summary: away
      ? `You've been away ${daysAway} day${daysAway === 1 ? "" : "s"} — the system is holding consequential actions for you.`
      : `You were last active ${daysAway === 0 ? "today" : `${daysAway} day${daysAway === 1 ? "" : "s"} ago`}; away posture starts after ${threshold} day${threshold === 1 ? "" : "s"} without activity.`,
  };
}
