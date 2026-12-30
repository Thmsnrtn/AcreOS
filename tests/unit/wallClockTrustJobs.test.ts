/**
 * Starter-level regression tests for the W5a trust jobs'
 * wall-clock migration (server/jobs/wallClockDailyJobs.ts).
 *
 * The defect (diagnosed 2026-12-12, cured 2026-12-17): the three trust
 * jobs shared ONE hourly trackInterval in the deleted
 * server/jobs/trustJobs.ts, each gated on getUTCHours() hitting its
 * slot hour. Deploy-driven restarts on 2026-12-10/11/12 kept landing
 * inside the 08:00 UTC hour, so no tick ever fired in that hour and
 * owner_optout_deadlines — the CRITICAL statutory clock on owner
 * deletion requests — wrote zero health rows of any status from
 * 2026-12-09 08:54Z until its recovery on 2026-12-13.
 *
 * These tests pin the cured shape:
 *   1. owner_optout_deadlines is pinned to 08:00 UTC via
 *      scheduleSelfRescheduling AND carries a 60s boot catch-up, so a
 *      boot at 08:07 still produces a same-day run (the pin alone
 *      points ~23h53m out — see the nextDailyUtcDelayMs pin in
 *      jobScheduler.test.ts). The pre-cure arithmetic is pinned too:
 *      from an 08:07 boot the old tick+gate shape fires a full day late.
 *   2. giving_monthly is a daily 07:00 pin whose body runs only on
 *      day 2, with the date gate OUTSIDE withJobLock (health rows only
 *      on day 2), and has NO boot catch-up (computeGivingMonth is not
 *      double-run-proof while a month row is awaiting_founder).
 *   3. collateral_watch is pinned to 09:00 UTC with NO boot catch-up.
 *   4. Registry names, cadences and withJobLock names/TTLs are the
 *      pre-cure ones — a migration may move a job, never rename it.
 */

import { hourIn, isQuietAt, quietWindow } from "../../server/utils/quietHours";
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// ── Controllable clock ───────────────────────────────────────────────────────
const clockCtl = vi.hoisted(() => ({ nowMs: 0 }));
vi.mock("../../server/utils/clock", () => ({
  clock: {
    now: () => new Date(clockCtl.nowMs),
    nowMs: () => clockCtl.nowMs,
  },
}));

// ── jobRuntime: withJobLock records (name, ttl) and runs the body ───────────
const lockCalls = vi.hoisted(() => ({ calls: [] as Array<{ name: string; ttl: number }> }));
const logLines = vi.hoisted(() => ({ lines: [] as string[] }));
vi.mock("../../server/utils/jobRuntime", () => ({
  jobLog: (message: string) => {
    logLines.lines.push(message);
  },
  trackInterval: () => {
    throw new Error("the hourly tick is the defect — wall-clock jobs must not use it");
  },
  withJobLock: async (name: string, ttl: number, fn: () => Promise<unknown>) => {
    lockCalls.calls.push({ name, ttl });
    return fn();
  },
}));

// ── Mock db so the REAL scheduler module (pulled in via importActual
// below for nextDailyUtcDelayMs) loads without Postgres — same shape as
// jobScheduler.test.ts. scheduleSelfRescheduling itself is stubbed, so
// the lease machinery never actually runs.
vi.mock("../../server/db", () => ({
  db: {
    update: (_table: unknown) => ({
      set: (_vals: unknown) => ({
        where: (_cond: unknown) => ({
          returning: async (_sel: unknown) => [{ id: 1 }],
          then: (resolve: (v: unknown) => void) => resolve(undefined),
        }),
      }),
    }),
    insert: (_table: unknown) => ({
      values: (_vals: unknown) => ({
        then: (resolve: (v: unknown) => void) => resolve(undefined),
        returning: async (_sel: unknown) => [{ id: 1 }],
      }),
    }),
    delete: (_table: unknown) => ({
      where: async (_cond: unknown) => undefined,
    }),
  },
  pool: {},
}));

