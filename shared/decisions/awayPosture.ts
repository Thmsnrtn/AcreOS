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

// ── the held queue, as the founder reads it ─────────────────────────────────

/** Which autonomous subsystem held a card for the founder. */
export type HoldingSubsystem = "decision_default_apply" | "autonomous_executor";

/** One pending decision card the system held for the founder instead of acting on it. */
export interface HeldItem {
  id: number;
  itemType: string;
  recommendedActionLabel: string;
  heldAt: string;
  heldBy: HoldingSubsystem;
  reason: string;
}

/** The held queue as read; `null` means the read failed (not measured), never "nothing held". */
export type HeldForFounder = { count: number; items: HeldItem[] } | null;

/** How many held cards a summary lists by name before it says "and N more". */
export const HELD_LINES_MAX_ROWS = 5;

function decisionClassLabel(itemType: string): string {
  const words = itemType.split("_").filter(Boolean).join(" ");
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "Decision";
}

/**
 * The founder-facing sentences for "what is held for you". This is the ONE
 * projection the Letter (LetterHeldForYou), the Decisions door's banner
 * (DecisionDefaultsSection) and the 7am briefing email render.
 *
 * WHY THIS DOES NOT GATE ON `away.away`: every /api/founder/* request passes
 * requireClerkMFA, which records an `mfa.pass` audit row for the founder
 * BEFORE the handler runs, and that row is the freshest activity signal. So by
 * the time any founder surface asks, the founder is never away; a "you've
 * been away N days" banner gated on the live posture can never render, and
 * the cards held while the founder was gone would stay invisible on return.
 * The held queue is listed whenever it is non-empty. The posture sentence is
 * added only when it really is away, which is what the briefing email sees
 * (it is not a founder request).
 *
 * HONESTY: a held read that failed (`null`) says "not measured", never
 * "nothing is held". Nothing here counts or dates anything the read did not
 * return.
 */
export function heldForYouLines(away: AwayStatus, held: HeldForFounder): { headline: string; rows: string[] } {
  const posture = away.away ? `${away.summary} ` : "";
  if (held === null) {
    return {
      headline: `${posture}Held for you: not measured — the held-queue read failed.`,
      rows: [],
    };
  }
  if (held.count === 0) {
    return { headline: `${posture}Nothing is held for you.`, rows: [] };
  }
  const n = held.count;
  const rows = held.items
    .slice(0, HELD_LINES_MAX_ROWS)
    .map((h) => `${decisionClassLabel(h.itemType)} — ${h.recommendedActionLabel} (held ${h.heldAt.slice(0, 10)})`);
  if (n > rows.length) rows.push(`…and ${n - rows.length} more in Decisions.`);
  return {
    headline: `${posture}${n} decision${n === 1 ? " is" : "s are"} held for you: the system waited for your sign-off instead of acting.`,
    rows,
  };
}
