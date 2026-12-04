// ── Prompt-task schedule math (K8-2 / FQ-3, PR 1) ───────────────────────────
//
// A faithful port of paxScheduler.ts's computeNextRun + its Intl helpers —
// the preset vocabulary (daily_8am / daily_6pm / weekly_monday_9am /
// weekly_friday_5pm / hourly, unknown → +24h) and the org-timezone
// wall-clock semantics the Pax store's live rows were created under.
// The canonical task-runner's own parseSchedule is timezone-blind and
// drifts (offsets from last run), so prompt tasks must never route through
// it: parity of FIRE TIMES is the migration's sharpest obligation
// (Step-0 §2.5).
//
// This module is the canonical home from PR 1 on. PR 2 deleted the Pax
// runner; tests/unit/promptScheduleParity.test.ts preserves the retired
// implementation as an in-test oracle and pins this port to identical
// outputs across the preset × timezone matrix, so the port can never
// drift from the semantics the migrated rows were created under.

import { clock } from "../utils/clock";

export const PROMPT_DEFAULT_TIMEZONE = "America/New_York";

/**
 * Returns the org-local wall-clock parts (year, month, day, hour, minute, weekday)
 * for a given UTC instant, using the Intl API (no external deps required).
 */
function getLocalParts(utc: Date, tz: string): {
  year: number; month: number; day: number;
  hour: number; minute: number; weekday: number;
} {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric", month: "numeric", day: "numeric",
    hour: "numeric", minute: "numeric", hour12: false,
    weekday: "short",
  });
  const parts = Object.fromEntries(fmt.formatToParts(utc).map(p => [p.type, p.value]));
  return {
    year: parseInt(parts.year),
    month: parseInt(parts.month),
    day: parseInt(parts.day),
    hour: parseInt(parts.hour === "24" ? "0" : parts.hour),
    minute: parseInt(parts.minute),
    weekday: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(parts.weekday),
  };
}

/**
 * Converts org-local wall-clock time (hour, minute) on a specific calendar date
 * (year, month, day in org timezone) to a UTC Date.
 */
function localToUtc(year: number, month: number, day: number, hour: number, minute: number, tz: string): Date {
  // Use Intl to find the UTC offset by binary search via Date.parse with a known local string
  // The reliable cross-platform approach: format a candidate date and see if it round-trips.
  const iso = `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}:00`;
  // Estimate UTC by parsing without timezone, then adjust using the measured offset
  const naive = new Date(iso);
  const localParts = getLocalParts(naive, tz);
  const offsetMs = naive.getTime() - new Date(
    `${localParts.year}-${String(localParts.month).padStart(2, "0")}-${String(localParts.day).padStart(2, "0")}T${String(localParts.hour).padStart(2, "0")}:${String(localParts.minute).padStart(2, "0")}:00`
  ).getTime();
  return new Date(naive.getTime() + offsetMs);
}

/**
 * Given a UTC "now" and a target local hour/minute, returns the next UTC Date
 * when that local time occurs in the org's timezone (today if still in the future,
 * otherwise tomorrow).
 */
function nextLocalTime(now: Date, hour: number, minute: number, tz: string): Date {
  const lp = getLocalParts(now, tz);
  // Try today first
  let candidate = localToUtc(lp.year, lp.month, lp.day, hour, minute, tz);
  if (candidate <= now) {
    // Roll to tomorrow
    const tomorrow = new Date(now);
    tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
    const lp2 = getLocalParts(tomorrow, tz);
    candidate = localToUtc(lp2.year, lp2.month, lp2.day, hour, minute, tz);
  }
  return candidate;
}

/**
 * Returns the next UTC Date for a given weekday (0=Sun…6=Sat) and local time.
 * Always returns at least 1 day in the future if today matches and time has passed.
 */
function nextLocalWeekday(now: Date, targetWeekday: number, hour: number, minute: number, tz: string): Date {
  const lp = getLocalParts(now, tz);
  let daysAhead = (targetWeekday - lp.weekday + 7) % 7;
  // If it's the target weekday but the time has already passed, schedule for next week
  if (daysAhead === 0) {
    const todayCandidate = localToUtc(lp.year, lp.month, lp.day, hour, minute, tz);
    if (todayCandidate <= now) daysAhead = 7;
    else return todayCandidate;
  }
  const target = new Date(now);
  target.setUTCDate(target.getUTCDate() + daysAhead);
  const lp2 = getLocalParts(target, tz);
  return localToUtc(lp2.year, lp2.month, lp2.day, hour, minute, tz);
}

/**
 * The next run instant for a prompt task's preset schedule string in the
 * given timezone — semantics identical to paxScheduler's computeNextRun
 * (parity-pinned by tests/unit/promptScheduleParity.test.ts).
 */
export function computeNextPromptRun(schedule: string, timezone: string): Date {
  const tz = timezone || PROMPT_DEFAULT_TIMEZONE;
  const now = clock.now();

  switch (schedule) {
    case "daily_8am":
      return nextLocalTime(now, 8, 0, tz);
    case "daily_6pm":
      return nextLocalTime(now, 18, 0, tz);
    case "weekly_monday_9am":
      return nextLocalWeekday(now, 1 /* Mon */, 9, 0, tz);
    case "weekly_friday_5pm":
      return nextLocalWeekday(now, 5 /* Fri */, 17, 0, tz);
    case "hourly": {
      const d = new Date(now);
      d.setUTCMinutes(0, 0, 0);
      d.setUTCHours(d.getUTCHours() + 1);
      return d;
    }
    default:
      // Unknown schedule — default to 24h from now
      return new Date(now.getTime() + 24 * 60 * 60 * 1000);
  }
}
