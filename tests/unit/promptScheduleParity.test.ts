/**
 * K8-2 / FQ-3 — prompt schedule parity.
 *
 * FQ-3 ports paxScheduler.computeNextRun into the canonical runner's world
 * (server/services/promptSchedule.ts). While both implementations live
 * (PR 1; the Pax original is deleted in PR 2), they must produce IDENTICAL
 * fire times for every preset × timezone — the migration's parity proof
 * compares fire times, not copied timestamps (Step-0 §2.5/§4), and a port
 * that drifted by an hour across a DST boundary would silently retime every
 * migrated customer's scheduled prompts.
 *
 * Time is frozen per case via the one clock's simulation offset; both
 * functions are called back-to-back against the same frozen instant.
 */

import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("../../server/db", () => ({ db: { insert: vi.fn() } }));
vi.mock("../../server/storage", () => ({ storage: {}, db: {} }));
vi.mock("../../server/ai/executive", () => ({ processChat: vi.fn() }));
vi.mock("../../server/services/paxControls", () => ({ getPaxControls: vi.fn() }));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { computeNextRun } from "../../server/services/paxScheduler";
import { computeNextPromptRun } from "../../server/services/promptSchedule";
import { setSimulatedClockOffset } from "../../server/utils/clock";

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

afterEach(() => {
  setSimulatedClockOffset(0);
});

describe("computeNextPromptRun ≡ paxScheduler.computeNextRun", () => {
  for (const instant of INSTANTS) {
    for (const tz of TIMEZONES) {
      it(`agrees at ${instant} in ${tz || "(default)"}`, () => {
        setSimulatedClockOffset(new Date(instant).getTime() - Date.now());
        for (const schedule of SCHEDULES) {
          const expected = computeNextRun(schedule, tz);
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

  it("returns a future instant for every preset", () => {
    setSimulatedClockOffset(new Date("2026-01-05T13:30:00.000Z").getTime() - Date.now());
    for (const schedule of SCHEDULES) {
      const next = computeNextPromptRun(schedule, "America/New_York");
      expect(next.getTime()).toBeGreaterThan(new Date("2026-01-05T13:30:00.000Z").getTime());
    }
  });
});
