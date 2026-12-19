/**
 * Retrying failed background jobs sees EVERY failed job of the org, not just
 * the ones this process happened to run.
 *
 * The defect: under BullMQ, `jobQueueService.retryFailedJobs` scanned only the
 * process-local job cache. A job that failed in another process (the worker
 * machine) or before a restart was invisible, so the support
 * `retry_failed_jobs` remedy told a customer "No failed jobs found to retry"
 * while their failed jobs sat in BullMQ's failed set.
 *
 * These tests drive the REAL BullMQ-mode service against a fake BullMQ whose
 * failed set is shared state, exactly like Redis: jobs are put there without
 * ever passing through this process's cache. They pin four properties:
 *   - the org's failed jobs in BullMQ's set are retried (the semantic fix);
 *   - another org's failed jobs are never touched (tenant isolation);
 *   - the return value counts jobs actually re-queued, not jobs found;
 *   - a job known to both the cache and the set is retried once, not twice.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  // USE_BULLMQ is decided at module load, so this must precede the import.
  process.env.REDIS_URL = "redis://fake-for-tests:6379";

  type FakeBullJob = {
    id: string;
    name: string;
    data: Record<string, unknown>;
    retry: ReturnType<typeof vi.fn>;
  };
  const state = {
    failed: [] as FakeBullJob[],
    getFailedThrows: false,
    addRejects: false,
  };
  const getFailed = vi.fn(async (start: number, end: number) => {
    if (state.getFailedThrows) throw new Error("redis unreachable");
    return state.failed.slice(start, end + 1);
  });
  const add = vi.fn(async (_name: string, _data: unknown, _opts: unknown) => {
    if (state.addRejects) throw new Error("redis write refused");
    return { id: "new" };
  });
  const QueueCtor = vi.fn();
  class Queue {
    getFailed = getFailed;
    add = add;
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
  return { state, getFailed, add, QueueCtor, Queue, Worker, IORedis };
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

let seq = 0;
function failedInBull(orgId: unknown, type = "email", opts: { retryRejects?: boolean } = {}) {
  seq++;
  const job = {
    id: `bull-${seq}`,
    name: type,
    data: {
      _jobId: `ours-${seq}`,
      type,
      payload: { organizationId: orgId },
      status: "pending",
      attempts: 0,
      maxAttempts: 3,
    } as Record<string, unknown>,
    retry: vi.fn(async () => {
      if (opts.retryRejects) throw new Error("job is locked");
    }),
  };
  h.state.failed.push(job);
  return job;
}

beforeAll(async () => {
  // The real service initialises asynchronously; wait until the BullMQ-mode
  // instance exists so the proxy no longer serves the in-memory shim.
  await vi.waitFor(() => expect(h.QueueCtor).toHaveBeenCalled());
  await new Promise((r) => setTimeout(r, 0));
});

beforeEach(() => {
  h.state.failed = [];
  h.state.getFailedThrows = false;
  h.state.addRejects = false;
  h.getFailed.mockClear();
  h.add.mockClear();
});

describe("retryFailedJobs under BullMQ reads BullMQ's own failed set", () => {
  it("retries the org's jobs that failed in another process (never in this cache)", async () => {
    const a = failedInBull(7);
    const b = failedInBull(7, "webhook");

    const n = await jobQueueService.retryFailedJobs("all", 7, 10);

    expect(n).toBe(2);
    expect(a.retry).toHaveBeenCalledTimes(1);
    expect(b.retry).toHaveBeenCalledTimes(1);
    // A support retry is a fresh start, not the dregs of the old attempt budget.
    expect(a.retry).toHaveBeenCalledWith("failed", expect.objectContaining({ resetAttemptsMade: true }));
  });

  it("never touches another org's failed jobs", async () => {
    const mine = failedInBull(7);
    const theirs = failedInBull(8);
    const theirsAsString = failedInBull("8");
    const orgless = failedInBull(undefined);

    const n = await jobQueueService.retryFailedJobs("all", 7, 10);

    expect(n).toBe(1);
    expect(mine.retry).toHaveBeenCalledTimes(1);
    for (const j of [theirs, theirsAsString, orgless]) expect(j.retry).not.toHaveBeenCalled();
  });

  it("does not read the shared failed set at all without a named org", async () => {
    const someone = failedInBull(7);

    const n = await jobQueueService.retryFailedJobs("all", undefined, 10);

    expect(n).toBe(0);
    expect(someone.retry).not.toHaveBeenCalled();
  });

  it("honours the job type filter", async () => {
    const email = failedInBull(7, "email");
    const webhook = failedInBull(7, "webhook");

    const n = await jobQueueService.retryFailedJobs("email", 7, 10);

    expect(n).toBe(1);
    expect(email.retry).toHaveBeenCalledTimes(1);
    expect(webhook.retry).not.toHaveBeenCalled();
  });

  it("caps at maxRetries", async () => {
    const jobs = [failedInBull(7), failedInBull(7), failedInBull(7)];

    const n = await jobQueueService.retryFailedJobs("all", 7, 2);

    expect(n).toBe(2);
    expect(jobs.filter((j) => j.retry.mock.calls.length > 0)).toHaveLength(2);
  });

  it("reads past the first page of the failed set", async () => {
    for (let i = 0; i < 250; i++) failedInBull(8);
    const deep = failedInBull(7);

    const n = await jobQueueService.retryFailedJobs("all", 7, 10);

    expect(n).toBe(1);
    expect(deep.retry).toHaveBeenCalledTimes(1);
  });

  it("counts only jobs actually re-queued", async () => {
    const ok = failedInBull(7);
    const locked = failedInBull(7, "email", { retryRejects: true });

    const n = await jobQueueService.retryFailedJobs("all", 7, 10);

    expect(locked.retry).toHaveBeenCalledTimes(1);
    expect(ok.retry).toHaveBeenCalledTimes(1);
    expect(n).toBe(1);
  });

  it("retries a job known to both this cache and the failed set exactly once", async () => {
    const job = jobQueueService.addJob("email", { organizationId: 7 });
    await new Promise((r) => setTimeout(r, 0));
    h.add.mockClear();
    job.status = "failed"; // the worker marked it failed in this process…
    const twin = failedInBull(7); // …and BullMQ holds it in the failed set
    twin.data._jobId = job.id;

    const n = await jobQueueService.retryFailedJobs("email", 7, 10);

    expect(n).toBe(1);
    expect(twin.retry).toHaveBeenCalledTimes(1);
    expect(h.add).not.toHaveBeenCalled();
    expect(jobQueueService.getJobStatus(job.id)?.status).toBe("pending");
  });

  it("still re-queues a cache-only failed job, and does not count a refused re-queue", async () => {
    const job = jobQueueService.addJob("email", { organizationId: 7 });
    await new Promise((r) => setTimeout(r, 0));
    h.add.mockClear();
    job.status = "failed";

    h.state.addRejects = true;
    expect(await jobQueueService.retryFailedJobs("email", 7, 10)).toBe(0);
    expect(jobQueueService.getJobStatus(job.id)?.status).toBe("failed");

    h.state.addRejects = false;
    expect(await jobQueueService.retryFailedJobs("email", 7, 10)).toBe(1);
    expect(h.add).toHaveBeenCalledTimes(2);
    expect(jobQueueService.getJobStatus(job.id)?.status).toBe("pending");
  });

  it("an unreadable failed set does not throw; it falls back to what this process knows", async () => {
    h.state.getFailedThrows = true;
    failedInBull(7);

    await expect(jobQueueService.retryFailedJobs("all", 7, 10)).resolves.toBe(0);
  });
});
