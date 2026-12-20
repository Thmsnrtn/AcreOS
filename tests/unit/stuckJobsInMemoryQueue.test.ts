/**
 * Without Redis there is one process and the in-memory map is the whole queue,
 * so `findStuckJobs` reads it directly and reports where the answer came from.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.hoisted(() => {
  delete process.env.REDIS_URL;
});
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
type Row = { id: string; type: string; status: string; payload: Record<string, unknown>; processingStartedAt?: Date };
const jobs = (jobQueueService as unknown as { jobs: Map<string, Row> }).jobs;

function put(id: string, orgId: unknown, status: string, minutesAgo: number | undefined, type = "email") {
  jobs.set(id, {
    id,
    type,
    status,
    payload: { organizationId: orgId },
    processingStartedAt: minutesAgo === undefined ? undefined : new Date(Date.now() - minutesAgo * MIN),
  });
}

beforeEach(() => jobs.clear());

describe("findStuckJobs on the single-process queue", () => {
  it("finds only this org's jobs processing longer than the threshold", async () => {
    put("a", 7, "processing", 45);
    put("b", 7, "processing", 5);
    put("c", 8, "processing", 45);
    put("d", 7, "pending", 45);
    put("e", 7, "processing", undefined);

    const r = await jobQueueService.findStuckJobs(7, 30 * MIN);

    expect(r).toMatchObject({ readOk: true, source: "single_process_queue" });
    expect(r.jobs).toHaveLength(1);
  });

  it("applies the type filter", async () => {
    put("a", 7, "processing", 45, "email");
    put("b", 7, "processing", 45, "payment_sync");

    const r = await jobQueueService.findStuckJobs(7, 30 * MIN, "sync");

    expect(r.jobs.map((j) => j.type)).toEqual(["payment_sync"]);
  });
});