// ── scheduler: record registrations, keep the REAL nextDailyUtcDelayMs ──────
const schedules = vi.hoisted(
  () => ({ calls: [] as Array<{ name: string; intervalMs: number; initialDelayMs?: number; run: () => Promise<void | number> }> }),
);
vi.mock("../../server/jobs/scheduler", async () => {
  const actual = await vi.importActual<typeof import("../../server/jobs/scheduler")>(
    "../../server/jobs/scheduler",
  );
  return {
    ...actual,
    scheduleSelfRescheduling: (opts: (typeof schedules.calls)[number]) => {
      schedules.calls.push(opts);
      return () => undefined;
    },
  };
});

// ── Trust services ───────────────────────────────────────────────────────────
const svc = vi.hoisted(() => ({
  optOut: vi.fn(async (_now: Date) => ({ alerted: 2, expired: 1 })),
  giving: vi.fn(async (_now: Date) => ({ month: "2026-11", payingMembers: 42, pledgeCents: 12345 })),
  collateral: vi.fn(async () => ({ checked: 7, parcels: 9, alerts: 1, notWatched: 2 })),
  push: vi.fn(async () => ({ due: 3, delivered: 2 })),
  costs: vi.fn(async () => "told"),
}));
vi.mock("../../server/services/trust/ownerOptOut", () => ({
  runOwnerOptOutDeadlineCheck: svc.optOut,
}));
vi.mock("../../server/services/trust/givingService", () => ({
  computeGivingMonth: svc.giving,
}));
vi.mock("../../server/jobs/redemptionPush", () => ({ runRedemptionPush: svc.push }));
vi.mock("../../server/services/finance/costWarning", () => ({ checkRunningCosts: svc.costs }));
vi.mock("../../server/services/trust/collateralWatchService", () => ({
  runCollateralWatch: svc.collateral,
}));

import {
  startOwnerOptOutDeadlinesJob,
  startGivingMonthlyJob,
  startCollateralWatchJob,
  startRedemptionPushJob,
  startRunningCostsCheckJob,
  startTrustWallClockJobs,
} from "../../server/jobs/wallClockDailyJobs";

