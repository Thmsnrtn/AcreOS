/**
 * K8-2 / FQ-3 — prompt schedule parity.
 *
 * FQ-3 ported paxScheduler.computeNextRun into the canonical runner's
 * world (server/services/promptSchedule.ts). PR 1 pinned the port against
 * the live original; PR 2 retired the Pax runner, so the original
 * implementation is preserved VERBATIM below as the test oracle
 * (legacyComputeNextRun + its Intl helpers, copied from the deleted
 * server/services/paxScheduler.ts) and the port must still produce
 * IDENTICAL fire times for every preset × timezone — the migration's
 * parity proof compares fire times, not copied timestamps (Step-0
 * §2.5/§4), and a port that drifted by an hour across a DST boundary
 * would silently retime every migrated customer's scheduled prompts.
 *
 * 2026-12-31: on the two US clock-change days the original itself was wrong. It
 * read the offset at the wrong instant (an hour out) and found "tomorrow" by
 * adding 24 hours (a day skipped, or a time already past). Those answers are
 * listed one by one in ORIGINAL_WAS_WRONG with what the clock says instead;
 * everywhere else the two must still agree to the millisecond.
 *
 * Time is frozen per case via the one clock's simulation offset; both
 * functions are called back-to-back against the same frozen instant.
 */

import { describe, it, expect, afterEach, vi } from "vitest";

import { computeNextPromptRun } from "../../server/services/promptSchedule";
import { clock, setSimulatedClockOffset } from "../../server/utils/clock";

// ── The retired original, verbatim (oracle) ────────────────────────────────
// Copied from server/services/paxScheduler.ts as deleted by FQ-3 PR 2,
// with only the renames DEFAULT_TIMEZONE → LEGACY_DEFAULT_TIMEZONE and
// computeNextRun → legacyComputeNextRun. Do not "fix" this copy: if it
// and the port ever disagree, the PORT is what changed.

const LEGACY_DEFAULT_TIMEZONE = "America/New_York";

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
    weekday: ["Sun","Mon","Tue","Wed","Thu","Fri","Sat"].indexOf(parts.weekday),
  };
}

/**
 * Converts org-local wall-clock time (hour, minute) on a specific calendar date
 * (year, month, day in org timezone) to a UTC Date.
 */
