/**
 * POST /api/assistant/execute carries out an action only when the customer's
 * plan includes it (2026-12-31). The real route, plan tables and intent rules
 * run here; the agent that would do the work is a stand-in.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const h = vi.hoisted(() => ({
  org: {} as Record<string, unknown>,
  execute: vi.fn(async () => ({ success: true })),
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (orig) => ({
  ...(await orig<typeof import("../../server/auth")>()),
  isAuthenticated: (req: object, _res: unknown, next: () => void) => {
    Object.assign(req, { user: { id: "user_plan_check" } });
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: object, _res: unknown, next: () => void) => {
    Object.assign(req, { organization: { id: 7, ...h.org }, organizationId: 7 });
    next();
  },
}));
vi.mock("../../server/services/core-agents", () => ({ executeAgentTask: h.execute }));

import { registerAIRoutes } from "../../server/routes-ai";

const EMAIL = "Email the seller about the parcel"; // Starter and up
const DIGEST = "Give me a weekly digest"; // Pro and up
const FLOOD = "Is this parcel in a flood zone?"; // every plan
const inAWeek = () => new Date(Date.now() + 7 * 86_400_000);

describe("POST /api/assistant/execute", () => {
  const app = express();
  app.use(express.json());
  registerAIRoutes(app);
  const ask = (org: Record<string, unknown>, message: string) => {
    h.org = org;
    return request(app).post("/api/assistant/execute").send({ message });
  };
  beforeEach(() => h.execute.mockClear());

  it.each([
    ["free", EMAIL, "Starter"],
    ["free", DIGEST, "Pro"],
    ["starter", DIGEST, "Pro"],
  ])("on %s, '%s' is refused, names the plan it needs, and nothing runs", async (subscriptionTier, message, needs) => {
    const res = await ask({ subscriptionTier }, message);
    expect(res.status).toBe(403);
    expect(res.body.message).toContain(`requires ${needs} tier`);
    expect(h.execute).not.toHaveBeenCalled();
  });

  it.each([
    ["starter", { subscriptionTier: "starter" }, EMAIL, "compose_email"],
    ["pro", { subscriptionTier: "pro" }, DIGEST, "run_digest"],
    ["a free account on its trial", { subscriptionTier: "free", trialEndsAt: inAWeek() }, EMAIL, "compose_email"],
    ["free", { subscriptionTier: "free" }, FLOOD, "lookup_environmental"],
  ])("on %s, an action the plan includes runs", async (_plan, org, message, action) => {
    const res = await ask(org, message);
    expect(res.status, res.text).toBe(200);
    expect(h.execute).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ action }));
  });
});
