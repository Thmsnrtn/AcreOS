/**
 * A scheduled prompt runs at the time it was set for, where it was set
 * (2026-12-31). Resuming a paused one ran it within a minute, because its old
 * due time was kept, and a changed schedule was counted in New York time.
 * The run itself is in taskRunnerPromptBranch.test.ts. Real route, real sums.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";

const h = vi.hoisted(() => ({ task: {} as Record<string, unknown>, saved: [] as Array<Record<string, unknown>> }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/storage", async (orig) => ({
  ...(await orig<typeof import("../../server/storage")>()),
  storage: {
    getScheduledTaskByOrg: async (orgId: number, id: number) => (orgId === 7 && id === h.task.id ? h.task : undefined),
    updateScheduledTask: async (_id: number, updates: Record<string, unknown>) => { h.saved.push(updates); return {}; },
  },
}));
vi.mock("../../server/auth", async (orig) => ({
  ...(await orig<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Request, _res: Response, next: NextFunction) => { Object.assign(req, { user: { id: "u1" } }); next(); },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: Request, _res: Response, next: NextFunction) => { Object.assign(req, { organization: { id: 7, timezone: "America/New_York" }, organizationId: 7 }); next(); },
}));

import { registerAIRoutes } from "../../server/routes-ai";
import { setSimulatedClockOffset } from "../../server/utils/clock";

const app = express();
app.use(express.json());
registerAIRoutes(app);
const change = async (body: Record<string, unknown>) => {
  const res = await request(app).patch("/api/ai/scheduled-tasks/42").send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  expect(h.saved).toHaveLength(1);
  return h.saved[0];
};

beforeEach(() => {
  h.saved.length = 0;
  h.task = {
    id: 42, organizationId: 7, type: "pax_prompt", status: "paused", schedule: "daily_8am",
    config: { prompt: "p", userId: "u1", timezone: "America/Los_Angeles" }, nextRunAt: new Date("2026-01-01T16:00:00Z"),
  };
  // Monday 5 January 2026, noon in Los Angeles.
  setSimulatedClockOffset(new Date("2026-01-05T20:00:00Z").getTime() - Date.now());
});
afterEach(() => setSimulatedClockOffset(0));

describe("a scheduled prompt", () => {
  it("resumed after its time has passed, waits for the next 8 AM where it was set", async () => {
    const saved = await change({ isActive: true });
    expect(saved.status).toBe("active");
    expect((saved.nextRunAt as Date).toISOString()).toBe("2026-01-06T16:00:00.000Z");
  });

  it("pausing, or saying active to one that is, leaves its next time alone", async () => {
    expect(await change({ isActive: false })).toEqual({ status: "paused" });
    h.saved.length = 0;
    h.task.status = "active";
    expect(await change({ isActive: true })).toEqual({ status: "active" });
  });

  it("a new schedule is counted in the zone saved with it, not New York's", async () => {
    const saved = await change({ schedule: "daily_6pm" });
    expect((saved.nextRunAt as Date).toISOString()).toBe("2026-01-06T02:00:00.000Z");
    expect(saved).not.toHaveProperty("config");
  });

  it.each(["Mars/Olympus", "Chicago", ""])("a zone the clock doesn't know (%j) is refused in words, on a change and on a new prompt", async (timezone) => {
    const changed = await request(app).patch("/api/ai/scheduled-tasks/42").send({ timezone });
    const made = await request(app).post("/api/ai/scheduled-tasks").send({ name: "Morning", prompt: "p", schedule: "daily_8am", timezone });
    for (const res of [changed, made]) {
      expect(res.status, JSON.stringify(res.body)).toBe(422);
      expect(JSON.stringify(res.body)).toContain("Choose a time zone such as America/Chicago");
    }
    expect(h.saved).toHaveLength(0);
  });

  it("a computer set to UTC can schedule one", async () => {
    expect((await change({ timezone: "UTC" })).config).toMatchObject({ timezone: "UTC" });
  });

  it("a new zone is saved with the rest of the prompt, and moves the next time", async () => {
    const saved = await change({ timezone: "America/Denver" });
    expect(saved.config).toEqual({ prompt: "p", userId: "u1", timezone: "America/Denver" });
    expect((saved.nextRunAt as Date).toISOString()).toBe("2026-01-06T15:00:00.000Z");
  });
});