function localToUtc(year: number, month: number, day: number, hour: number, minute: number, tz: string): Date {
  // Use Intl to find the UTC offset by binary search via Date.parse with a known local string
  // The reliable cross-platform approach: format a candidate date and see if it round-trips.
  const iso = `${year}-${String(month).padStart(2,"0")}-${String(day).padStart(2,"0")}T${String(hour).padStart(2,"0")}:${String(minute).padStart(2,"0")}:00`;
  // Estimate UTC by parsing without timezone, then adjust using the measured offset
  const naive = new Date(iso);
  const localParts = getLocalParts(naive, tz);
  const offsetMs = naive.getTime() - new Date(
    `${localParts.year}-${String(localParts.month).padStart(2,"0")}-${String(localParts.day).padStart(2,"0")}T${String(localParts.hour).padStart(2,"0")}:${String(localParts.minute).padStart(2,"0")}:00`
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

function legacyComputeNextRun(schedule: string, timezone: string): Date {
  const tz = timezone || LEGACY_DEFAULT_TIMEZONE;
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

const SCHEDULES = [
  "daily_8am",
  "daily_6pm",
  "weekly_monday_9am",
  "weekly_friday_5pm",
  "hourly",
  "fortnightly", // unknown string — both must default to +24h
  "daily", // a canonical simple-schedule name is NOT a Pax preset → +24h
];

const TIMEZONES = [
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "Pacific/Auckland",
  "UTC",
  "", // empty → platform default (America/New_York) on both sides
];

// Instants chosen to straddle the semantics that matter: an ordinary
// Monday, both US DST transition days, a UTC-Monday that is still Sunday
// evening in the US zones, and a Friday.
const INSTANTS = [
  "2026-01-05T13:30:00.000Z", // Monday
  "2026-03-08T06:30:00.000Z", // spring-forward Sunday (US)
  "2026-11-01T05:30:00.000Z", // fall-back Sunday (US)
  "2026-06-15T02:00:00.000Z", // Monday 02:00 UTC = Sunday evening ET
  "2026-12-25T17:00:00.000Z", // Friday
];

/** `instant | zone | schedule` → the right answer, worked out by hand from the zone's clock. */
const ORIGINAL_WAS_WRONG: Record<string, string> = {
  "2026-03-08T06:30:00.000Z | America/Denver | daily_8am": "2026-03-08T14:00:00.000Z",
  "2026-03-08T06:30:00.000Z | America/Denver | daily_6pm": "2026-03-09T00:00:00.000Z",
  "2026-03-08T06:30:00.000Z | America/Denver | weekly_monday_9am": "2026-03-09T15:00:00.000Z",
  "2026-03-08T06:30:00.000Z | America/Denver | weekly_friday_5pm": "2026-03-13T23:00:00.000Z",
  "2026-03-08T06:30:00.000Z | America/Los_Angeles | daily_8am": "2026-03-08T15:00:00.000Z",
  "2026-11-01T05:30:00.000Z | America/Chicago | weekly_monday_9am": "2026-11-02T15:00:00.000Z",
  "2026-11-01T05:30:00.000Z | America/Chicago | weekly_friday_5pm": "2026-11-06T23:00:00.000Z",
  "2026-11-01T05:30:00.000Z | America/Los_Angeles | daily_8am": "2026-11-01T16:00:00.000Z",
};

afterEach(() => {
  setSimulatedClockOffset(0);
});

describe("computeNextPromptRun ≡ legacy paxScheduler.computeNextRun (oracle)", () => {
  for (const instant of INSTANTS) {
    for (const tz of TIMEZONES) {
      it(`agrees at ${instant} in ${tz || "(default)"}`, () => {
        setSimulatedClockOffset(new Date(instant).getTime() - Date.now());
        for (const schedule of SCHEDULES) {
          const legacy = legacyComputeNextRun(schedule, tz);
          const right = ORIGINAL_WAS_WRONG[`${instant} | ${tz} | ${schedule}`];
          // A row that agrees with the original is not an exception.
          if (right) expect(legacy.toISOString()).not.toBe(right);
          const expected = right ? new Date(right) : legacy;
          const actual = computeNextPromptRun(schedule, tz);
          // The unknown-schedule default is now+24h to the millisecond, and
          // the two calls read the frozen clock a hair apart in real time —
          // allow 10ms there; every preset is wall-clock-derived and must
          // match to the millisecond.
          const tolerance = schedule === "fortnightly" || schedule === "daily" ? 10 : 0;
          expect(
            Math.abs(actual.getTime() - expected.getTime()),
            `${schedule} @ ${instant} ${tz}`,
          ).toBeLessThanOrEqual(tolerance);
        }
      });
    }
  }

  // 2026-12-31: said over a whole year of hours, clock changes included.
  it("is the very next time the clock there shows that hour, every hour of the year", () => {
    const wanted = {
      daily_8am: { hour: "08", day: null },
      daily_6pm: { hour: "18", day: null },
      weekly_monday_9am: { hour: "09", day: "Mon" },
      weekly_friday_5pm: { hour: "17", day: "Fri" },
    };
    const wrong: string[] = [];
    let asked = 0;
    for (const tz of ["America/New_York", "America/Denver", "America/Los_Angeles", "America/Phoenix", "Pacific/Auckland", "UTC"]) {
      const shown = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
      const starts: number[] = [];
      const at = Date.UTC(2026, 0, 1);
      for (let h = 0; h < 24 * 375; h++) starts.push(at + h * 3_600_000);
      const clocks = starts.map((t) => Object.fromEntries(shown.formatToParts(t).map((p) => [p.type, p.value])));
      for (const [schedule, w] of Object.entries(wanted)) {
        const times = starts.filter((_, i) => clocks[i].hour === w.hour && (!w.day || clocks[i].weekday === w.day));
        let next = 0;
        for (let h = 0; h < 24 * 366; h += 5) {
          const now = starts[h] + 60_000;
          while (times[next] <= now) next++;
          setSimulatedClockOffset(now - Date.now());
          const got = computeNextPromptRun(schedule, tz).getTime();
          asked++;
          if (got !== times[next]) wrong.push(`${schedule} ${tz} at ${new Date(now).toISOString()}: ${new Date(got).toISOString()}`);
        }
      }
    }
    expect(asked).toBeGreaterThan(40_000);
    expect(wrong).toEqual([]);
  }, 60_000);

  // A run that finishes on the stroke of the hour must not be told to run again at once.
  it("asked exactly on the hour, it is the next one and not this one", () => {
    vi.useFakeTimers({ now: new Date("2026-01-05T13:00:00.000Z") });
    try {
      expect(computeNextPromptRun("daily_8am", "America/New_York").toISOString()).toBe("2026-01-06T13:00:00.000Z");
      vi.setSystemTime(new Date("2026-01-05T14:00:00.000Z"));
      expect(computeNextPromptRun("weekly_monday_9am", "America/New_York").toISOString()).toBe("2026-01-12T14:00:00.000Z");
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns a future instant for every preset", () => {
    setSimulatedClockOffset(new Date("2026-01-05T13:30:00.000Z").getTime() - Date.now());
    for (const schedule of SCHEDULES) {
      const next = computeNextPromptRun(schedule, "America/New_York");
      expect(next.getTime()).toBeGreaterThan(new Date("2026-01-05T13:30:00.000Z").getTime());
    }
  });
});
