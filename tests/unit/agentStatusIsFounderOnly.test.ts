/**
 * GET /api/agents/status returns agent_runs: AcreOS's own background jobs, with
 * their last error text and no org column. Its only reader is the founder's
 * agent console, but any signed-in customer could read it (staging walk,
 * finding 8, 2026-12-21). Real route registration, real requireFounder.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";

const FOUNDER_ID = "user_founder_agent_status";
const getAgentStatuses = vi.hoisted(() => vi.fn(async () => [{ agentName: "digest_service", lastError: "internal" }]));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/storage", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/storage")>();
  return { ...real, storage: { getAgentStatuses } };
});
vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: (req: Request, _res: Response, next: NextFunction) => {
      const id = req.header("x-test-user")!;
      Object.assign(req, { user: { id, clerkUserId: id, email: `${id}@example.test` } });
      next();
    },
  };
});
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: Request, _res: Response, next: NextFunction) => {
    Object.assign(req, { organization: { id: 4242 }, organizationId: 4242 });
    next();
  },
}));

import { registerAIRoutes } from "../../server/routes-ai";

describe("GET /api/agents/status", () => {
  const app = express();
  registerAIRoutes(app);
  const as = (id: string) => request(app).get("/api/agents/status").set("x-test-user", id);
  beforeEach(() => {
    getAgentStatuses.mockClear();
    process.env.FOUNDER_USER_IDS = FOUNDER_ID;
  });

  it("refuses a customer before reading anything", async () => {
    const res = await as("user_customer_agent_status");
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).toBeLessThan(500);
    expect(JSON.stringify(res.body)).not.toContain("digest_service");
    expect(getAgentStatuses).not.toHaveBeenCalled();
  });

  it("still answers the founder", async () => {
    const res = await as(FOUNDER_ID);
    expect(res.status).toBe(200);
    expect(res.body[0].agentName).toBe("digest_service");
  });
});
