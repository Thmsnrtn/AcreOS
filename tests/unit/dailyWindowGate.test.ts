/**
 * `daily window gate` (window-gate cure, 2026-11-30).
 *
 * The defect: daily_ai_cost_guard, anthropic_watch and npm_watch were each
 * gated on the hourly, boot-anchored trackInterval tick LANDING inside a
 * narrow UTC minute window (00:00–00:29 / 03:00–03:04 / 04:00–04:04). Every
 * worker restart re-rolled the phase; the 2026-11-27→29 deploy waves rolled
 * daily_ai_cost_guard out of its window and it silently never ran for three
 * days (deadman page 2026-11-30T00:27Z). The cure (server/jobs/
 * dailyWindowGate.ts, wired in server/jobs/dailyWindowJobs.ts): fire on any
 * tick at or after the window hour unless a successful run already started
 * today (UTC).
 *
 * These tests pin the decision itself — including the exact tick shapes
 * that used to miss: a tick at :07 past a 5-minute window, and a first tick
 * hours after the window following a mid-day restart.
 */
import { describe, it, expect } from "vitest";
import { dailyWindowShouldFire } from "../../server/jobs/dailyWindowGate";

const at = (iso: string) => new Date(iso);

describe("dailyWindowShouldFire", () => {
  it("does not fire before the window hour", () => {
    expect(dailyWindowShouldFire(at("2026-11-30T02:59:00Z"), 3, null)).toBe(
      false,
    );
  });

  it("fires at the window hour when the job has never succeeded", () => {
    expect(dailyWindowShouldFire(at("2026-11-30T03:00:00Z"), 3, null)).toBe(
      true,
    );
  });

  it("fires on a tick that lands AFTER a narrow window (the phase-miss shape)", () => {
    // Old guard: hours===3 && minutes<5 — a :07 tick never fired, all day,
    // every day, until the next restart. New rule: :07 is at/after 03:00
    // with no success yet today, so it fires.
    expect(dailyWindowShouldFire(at("2026-11-30T03:07:00Z"), 3, null)).toBe(
      true,
    );
    expect(dailyWindowShouldFire(at("2026-11-30T04:07:00Z"), 4, null)).toBe(
      true,
    );
  });

  it("catches up later the same day after a restart (no lost day)", () => {
    expect(dailyWindowShouldFire(at("2026-11-30T14:37:00Z"), 0, null)).toBe(
      true,
    );
  });

  it("does not fire again after a successful run earlier today", () => {
    const last = at("2026-11-30T03:02:00Z");
    expect(dailyWindowShouldFire(at("2026-11-30T10:00:00Z"), 3, last)).toBe(
      false,
    );
  });

  it("fires when the last success was yesterday", () => {
    const last = at("2026-11-29T03:01:00Z");
    expect(dailyWindowShouldFire(at("2026-11-30T03:07:00Z"), 3, last)).toBe(
      true,
    );
  });

  it("treats a success at exactly 00:00 today as already ran (window hour 0)", () => {
    const last = at("2026-12-01T00:00:00Z");
    expect(dailyWindowShouldFire(at("2026-12-01T00:07:00Z"), 0, last)).toBe(
      false,
    );
  });

  it("fires at window hour 0 when the last success is days old (the 2026-11-30 outage shape)", () => {
    const last = at("2026-11-27T00:27:00Z");
    expect(dailyWindowShouldFire(at("2026-11-30T00:07:00Z"), 0, last)).toBe(
      true,
    );
  });
});
