// ── Prompt-task schedule math (K8-2 / FQ-3, PR 1) ───────────────────────────
//
// A port of paxScheduler.ts's computeNextRun — the preset vocabulary (daily_8am / daily_6pm / weekly_monday_9am /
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
// drift from the semantics the migrated rows were created under. The one
// difference is around a clock change, where the original was an hour out or
// answered with a time already past (2026-12-31).

import { addDaysIso } from "@shared/dates/calendar";
import { dayIn, hourOfDay } from "@shared/dates/periods";
import { clock } from "../utils/clock";

export const PROMPT_DEFAULT_TIMEZONE = "America/New_York";

/**
 * The next time a clock in `tz` shows `hour` o'clock, on `weekday` (0 = Sunday)
 * when one is named. Days are counted on the calendar: adding 24 hours to "now"
 * lands on the same day again when the clocks go back, which gave a time
 * already past.
 */
function nextAt(now: Date, hour: number, tz: string, weekday?: number): Date {
  const today = dayIn(now, tz);
  for (let ahead = 0; ; ahead++) {
    const day = addDaysIso(today, ahead);
    if (weekday !== undefined && new Date(day).getUTCDay() !== weekday) continue;
    const at = hourOfDay(day, hour, tz);
    if (at > now) return at;
  }
}

/**
 * The next run instant for a prompt task's preset schedule string in the
 * given timezone (pinned by tests/unit/promptScheduleParity.test.ts).
 */
export function computeNextPromptRun(schedule: string, timezone: string): Date {
  const tz = timezone || PROMPT_DEFAULT_TIMEZONE;
  const now = clock.now();

  switch (schedule) {
    case "daily_8am":
      return nextAt(now, 8, tz);
    case "daily_6pm":
      return nextAt(now, 18, tz);
    case "weekly_monday_9am":
      return nextAt(now, 9, tz, 1 /* Mon */);
    case "weekly_friday_5pm":
      return nextAt(now, 17, tz, 5 /* Fri */);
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
