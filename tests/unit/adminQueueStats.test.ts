/**
 * GET /api/admin/queues: each list holds the jobs of its own state. The five
 * answers were unpacked in the wrong order, so delayed jobs were reported as
 * failed ones and the real failures were dropped.
 */
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (orig) => ({
  ...(await orig<object>()),
  isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => { req.user = { id: "f1", email: "founder@test.invalid" }; n(); },
}));
vi.mock("../../server/services/founder", async (orig) => ({ ...(await orig<object>()), isFounderIdentity: () => true }));
vi.mock("ioredis", () => ({ default: class { async quit() {} } }));
vi.mock("bullmq", () => ({
  Queue: class {
    async getJobCounts() { return {}; }
    async getJobs([state]: string[]) {
      return [{ id: state, name: state, data: {}, failedReason: state === "failed" ? "card declined" : undefined, opts: { delay: state === "delayed" ? 5000 : undefined } }];
    }
    async close() {}
  },
}));

const before = process.env.REDIS_URL;
beforeEach(() => { process.env.REDIS_URL = "redis://test.invalid:6379"; });
afterEach(() => {
  if (before === undefined) delete process.env.REDIS_URL;
  else process.env.REDIS_URL = before;
});

it("each list holds the jobs of its own state", async () => {
  const { registerAdminRoutes } = await import("../../server/routes-admin");
  const app = express();
  registerAdminRoutes(app);
  const res = await request(app).get("/api/admin/queues");
  expect(res.status, res.text).toBe(200);
  const [q] = res.body.queues;
  expect(q.recentWaiting.map((j: { id: string }) => j.id)).toEqual(["waiting"]);
  expect(q.recentActive.map((j: { id: string }) => j.id)).toEqual(["active"]);
  expect(q.recentFailed).toEqual([{ id: "failed", name: "failed", failedReason: "card declined" }]);
  expect(q.recentDelayed).toEqual([{ id: "delayed", name: "delayed", delay: 5000 }]);
}, 60_000);
