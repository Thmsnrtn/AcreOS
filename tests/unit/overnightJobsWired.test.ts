/**
 * overnightJobsWired.test.ts — the autonomous deal machine actually runs.
 *
 * `autonomousDealMachine` existed for months as a BullMQ worker nothing
 * booted (production's worker process boots runScheduledJobs(), fly.toml →
 * server/worker.ts), while a scheduler comment claimed deal scoring ran.
 * "Built but unwired" is this repo's commonest defect, so wiring is pinned two
 * ways (founder decision 2026-12-07, "wire them up"):
 *
 *   1. POPULATION — the registration is reached from the scheduler's real
 *      entry. `schedulerPopulation()` parses `runScheduledJobs()` and follows
 *      every call into server/jobs/*; the engine's job lock must be in the
 *      registrations it reaches, and the tick must reach the engine's run
 *      function. Delete the start call (or its import) and this goes red.
 *   2. BEHAVIOUR — the tick, driven by the clock, calls the engine exactly
 *      when due (from 01:00 UTC, once per UTC day), and a failed run reaches
 *      withJobLock as a failure, so job health shows it.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { schedulerPopulation } from "../helpers/monolithPopulation";

const h = vi.hoisted(() => ({
  now: new Date("2026-12-07T01:30:00Z"),
  ranToday: false,
  dealRuns: [] as string[],
  runThrows: false,
  lockFailures: [] as string[],
  briefings: 0,
  ticks: [] as Array<() => void>,
  locks: [] as string[],
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/utils/clock", () => ({ clock: { now: () => h.now, nowMs: () => h.now.getTime() } }));
// The starters register their tick through trackInterval under withJobLock;
// the test captures the registered callback and runs it, so the tick under
// test is the one the scheduler would actually fire.
vi.mock("../../server/utils/jobRuntime", () => ({
  trackInterval: (fn: () => void) => void h.ticks.push(fn),
  withJobLock: async (name: string, _ttl: number, fn: () => Promise<void>) => {
    h.locks.push(name);
    try {
      await fn();
    } catch (err) {
      h.lockFailures.push(name);
      throw err;
    }
  },
  jobLog: vi.fn(),
}));
vi.mock("../../server/db", () => {
  const chain: Record<string, unknown> = {};
  for (const m of ["from", "where"]) chain[m] = () => chain;
  chain.limit = async () => (h.ranToday ? [{ id: 1 }] : []);
  return { db: { select: () => chain } };
});
vi.mock("../../server/jobs/autonomousDealMachine", () => ({
  runAutonomousDealMachineOnce: async (t: { source: string }) => {
    if (h.runThrows) throw new Error("run failed");
    h.dealRuns.push(t.source);
  },
  sendEnhancedMorningBriefings: async () => {
    h.briefings++;
    return { sent: 0, failed: 0 };
  },
}));

/** Register via the real starter, then fire its tick and let it settle. */
async function fire(starter: "startAutonomousDealMachineJob") {
  const mod = await import("../../server/jobs/overnightJobs");
  h.ticks = [];
  mod[starter]();
  expect(h.ticks, `${starter} registered no interval`).toHaveLength(1);
  h.ticks[0]();
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => {
  h.ranToday = false;
  h.locks = [];
  h.dealRuns = [];
  h.runThrows = false;
  h.lockFailures = [];
  h.briefings = 0;
});

describe("population: runScheduledJobs() reaches the deal machine", () => {
  const pop = schedulerPopulation();

  it("reads a real population (vacuity floor)", () => {
    expect(pop.registrations.length).toBeGreaterThan(300);
    expect(pop.files).toContain("server/jobs/overnightJobs.ts");
  });

  it.each([
    ["autonomous_deal_machine", "startAutonomousDealMachineJob", "autonomousDealMachineTick", "runAutonomousDealMachineOnce"],
  ])("%s: its lock is registered, and the tick reaches the engine", (lock, starter, tick, engine) => {
    expect(pop.functions, `${starter} is not called from runScheduledJobs()`).toContain(starter);
    expect(pop.functions, `${tick} is not reached`).toContain(tick);
    expect(
      pop.registrations.filter((r) => r.includes(`name=${lock} `)).length,
      `no registration for the ${lock} lock is reachable`,
    ).toBeGreaterThan(0);
    expect(pop.functions, `${engine} is not reached from the scheduler`).toContain(engine);
  });

  it("no BullMQ copy of the engine survives (nothing boots a Worker)", async () => {
    const { readFileSync } = await import("fs");
    const { resolve } = await import("path");
    const { REPO_ROOT } = await import("../helpers/monolithPopulation");
    for (const f of ["server/jobs/autonomousDealMachine.ts"]) {
      expect(readFileSync(resolve(REPO_ROOT, f), "utf8"), f).not.toMatch(/from\s+["']bullmq["']/);
    }
  });
});

describe("behaviour: each tick runs its engine once per UTC day, when due", () => {
  it("deal machine: runs at 01:30 when nothing ran today", async () => {
    h.now = new Date("2026-12-07T01:30:00Z");
    await fire("startAutonomousDealMachineJob");
    expect(h.dealRuns).toEqual(["scheduler"]);
    expect(h.locks).toEqual(["autonomous_deal_machine"]);
  });

  it("deal machine: does not run again once today's row exists", async () => {
    h.now = new Date("2026-12-07T05:00:00Z");
    h.ranToday = true;
    await fire("startAutonomousDealMachineJob");
    expect(h.dealRuns).toEqual([]);
  });

  it("deal machine: not before 01:00 UTC", async () => {
    h.now = new Date("2026-12-07T00:30:00Z");
    await fire("startAutonomousDealMachineJob");
    expect(h.dealRuns).toEqual([]);
  });

  // 2027-01-01: was "at 13 UTC" only, so a worker restarted across that hour
  // skipped the day. Each tick of the morning asks again; that an account still
  // gets one email a day is pinned in summaryEmails.realdb.test.ts.
  it.each([
    ["12:59", 0],
    ["13:10", 1],
    ["15:59", 1],
    ["16:00", 0],
  ])("deal machine: the tick at %s UTC asks for the briefings %i time(s)", async (time, asked) => {
    h.now = new Date(`2026-12-07T${time}:00Z`);
    h.ranToday = true;
    await fire("startAutonomousDealMachineJob");
    expect(h.briefings).toBe(asked);
    expect(h.dealRuns).toEqual([]);
  });

  it("a failed run reaches withJobLock as a failure (job health shows it)", async () => {
    h.now = new Date("2026-12-07T02:00:00Z");
    h.runThrows = true;
    await fire("startAutonomousDealMachineJob");
    expect(h.lockFailures).toEqual(["autonomous_deal_machine"]);
  });
});
