/**
 * `POST /api/notifications/test` is founder-only — proven by behaviour, not
 * by reading the source.
 *
 * The route lives under the `/api/notifications` mount, which routes.ts keeps
 * customer-reachable (isAuthenticated + getOrCreateOrg, no founder gate), and
 * it dispatches into the founder's notification path. Its doc comment said
 * "founder only"; nothing enforced it. G-1 internal review (2026-12-08).
 *
 * `founderRouteGuardCoverage.test.ts` could not see it: that gate's population
 * is `/api/founder/*`, and this path is not in it. This test therefore
 * mounts the REAL registration function and the REAL `requireFounder`, signs
 * in as a customer and then as the founder, and reads what reaches the
 * dispatcher. It mutates nothing it governs: drop the guard from the route
 * and the customer case dispatches and goes red.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const FOUNDER_ID = "user_founder_test_f2";
const CUSTOMER_ID = "user_customer_test_f2";

const dispatch = vi.fn(async () => {});

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// The route file imports db and websocket at module level; this test reaches
// neither, so both are inert.
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/websocket", () => ({ wsServer: { broadcast: vi.fn() } }));

vi.mock("../../server/services/notificationDispatcher", () => ({
  notificationDispatcher: { dispatch },
}));

// Authentication is replaced by a header-driven stand-in; requireFounder is
// the real one, so the founder decision under test is production code.
vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: (req: any, res: any, next: any) => {
      const id = req.header("x-test-user");
      if (!id) return res.status(401).json({ error: "Unauthorized" });
      req.user = { id, clerkUserId: id, email: `${id}@example.test` };
      next();
    },
  };
});

vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _res: any, next: any) => {
    req.organization = { id: 4242 };
    next();
  },
}));

import { registerSovereignIntegrationRoutes } from "../../server/routes-sovereign-integration";

function app() {
  const a = express();
  a.use(express.json());
  registerSovereignIntegrationRoutes(a);
  return a;
}

const FORGED = { eventType: "agent:escalation", priority: 1, message: "forged" };

describe("POST /api/notifications/test — founder gate (G-1 F2)", () => {
  beforeEach(() => {
    dispatch.mockClear();
    process.env.FOUNDER_USER_IDS = FOUNDER_ID;
  });

  it("refuses a signed-in customer and dispatches nothing", async () => {
    const res = await request(app())
      .post("/api/notifications/test")
      .set("x-test-user", CUSTOMER_ID)
      .send(FORGED);
    expect(res.status).toBe(404);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("refuses an anonymous caller and dispatches nothing", async () => {
    const res = await request(app()).post("/api/notifications/test").send(FORGED);
    expect(res.status).toBe(401);
    expect(dispatch).not.toHaveBeenCalled();
  });

  // Vacuity floor: the refusals above mean something only if the same route,
  // mounted the same way, does dispatch for the founder.
  it("lets the founder through and dispatches exactly once", async () => {
    const res = await request(app())
      .post("/api/notifications/test")
      .set("x-test-user", FOUNDER_ID)
      .send(FORGED);
    expect(res.status).toBe(200);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ eventType: "agent:escalation", channel: "system:test", orgId: 4242 }),
    );
  });
});
