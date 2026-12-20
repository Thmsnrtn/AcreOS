/**
 * Looking for stuck background jobs reads EVERY running job of the org, not
 * just the ones this process happened to start.
 *
 * The defect: the support `unlock_stuck_jobs` tool asked
 * `jobQueueService.getJobsByStatus("processing")`, which under BullMQ reads
 * only the process-local job cache. A job another process (the worker machine)
 * took, or one started before a restart, was invisible, so the tool could tell
 * a customer "No background jobs are stuck" while their job sat in BullMQ's
 * active set for an hour.
 *
 * These tests drive the REAL BullMQ-mode service against a fake BullMQ whose
 * active set is shared state, exactly like Redis: jobs are put there without
 * ever passing through this process's cache. They pin:
 *   - the org's long-running jobs in BullMQ's active set are found;
 *   - another org's running jobs are never reported (tenant isolation);
 *   - a job running for less than the threshold is not stuck;
 *   - the type filter holds ("sync" is the payment sync job);
 *   - a failed read says so (readOk false) instead of an empty list.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  // USE_BULLMQ is decided at module load, so this must precede the import.
  process.env.REDIS_URL = "redis://fake-for-tests:6379";

  type FakeActiveJob = {
    id: string;
    name: string;
    data: Record<string, unknown>;
    processedOn?: number;
  };
  const state = {
    active: [] as FakeActiveJob[],
    getActiveThrows: false,
  };
  const getActive = vi.fn(async (start: number, end: number) => {
    if (state.getActiveThrows) throw new Error("redis unreachable");
    return state.active.slice(start, end + 1);
  });
  const QueueCtor = vi.fn();
  class Queue {
    getActive = getActive;
    getFailed = vi.fn(async () => []);
    add = vi.fn(async () => ({ id: "new" }));
    obliterate = vi.fn(async () => undefined);
    close = vi.fn(async () => undefined);
    constructor(...args: unknown[]) {
      QueueCtor(...args);
    }
  }
  class Worker {
    on = vi.fn();
    close = vi.fn(async () => undefined);
  }
  class IORedis {
    quit = vi.fn(async () => undefined);
  }
  return { state, getActive, QueueCtor, Queue, Worker, IORedis };
});

vi.mock("bullmq", () => ({ Queue: h.Queue, Worker: h.Worker }));
vi.mock("ioredis", () => ({ default: h.IORedis }));
vi.mock("../../server/db", () => ({
  db: {
    insert: vi.fn(() => ({ values: () => ({ returning: async () => [{ id: 1 }] }) })),
    update: vi.fn(() => ({ set: () => ({ where: async () => undefined }) })),
    select: vi.fn(() => ({ from: () => ({ where: async () => [] }) })),
  },
}));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/utils/log", () => ({ log: vi.fn() }));

import { jobQueueService } from "../../server/services/jobQueue";

const MIN = 60_000;
let seq = 0;
function runningInBull(orgId: unknown, minutesAgo: number | undefined, type = "email") {
  seq++;
  const job = {
    id: `bull-${seq}`,
    name: type,
    data: { _jobId: `ours-${seq}`, type, payload: { organizationId: orgId } },
    processedOn: minutesAgo === undefined ? undefined : Date.now() - minutesAgo * MIN,
  };
  h.state.active.push(job);
  return job;
}

beforeAll(async () => {
  // The real service initialises asynchronously; wait until the BullMQ-mode
  // instance exists so the proxy no longer serves the in-memory shim.
  await vi.waitFor(() => expect(h.QueueCtor).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 0));
});

beforeEach(() => {
  h.state.active = [];
  h.state.getActiveThrows = false;
  h.getActive.mockClear();
});

describe("findStuckJobs under BullMQ reads BullMQ's own active set", () => {
  it("finds the org's long-running job that another process started (never in this cache)", async () => {
    runningInBull(7, 45);

    const r = await jobQueueService.findStuckJobs(7, 30 * MIN);

    expect(h.getActive).toHaveBeenCalled();
    expect(r.readOk).toBe(true);
    expect(r.source).toBe("bullmq_active_set");
    expect(r.jobs).toHaveLength(1);
    expect(r.jobs[0].type).toBe("email");
    expect(r.jobs[0].startedAt).toBeInstanceOf(Date);
  });

  it("never reports another org's running jobs", async () => {
    runningInBull(7, 45);
    runningInBull(8, 45);
    runningInBull("8", 45);
    runningInBull(undefined, 45);

    const r = await jobQueueService.findStuckJobs(7, 30 * MIN);

    expect(r.jobs).toHaveLength(1);
  });

  it("a job running for less than the threshold, or with no start time, is not stuck", async () => {
    runningInBull(7, 5);
    runningInBull(7, undefined);

    const r = await jobQueueService.findStuckJobs(7, 30 * MIN);

    expect(r.readOk).toBe(true);
    expect(r.jobs).toEqual([]);
  });

  it("filters by type, and 'sync' means the payment sync job", async () => {
    runningInBull(7, 45, "email");
    runningInBull(7, 45, "payment_sync");
    runningInBull(7, 45, "webhook");

    expect((await jobQueueService.findStuckJobs(7, 30 * MIN, "email")).jobs.map((j) => j.type)).toEqual(["email"]);
    expect((await jobQueueService.findStuckJobs(7, 30 * MIN, "sync")).jobs.map((j) => j.type)).toEqual([
      "payment_sync",
    ]);
    expect((await jobQueueService.findStuckJobs(7, 30 * MIN, "all")).jobs).toHaveLength(3);
  });

  it("reads past the first page of the active set", async () => {
    for (let i = 0; i < 250; i++) runningInBull(9, 1);
    runningInBull(7, 45);

    const r = await jobQueueService.findStuckJobs(7, 30 * MIN);

    expect(r.jobs).toHaveLength(1);
    expect(h.getActive.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("a failed read is readOk false, never an empty all-clear", async () => {
    runningInBull(7, 45);
    h.state.getActiveThrows = true;

    const r = await jobQueueService.findStuckJobs(7, 30 * MIN);

    expect(r.readOk).toBe(false);
    expect(r.jobs).toEqual([]);
  });

  it("refuses a missing org instead of reading everyone's jobs", async () => {
    runningInBull(7, 45);

    const r = await jobQueueService.findStuckJobs(0, 30 * MIN);

    expect(r.readOk).toBe(false);
    expect(h.getActive).not.toHaveBeenCalled();
  });
});
