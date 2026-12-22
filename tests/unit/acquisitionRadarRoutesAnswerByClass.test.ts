/**
 * The acquisition-radar routes (Land) answer by class: a malformed id is a
 * 400 with fixed copy, an id no row of the org carries is a 404, and a fault
 * is a 500 that never carries the fault's own text.
 *
 * Measured on main 8941be850 before the change:
 *   - PUT /api/radar/config/:id, POST /api/radar/score and
 *     PATCH /api/radar/opportunities/:id/status answered EVERY caught error
 *     as `sendError(res, 400, "BAD_REQUEST", error.message)`. The radar
 *     service refuses nothing on purpose, so every one of those was a fault
 *     (a dropped connection, a failed query), sent to the caller in the
 *     driver's words and labelled the caller's mistake.
 *   - PUT /config/:id answered 200 `{}` (config: undefined) when no config of
 *     the org had that id: a save reported for a row that was never written.
 *   - PATCH /opportunities/:id/status answered `{ success: true }` when no
 *     opportunity of the org had that id: a status change reported that
 *     never happened.
 *   - Both ids went through parseInt, so "abc" reached the query as NaN (and
 *     surfaced as the raw-text 400) and "12abc" silently became 12.
 *   - A missing or non-text status reached the UPDATE.
 *
 * The router runs for real; the radar service is faked so each branch is
 * driven exactly.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const SENTINEL = "SENTINEL-radar-ar1";
const LEAK = new RegExp(`${SENTINEL}|Failed query|update .* set`, "i");

const h = vi.hoisted(() => ({
  updateConfig: vi.fn(),
  updateOpportunityStatus: vi.fn(),
  getTopOpportunities: vi.fn(),
  getOrCreateConfig: vi.fn(),
  scoreParcel: vi.fn(),
  saveOpportunityScore: vi.fn(),
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/services/acquisitionRadar", () => ({
  acquisitionRadar: {
    updateConfig: h.updateConfig,
    updateOpportunityStatus: h.updateOpportunityStatus,
    getTopOpportunities: h.getTopOpportunities,
    getOrCreateConfig: h.getOrCreateConfig,
    scoreParcel: h.scoreParcel,
    saveOpportunityScore: h.saveOpportunityScore,
  },
}));

import { RADAR_OPPORTUNITY_STATUSES } from "../../shared/schema";
import radarRouter from "../../server/routes-acquisition-radar";

function dbFault(): Error {
  return Object.assign(
    new Error(`Failed query: update "opportunity_scores" set "status" = $1 ${SENTINEL}`),
    { cause: { code: "57P01" } },
  );
}
function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as unknown as { organization: unknown }).organization = { id: 42 };
    next();
  });
  a.use("/api/radar", radarRouter);
  return a;
}
function expectNoLeak(res: request.Response) {
  expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  expect(res.text).not.toMatch(LEAK);
}

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  for (const fn of Object.values(h)) fn.mockReset();
  // Errors.internal echoes the fault's text outside production; the leak
  // checks are about what a production caller sees.
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

describe("PUT /api/radar/config/:id", () => {
  it.each(["abc", "0", "12abc", "-3", "1.5"])("a malformed id (%s) is a 400 and no query runs", async (id) => {
    const res = await request(app()).put(`/api/radar/config/${id}`).send({ isEnabled: false });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("The radar config id must be a positive whole number.");
    expect(h.updateConfig).not.toHaveBeenCalled();
  });

  it("an id no config of this org carries is a 404, not a 200 with nothing in it", async () => {
    h.updateConfig.mockResolvedValue(undefined);
    const res = await request(app()).put("/api/radar/config/7").send({ isEnabled: false });
    expect(res.status).toBe(404);
    expect(res.body.config).toBeUndefined();
  });

  it("a fault is a 500 with fixed copy, never the fault's text as a 400", async () => {
    h.updateConfig.mockRejectedValue(dbFault());
    const res = await request(app()).put("/api/radar/config/7").send({ isEnabled: false });
    expect(res.status).toBe(500);
    expectNoLeak(res);
  });

  it("a saved config answers 200 with the row, and the body cannot carry the id or tenant key", async () => {
    const row = { id: 7, organizationId: 42, isEnabled: false };
    h.updateConfig.mockResolvedValue(row);
    const res = await request(app())
      .put("/api/radar/config/7")
      .send({ isEnabled: false, id: 99, organizationId: 1 });
    expect(res.status).toBe(200);
    expect(res.body.config).toEqual(row);
    expect(h.updateConfig).toHaveBeenCalledTimes(1);
    const [orgId, configId, updates] = h.updateConfig.mock.calls[0];
    expect(orgId).toBe(42);
    expect(configId).toBe(7);
    expect(updates).toEqual({ isEnabled: false });
  });
});

describe("POST /api/radar/score", () => {
  it("a fault while scoring is a 500 that does not carry the fault's text", async () => {
    h.getOrCreateConfig.mockResolvedValue({ id: 3 });
    h.scoreParcel.mockRejectedValue(dbFault());
    const res = await request(app()).post("/api/radar/score").send({ apn: "A-1" });
    expect(res.status).toBe(500);
    expectNoLeak(res);
    expect(h.saveOpportunityScore).not.toHaveBeenCalled();
  });

  it("a fault while saving the score is a 500 too", async () => {
    h.getOrCreateConfig.mockResolvedValue({ id: 3 });
    h.scoreParcel.mockResolvedValue({ score: 71 });
    h.saveOpportunityScore.mockRejectedValue(dbFault());
    const res = await request(app()).post("/api/radar/score").send({ apn: "A-1" });
    expect(res.status).toBe(500);
    expectNoLeak(res);
  });

  it("a scored and saved parcel answers 200 with the result", async () => {
    h.getOrCreateConfig.mockResolvedValue({ id: 3 });
    h.scoreParcel.mockResolvedValue({ score: 71 });
    h.saveOpportunityScore.mockResolvedValue({ id: 5 });
    const res = await request(app()).post("/api/radar/score").send({ apn: "A-1" });
    expect(res.status).toBe(200);
    expect(res.body.result).toEqual({ score: 71 });
    expect(h.saveOpportunityScore.mock.calls[0][0]).toBe(42);
  });
});

describe("PATCH /api/radar/opportunities/:id/status", () => {
  it.each(["abc", "0", "12abc"])("a malformed id (%s) is a 400 and no query runs", async (id) => {
    const res = await request(app()).patch(`/api/radar/opportunities/${id}/status`).send({ status: "contacted" });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("The opportunity id must be a positive whole number.");
    expect(h.updateOpportunityStatus).not.toHaveBeenCalled();
  });

  it.each([{}, { status: "" }, { status: "   " }, { status: 4 }, { status: null }])(
    "a missing or non-text status (%j) is a 400 and no query runs",
    async (body) => {
      const res = await request(app()).patch("/api/radar/opportunities/9/status").send(body);
      expect(res.status).toBe(400);
      expect(res.body.message).toBe("Send the opportunity's new status.");
      expect(h.updateOpportunityStatus).not.toHaveBeenCalled();
    },
  );

  it("review notes that are not text are a 400", async () => {
    const res = await request(app())
      .patch("/api/radar/opportunities/9/status")
      .send({ status: "contacted", reviewNotes: { x: 1 } });
    expect(res.status).toBe(400);
    expect(h.updateOpportunityStatus).not.toHaveBeenCalled();
  });

  it("an id no opportunity of this org carries is a 404, not { success: true }", async () => {
    h.updateOpportunityStatus.mockResolvedValue(null);
    const res = await request(app()).patch("/api/radar/opportunities/9/status").send({ status: "contacted" });
    expect(res.status).toBe(404);
    expect(res.body.success).not.toBe(true);
  });

  it("a fault is a 500 that does not carry the fault's text", async () => {
    h.updateOpportunityStatus.mockRejectedValue(dbFault());
    const res = await request(app()).patch("/api/radar/opportunities/9/status").send({ status: "contacted" });
    expect(res.status).toBe(500);
    expectNoLeak(res);
  });

  it("a changed status answers success with the row, scoped to the org", async () => {
    const row = { id: 9, organizationId: 42, status: "contacted" };
    h.updateOpportunityStatus.mockResolvedValue(row);
    const res = await request(app())
      .patch("/api/radar/opportunities/9/status")
      .send({ status: " contacted ", reviewNotes: "called owner" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, opportunity: row });
    expect(h.updateOpportunityStatus).toHaveBeenCalledWith(9, 42, "contacted", "called owner");
  });
});

// (2026-12-22) The status was any text. The alert job reads "new", so one saved
// as "New" or "to call" left alerts and every filter without a word.
describe("an opportunity's status comes from one list", () => {
  const CHOICES = "The status must be one of: new, reviewed, contacted, in_progress, acquired, passed, expired.";

  it.each(["New", "to call", "in progress", "toString", "pursued"])("saving %j is a 400 that names the choices", async (status) => {
    const res = await request(app()).patch("/api/radar/opportunities/9/status").send({ status });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(CHOICES);
    expect(h.updateOpportunityStatus).not.toHaveBeenCalled();
  });

  it("every status on the list can be saved and filtered on", async () => {
    h.updateOpportunityStatus.mockResolvedValue({ id: 9 });
    h.getTopOpportunities.mockResolvedValue([]);
    expect(RADAR_OPPORTUNITY_STATUSES).toContain("new");
    for (const status of RADAR_OPPORTUNITY_STATUSES) {
      expect((await request(app()).patch("/api/radar/opportunities/9/status").send({ status })).status).toBe(200);
      expect(h.updateOpportunityStatus.mock.calls.at(-1)![2]).toBe(status);
      expect((await request(app()).get("/api/radar/opportunities").query({ status })).status).toBe(200);
      expect(h.getTopOpportunities.mock.calls.at(-1)![1].status).toBe(status);
    }
  });

  it.each(["status=New", "status=new&status=passed"])("filtering on ?%s is refused, not answered with an empty list", async (query) => {
    const res = await request(app()).get(`/api/radar/opportunities?${query}`);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(CHOICES);
    expect(h.getTopOpportunities).not.toHaveBeenCalled();
  });

  it("no status filter lists them all", async () => {
    h.getTopOpportunities.mockResolvedValue([]);
    for (const path of ["/api/radar/opportunities", "/api/radar/opportunities?status="]) {
      expect((await request(app()).get(path)).status).toBe(200);
      expect(h.getTopOpportunities.mock.calls.at(-1)![1].status).toBeUndefined();
    }
  });
});
