/**
 * Census slice 27 — the cash-flow routes answer a refusal by class, a bad
 * input before the service, and a fault as a 500.
 *
 * Measured on main 804abc17a before the change:
 *   - POST /forecast passed the raw body to the service and caught every
 *     throw that was not a cross-tenant refusal as `Errors.badRequest(res,
 *     err.message)`: a database fault was a 400 in the driver's words, and an
 *     org with nothing to forecast was a 400 for a state, not a bad request.
 *   - `periodMonths: "abc"` or `-3` reached the service and came back as a
 *     200 forecast projecting no months at all.
 *   - `refuse()` answered every CashFlowNotInOrgError as "Note not found", so
 *     a forecast id from another org read "Note".
 *   - GET /portfolio/timeline answered `months=abc` with an empty timeline (a
 *     200 reporting no income); GET /forecast/actual-vs-projected answered
 *     `periodMonths=abc` with a 500 from an invalid cutoff date.
 *
 * Auth and the service are faked; the router and the refusal classes are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import {
  CashFlowNotInOrgError,
  CashFlowNothingToForecastError,
  NOTHING_TO_FORECAST_COPY,
} from "../../server/services/cashFlowRefusals";

const SENTINEL = "SENTINEL-c27f";
const LEAK = new RegExp(`${SENTINEL}|Failed query|not found in this organization|Invalid time value`, "i");

const h = vi.hoisted(() => ({
  fault: null as unknown,
  calls: [] as { method: string; args: unknown[] }[],
}));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/services/cashFlowForecaster", async () => {
  // The service re-exports its refusals; the fake does too, so a route that
  // imports them from the service gets the same classes.
  const refusals = await import("../../server/services/cashFlowRefusals");
  const record =
    (method: string, ok: unknown) =>
    async (...args: unknown[]) => {
      h.calls.push({ method, args });
      if (h.fault) throw h.fault;
      return ok;
    };
  return {
    ...refusals,
    cashFlowForecasterService: {
      generateForecast: record("generateForecast", { id: 7 }),
      getPortfolioCashFlowSummary: record("getPortfolioCashFlowSummary", {}),
      flagHighRiskNotes: record("flagHighRiskNotes", []),
      analyzePaymentHealth: record("analyzePaymentHealth", {}),
      calculatePaymentRiskScore: record("calculatePaymentRiskScore", 10),
      identifyRiskFactors: record("identifyRiskFactors", []),
      generateInsights: record("generateInsights", []),
      getPortfolioTimeline: record("getPortfolioTimeline", [{ month: "2027-01" }]),
      compareActualVsProjected: record("compareActualVsProjected", {}),
    },
  };
});

import router from "../../server/routes-cash-flow";

const ORG = 42;
const app = express();
app.use(express.json());
app.use((req, _res, next) => {
  (req as unknown as { organization: { id: number } }).organization = { id: ORG };
  next();
});
app.use("/api/cash-flow", router);

// Errors.internal quotes the fault outside production; the customer reads
// the production answer.
const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.calls = [];
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

const forecast = (body: unknown) => request(app).post("/api/cash-flow/forecast").send(body as object);

describe("POST /forecast", () => {
  it("the page's own body forecasts the org, with the body's fields only", async () => {
    const res = await forecast({ periodMonths: 12 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ forecast: { id: 7 } });
    expect(h.calls).toEqual([{ method: "generateForecast", args: [ORG, { periodMonths: 12 }] }]);
  });

  it("an empty body defaults to 12 months", async () => {
    const res = await forecast({});
    expect(res.status).toBe(200);
    expect(h.calls[0].args).toEqual([ORG, { periodMonths: 12 }]);
  });

  it("a server field in the body never reaches the service", async () => {
    const res = await forecast({ periodMonths: 6, organizationId: 999 });
    expect(res.status).toBe(200);
    expect(h.calls[0].args).toEqual([ORG, { periodMonths: 6 }]);
  });

  it.each([
    ["a non-number period", { periodMonths: "abc" }],
    ["a negative period", { periodMonths: -3 }],
    ["a zero period", { periodMonths: 0 }],
    ["a fractional period", { periodMonths: 1.5 }],
    ["an unbounded period", { periodMonths: 100000 }],
    ["a non-integer note id", { noteId: "7; drop" }],
    ["a negative property id", { propertyId: -1 }],
  ])("%s is a 422 and the service is never called", async (_label, body) => {
    const res = await forecast(body);
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("VALIDATION_FAILED");
    expect(h.calls).toHaveLength(0);
  });

  it.each([
    ["Note", 7],
    ["Property", 9],
  ] as const)("a %s from another org is a 404 naming that record", async (what, id) => {
    h.fault = new CashFlowNotInOrgError(what, id);
    const res = await forecast({ [what === "Note" ? "noteId" : "propertyId"]: id });
    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(new RegExp(`find that ${what}\\b`));
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("an org with nothing to forecast is a 422 in fixed copy with a code", async () => {
    // The copy is the route's, not the error's text: a refusal whose message
    // was changed in flight must still read the fixed sentence.
    const refusal = new CashFlowNothingToForecastError();
    refusal.message = `tampered ${SENTINEL}`;
    h.fault = refusal;
    const res = await forecast({ periodMonths: 12 });
    expect(res.status).toBe(422);
    expect(res.body.error).toBe("UNPROCESSABLE");
    expect(res.body.message).toBe(NOTHING_TO_FORECAST_COPY);
    expect(res.body.details).toEqual({ code: "nothing_to_forecast" });
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it.each([
    ["a database fault", () => new Error(`Failed query: insert into "cash_flow_forecasts" ${SENTINEL}`)],
    ["a plain error that reads like the old refusal", () => new Error(`No active notes or owned properties ${SENTINEL}`)],
    ["a thrown string", () => `boom ${SENTINEL}`],
  ])("%s is a 500 that never quotes the fault", async (_label, make) => {
    h.fault = make();
    const res = await forecast({ periodMonths: 12 });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});

describe("refuse() names the record it refused", () => {
  it("a forecast from another org reads Forecast, not Note", async () => {
    h.fault = new CashFlowNotInOrgError("Forecast", 3);
    const res = await request(app).get("/api/cash-flow/forecast/3/insights");
    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/find that Forecast\b/);
    expect(res.body.message).not.toMatch(/Note/);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });

  it("a note from another org still reads Note", async () => {
    h.fault = new CashFlowNotInOrgError("Note", 5);
    const res = await request(app).get("/api/cash-flow/notes/5/health");
    expect(res.status).toBe(404);
    expect(res.body.message).toMatch(/find that Note\b/);
  });

  it("a fault on a refuse() route is a 500 that never quotes it", async () => {
    h.fault = new Error(`Failed query: select ${SENTINEL}`);
    const res = await request(app).get("/api/cash-flow/portfolio/summary");
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(LEAK);
  });
});

describe("GET /portfolio/timeline", () => {
  it("defaults to 24 months for the org", async () => {
    const res = await request(app).get("/api/cash-flow/portfolio/timeline");
    expect(res.status).toBe(200);
    expect(h.calls).toEqual([{ method: "getPortfolioTimeline", args: [ORG, 24] }]);
  });

  it("passes a valid months through", async () => {
    await request(app).get("/api/cash-flow/portfolio/timeline?months=36");
    expect(h.calls[0].args).toEqual([ORG, 36]);
  });

  it.each(["abc", "-2", "0", "37", "1.5", ""])("months=%s is a 422 and the service is never called", async (m) => {
    const res = await request(app).get(`/api/cash-flow/portfolio/timeline?months=${m}`);
    expect(res.status).toBe(422);
    expect(h.calls).toHaveLength(0);
  });
});

describe("GET /forecast/actual-vs-projected", () => {
  it("defaults to 6 months for the org", async () => {
    const res = await request(app).get("/api/cash-flow/forecast/actual-vs-projected");
    expect(res.status).toBe(200);
    expect(h.calls).toEqual([{ method: "compareActualVsProjected", args: [ORG, 6] }]);
  });

  it("the page's own query passes through", async () => {
    await request(app).get("/api/cash-flow/forecast/actual-vs-projected?periodMonths=6");
    expect(h.calls[0].args).toEqual([ORG, 6]);
  });

  it.each(["abc", "-1", "0", "61"])("periodMonths=%s is a 422 and the service is never called", async (m) => {
    const res = await request(app).get(`/api/cash-flow/forecast/actual-vs-projected?periodMonths=${m}`);
    expect(res.status).toBe(422);
    expect(h.calls).toHaveLength(0);
  });
});