// The starters register via a dynamic import('./scheduler'); the FIRST
// such import loads the scheduler's whole module graph, which takes
// seconds of real time and cannot complete under fake timers. Warm the
// module cache once, on real timers, before any test installs fakes —
// after that, dynamic imports resolve from cache on microtasks alone.
// (Collateral is the warm-up starter: it registers no timers of its own.)
beforeAll(async () => {
  clockCtl.nowMs = Date.UTC(2026, 11, 12, 6, 0);
  startCollateralWatchJob();
  for (let i = 0; i < 200 && schedules.calls.length === 0; i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  if (schedules.calls.length === 0) {
    throw new Error("warm-up: scheduler module graph never loaded");
  }
}, 30_000);

async function flushImports(target = 1): Promise<void> {
  // Cached dynamic imports still take several macrotask rounds through
  // vite-node's pipeline; pump zero-length timer advances (never enough
  // to trip the 60s catch-up) alongside microtasks until all land.
  for (let i = 0; i < 200 && schedules.calls.length < target; i++) {
    await vi.advanceTimersByTimeAsync(0);
    await Promise.resolve();
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  schedules.calls.length = 0;
  lockCalls.calls.length = 0;
  logLines.lines.length = 0;
  svc.optOut.mockClear();
  svc.giving.mockClear();
  svc.collateral.mockClear();
  svc.push.mockClear();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("owner_optout_deadlines — boot at 08:07 still runs the same day", () => {
  // 2026-12-12T08:07Z — the December outage shape: a restart inside the
  // deadline hour, after the 08:00 slot.
  const BOOT_0807 = Date.UTC(2026, 11, 12, 8, 7);

  it("pins the scheduled leg to tomorrow 08:00 (~23h53m out)", async () => {
    clockCtl.nowMs = BOOT_0807;
    startOwnerOptOutDeadlinesJob();
    await flushImports();
    const s = schedules.calls.find((c) => c.name === "owner_optout_deadlines");
    expect(s).toBeDefined();
    expect(s!.intervalMs).toBe(DAY_MS);
    expect(s!.initialDelayMs).toBe(DAY_MS - 7 * 60_000);
  });

  it("the 60s boot catch-up produces the same-day run the pin cannot", async () => {
    clockCtl.nowMs = BOOT_0807;
    startOwnerOptOutDeadlinesJob();
    await flushImports();
    expect(svc.optOut).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(svc.optOut).toHaveBeenCalledTimes(1);
    const ranAt = svc.optOut.mock.calls[0][0];
    expect(ranAt.getUTCDate()).toBe(12);
    expect(ranAt.getUTCHours()).toBe(8);
    expect(lockCalls.calls).toEqual([{ name: "owner_optout_deadlines", ttl: 30 * 60 }]);
  });

  it("the pre-cure tick+gate shape fires a full day late from the same boot (the defect, arithmetically)", () => {
    // Old shape: hourly trackInterval from boot, body gated on
    // getUTCHours() === 8. Ticks land at :07 past each hour, so the
    // first tick inside hour 8 is the NEXT day's — and every restart
    // re-rolled the phase, which is how the job went dark for ~4 days.
    const tickHours: number[] = [];
    for (let k = 1; k <= 24; k++) {
      tickHours.push(new Date(BOOT_0807 + k * HOUR_MS).getUTCHours());
    }
    expect(tickHours.indexOf(8)).toBe(23);
  });
});

describe("giving_monthly — daily pin, day-2 gate outside the lock, no catch-up", () => {
  it("pins to 07:00 UTC daily and runs the body only on day 2", async () => {
    clockCtl.nowMs = Date.UTC(2026, 11, 2, 8, 0); // day 2, after the slot
    startGivingMonthlyJob();
    await flushImports();
    const s = schedules.calls.find((c) => c.name === "giving_monthly");
    expect(s).toBeDefined();
    expect(s!.intervalMs).toBe(DAY_MS);
    expect(s!.initialDelayMs).toBe(DAY_MS - HOUR_MS); // tomorrow 07:00

    await s!.run();
    expect(svc.giving).toHaveBeenCalledTimes(1);
    expect(lockCalls.calls).toEqual([{ name: "giving_monthly", ttl: 30 * 60 }]);

    // Day 3: the chain still ticks, but the gate keeps the body — and
    // the lock, and therefore the health row — out of it entirely.
    clockCtl.nowMs = Date.UTC(2026, 11, 3, 7, 0);
    await s!.run();
    expect(svc.giving).toHaveBeenCalledTimes(1);
    expect(lockCalls.calls).toHaveLength(1);
  });

  it("has NO boot catch-up (a re-run while awaiting_founder would double-card)", async () => {
    clockCtl.nowMs = Date.UTC(2026, 11, 2, 6, 0); // day 2, before the slot
    startGivingMonthlyJob();
    await flushImports();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(svc.giving).not.toHaveBeenCalled();
  });
});

describe("collateral_watch — pinned to 09:00 UTC, no catch-up", () => {
  it("registers the pin with the pre-cure lock name and TTL, and does not run at boot", async () => {
    clockCtl.nowMs = Date.UTC(2026, 11, 12, 6, 0);
    startCollateralWatchJob();
    await flushImports();
    const s = schedules.calls.find((c) => c.name === "collateral_watch");
    expect(s).toBeDefined();
    expect(s!.intervalMs).toBe(DAY_MS);
    expect(s!.initialDelayMs).toBe(3 * HOUR_MS);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(svc.collateral).not.toHaveBeenCalled();

    await s!.run();
    expect(svc.collateral).toHaveBeenCalledTimes(1);
    expect(lockCalls.calls).toEqual([{ name: "collateral_watch", ttl: 50 * 60 }]);
  });
});

describe("redemption_push — sent while people are awake, no catch-up", () => {
  it("fires once a day, outside the default quiet hours in every state, winter and summer", async () => {
    for (const boot of [Date.UTC(2027, 0, 15, 3, 0), Date.UTC(2027, 6, 15, 3, 0)]) {
      schedules.calls.length = 0;
      clockCtl.nowMs = boot;
      startRedemptionPushJob();
      await flushImports();
      const s = schedules.calls.find((c) => c.name === "redemption_push")!;
      expect(s.intervalMs).toBe(DAY_MS);
      const sentAt = new Date(boot + (s.initialDelayMs ?? 0));
      // The alerts it reads are keyed to the UTC day the 03:15 refresh ran in.
      expect(sentAt.getUTCDate()).toBe(new Date(boot).getUTCDate());
      expect(sentAt.getUTCHours()).toBeGreaterThan(3);
      for (const zone of ["Pacific/Honolulu", "America/Anchorage", "America/Los_Angeles", "America/Phoenix", "America/Denver", "America/Chicago", "America/New_York"]) {
        expect(isQuietAt(quietWindow({ enabled: true })!, hourIn(zone, sentAt)), `${zone} at ${sentAt.toISOString()}`).toBe(false);
      }
    }
  });

  it("does not run at boot: a second run on the same day would buzz twice", async () => {
    clockCtl.nowMs = Date.UTC(2027, 0, 15, 19, 0);
    startRedemptionPushJob();
    await flushImports();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(svc.push).not.toHaveBeenCalled();
    await schedules.calls[0].run();
    expect(svc.push).toHaveBeenCalledTimes(1);
  });
});

describe("running_costs_check — once a day, in the US morning", () => {
  it("registers daily at 15:20 UTC, runs the check, and does not run at boot", async () => {
    clockCtl.nowMs = Date.UTC(2027, 0, 15, 3, 0);
    startRunningCostsCheckJob();
    await flushImports();
    const s = schedules.calls.find((c) => c.name === "running_costs_check")!;
    expect(s.intervalMs).toBe(DAY_MS);
    expect(new Date(clockCtl.nowMs + (s.initialDelayMs ?? 0)).toISOString()).toBe("2027-01-15T15:20:00.000Z");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(svc.costs).not.toHaveBeenCalled();
    expect(await s.run()).toBe(1);
    expect(svc.costs).toHaveBeenCalledTimes(1);
    expect(lockCalls.calls).toEqual([{ name: "running_costs_check", ttl: 600 }]);
  });
});

describe("startTrustWallClockJobs — the aggregator starts all of them", () => {
  it("invokes every starter (their registrations are pinned in the describes above)", () => {
    // Each starter logs its registration line synchronously on entry,
    // before its async scheduler import — so the lines are the
    // deterministic proof the aggregator wired them all. (Asserting
    // the three schedule registrations here would need three
    // concurrent dynamic imports of one module to settle under fake
    // timers, which vite-node's runner does not do reliably; the
    // per-starter describes above pin each registration, and
    // monolithSplitPreservesPopulation proves the whole chain is
    // reachable from runScheduledJobs in the real module graph.)
    clockCtl.nowMs = Date.UTC(2026, 11, 12, 5, 0);
    startTrustWallClockJobs();
    expect(logLines.lines.filter((l) => l.startsWith("Registering"))).toEqual([
      expect.stringContaining("owner opt-out deadlines"),
      expect.stringContaining("giving pledge"),
      expect.stringContaining("collateral watch"),
      expect.stringContaining("redemption deadline push"),
      expect.stringContaining("running-costs check"),
    ]);
  });
});
