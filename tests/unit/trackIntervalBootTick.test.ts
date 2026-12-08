/**
 * trackIntervalBootTick.test.ts — MON-DEF-1 follow-up, scheduler half:
 * trackInterval's opt-in boot tick (initialDelayMs).
 *
 * The defect (staging, proven 2026-12-01 — p0-dark-jobs diagnosis):
 * trackInterval is a plain setInterval, so a job's first tick fires a
 * FULL interval after process start. Five deploys in 2h22m restarted
 * the worker faster than the hourly first tick, and three healthy
 * hourly jobs (autonomous_deal_machine, onboarding_sweeper,
 * resume_expired_pauses) ran zero times in 4h35m — the missed runs
 * behind the manufactured P0 dark pages. The cure mirrors
 * scheduleSelfRescheduling's initialDelayMs: an opt-in early first
 * tick, tracked for shutdown like every other handle, enabled ONLY at
 * the three diagnosed hourly sites (a blanket boot tick across ~100
 * registrations would herd the worker at startup).
 *
 * idempotent: true — storage faked, timers fully faked.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("../../server/storage", () => ({
  storage: { acquireJobLock: vi.fn(async () => true), releaseJobLock: vi.fn(async () => {}) },
  db: { insert: () => ({ values: () => ({ catch: () => {} }) }) },
}));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("@shared/schema", () => ({ jobHealthLogs: {} }));

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const bgIntervals = () => ((globalThis as any).__bgIntervals ?? []) as NodeJS.Timeout[];

describe("trackInterval — opt-in boot tick", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as any).__bgIntervals = [];
  });

  afterEach(() => {
    for (const handle of bgIntervals()) clearInterval(handle);
    (globalThis as any).__bgIntervals = [];
    vi.useRealTimers();
  });

  it("without the opt-in, nothing fires before the first interval", async () => {
    const { trackInterval } = await import("../../server/utils/jobRuntime");
    const fn = vi.fn();
    trackInterval(fn, HOUR);
    vi.advanceTimersByTime(HOUR - 1);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("with initialDelayMs, the first tick fires at the delay, then the cadence runs from boot", async () => {
    const { trackInterval } = await import("../../server/utils/jobRuntime");
    const fn = vi.fn();
    trackInterval(fn, HOUR, { initialDelayMs: 60_000 });
    vi.advanceTimersByTime(60_000 - 1);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1); // the boot tick, ~60s after start
    vi.advanceTimersByTime(HOUR - 60_000);
    expect(fn).toHaveBeenCalledTimes(2); // the regular interval tick at 1h
    vi.advanceTimersByTime(HOUR);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it("the boot handle is tracked in __bgIntervals so shutdown clears it", async () => {
    const { trackInterval } = await import("../../server/utils/jobRuntime");
    const before = bgIntervals().length;
    trackInterval(vi.fn(), HOUR);
    expect(bgIntervals().length).toBe(before + 1); // interval only
    trackInterval(vi.fn(), HOUR, { initialDelayMs: 60_000 });
    expect(bgIntervals().length).toBe(before + 3); // interval + boot timeout
  });

  it("an initialDelayMs at or past the interval is ignored (the interval fires first anyway)", async () => {
    const { trackInterval } = await import("../../server/utils/jobRuntime");
    const fn = vi.fn();
    const before = bgIntervals().length;
    trackInterval(fn, HOUR, { initialDelayMs: 2 * HOUR });
    expect(bgIntervals().length).toBe(before + 1); // no boot handle registered
    vi.advanceTimersByTime(HOUR);
    expect(fn).toHaveBeenCalledTimes(1); // the interval tick only
  });
});

describe("boot-tick wiring — enabled at exactly the three diagnosed hourly sites", () => {
  // The population is every file the scheduler's registrations live in. The
  // deal machine's registration moved to server/jobs/overnightJobs.ts when it
  // was wired to its real engine (2026-12-07); a site moved out of the
  // monolith must be added here, or the count below reads it as deleted.
  const FILES = ["../../server/jobs/runScheduledJobs.ts", "../../server/jobs/overnightJobs.ts"];
  const src = FILES.map((f) => readFileSync(resolve(__dirname, f), "utf8")).join("\n");

  it("exactly three trackInterval registrations carry the boot tick, all at 60s", () => {
    const hits = src.match(/\{ initialDelayMs: 60_000 \}\); \/\/ MON-DEF-1 follow-up/g) ?? [];
    expect(hits.length).toBe(3);
  });

  it("the three sites are the diagnosed jobs (deal machine, onboarding sweeper, resume-expired-pauses)", () => {
    expect(src).toContain('withJobLock("autonomous_deal_machine"');
    expect(src).toContain('withJobLock("onboarding_sweeper"');
    expect(src).toContain("withJobLock('resume_expired_pauses'");
    // Each diagnosed job's registration block ends in the boot-tick call:
    // two close over ONE_HOUR, one over the literal hour.
    expect(src).toContain("}, ONE_HOUR, { initialDelayMs: 60_000 }); // MON-DEF-1 follow-up");
    expect(src).toContain("}, 60 * 60 * 1000, { initialDelayMs: 60_000 }); // MON-DEF-1 follow-up");
  });
});
