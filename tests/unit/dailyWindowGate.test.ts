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
 *
 * The second describe block pins the 2026-12-01 follow-on defect: the
 * caller's raw sql max() returns a STRING at runtime, not the Date its
 * types declare, and the original gate threw on it every tick. The string
 * cases are the regression — they throw against the pre-cure gate.
 */
import { describe, it, expect } from "vitest";
import {
  dailyWindowShouldFire,
  coerceDailyWindowSuccessAt,
} from "../../server/jobs/dailyWindowGate";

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

/**
 * The 2026-12-01 regression: the value the caller reads with its
 * `sql<Date | null>` max() over run_started_at is NOT a Date at runtime —
 * the sql template bypasses the column parser and pg returns a string
 * ("2026-11-27 00:26:37.353", observed verbatim in-machine). The pre-cure
 * gate called .getTime() on that string and threw on every tick; the tick's
 * .catch swallowed it, so all three window jobs silently never fired.
 * These tests feed the gate the REAL runtime shape. Every string case
 * below throws a TypeError against the pre-cure gate.
 */
describe("dailyWindowShouldFire with the pg string shape", () => {
  // The exact string the real query returned for daily_ai_cost_guard's
  // last success (job_health_logs id 195985, 2026-11-27T00:26:37Z).
  const pgLastSuccess = "2026-11-27 00:26:37.353";

  it("the fixture really is the runtime shape, not a Date", () => {
    expect(typeof pgLastSuccess).toBe("string");
  });

  it("fires on the 2026-12-01 probe tick instead of throwing", () => {
    // In-machine probe instant: 2026-12-01T00:33:53Z, window hour 0, last
    // success 2026-11-27 — the gate must say fire.
    expect(
      dailyWindowShouldFire(at("2026-12-01T00:33:53Z"), 0, pgLastSuccess),
    ).toBe(true);
  });

  it("does not fire again when the string says the job already ran today", () => {
    expect(
      dailyWindowShouldFire(
        at("2026-12-01T05:00:00Z"),
        0,
        "2026-12-01 00:26:37.353",
      ),
    ).toBe(false);
  });

  it("fires at the watch windows when the string is from yesterday", () => {
    expect(
      dailyWindowShouldFire(
        at("2026-12-01T03:07:00Z"),
        3,
        "2026-11-30 03:01:00.000",
      ),
    ).toBe(true);
    expect(
      dailyWindowShouldFire(
        at("2026-12-01T04:07:00Z"),
        4,
        "2026-11-30 04:02:00.000",
      ),
    ).toBe(true);
  });

  it("still respects the window hour with a string value", () => {
    expect(
      dailyWindowShouldFire(at("2026-12-01T02:59:00Z"), 3, pgLastSuccess),
    ).toBe(false);
  });
});

describe("coerceDailyWindowSuccessAt", () => {
  it("parses the pg no-timezone timestamp string as UTC, exactly", () => {
    const coerced = coerceDailyWindowSuccessAt("2026-11-27 00:26:37.353");
    expect(coerced).toBeInstanceOf(Date);
    expect(coerced?.getTime()).toBe(Date.UTC(2026, 10, 27, 0, 26, 37, 353));
  });

  it("passes a real Date through at the same instant", () => {
    const d = at("2026-11-27T00:26:37.353Z");
    expect(coerceDailyWindowSuccessAt(d)?.getTime()).toBe(d.getTime());
  });

  it("parses an ISO string", () => {
    expect(
      coerceDailyWindowSuccessAt("2026-11-27T00:26:37.353Z")?.getTime(),
    ).toBe(Date.UTC(2026, 10, 27, 0, 26, 37, 353));
  });

  it("maps null and undefined to null", () => {
    expect(coerceDailyWindowSuccessAt(null)).toBeNull();
    expect(coerceDailyWindowSuccessAt(undefined)).toBeNull();
  });

  it("maps unparseable values to null (gate then fails toward firing)", () => {
    expect(coerceDailyWindowSuccessAt("not a timestamp")).toBeNull();
    expect(coerceDailyWindowSuccessAt(new Date("bogus"))).toBeNull();
  });
});
