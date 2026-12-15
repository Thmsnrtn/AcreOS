/**
 * Founder ruling 2026-12-15 (desk relay 7739980497, item 3): campaign sizing
 * refuses until its rates are measured.
 *
 * `POST /api/data-intel/campaign-sizing` sized a mailing (letters, expected
 * responses, cost) from two rates nothing has measured. DEFECT-0107 left both
 * as "still owed": a 0.6 default acceptance rate and a flat 4% response rate.
 * The door now refuses with 501 NOT_IMPLEMENTED (`Errors.notImplemented`, the
 * house shape for a route that cannot do what it names).
 *
 * It is NOT deleted. The route stays mounted, so it can return when its
 * numbers are real. The calculator behind it (`sizeCampaign`) hard-coded the
 * two assumed rates and had no other caller, so it is removed. Its inputs are deliberately not validated: every body gets
 * the same refusal, because polishing the inputs of an unmeasured calculator
 * would not make it true.
 */
import { describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

vi.mock("../../server/db", () => ({ db: {} }));

const { default: dataIntelRouter } = await import("../../server/routes-data-intelligence");

function app() {
  const a = express();
  a.use(express.json());
  a.use((req, _res, next) => {
    (req as express.Request & { organization: { id: number } }).organization = { id: 42 };
    next();
  });
  a.use("/api/data-intel", dataIntelRouter);
  return a;
}

const VALID = { county: "Mohave", state: "AZ", targetDealsPerMonth: 3 };
const SIZED_FIELDS = ["lettersNeeded", "responsesExpected", "dealsExpected", "estimatedCostDollars", "timelineWeeks", "scalingNotes"];

describe("POST /api/data-intel/campaign-sizing refuses until its rates are measured", () => {
  it("answers 501 NOT_IMPLEMENTED in the standard error shape for a complete request", async () => {
    const res = await request(app()).post("/api/data-intel/campaign-sizing").send(VALID);
    expect(res.status).toBe(501);
    expect(res.body.error).toBe("NOT_IMPLEMENTED");
    expect(res.body.statusCode).toBe(501);
    expect(Object.keys(res.body).sort()).toEqual(["error", "message", "statusCode"]);
  });

  it("returns no sized number", async () => {
    const res = await request(app()).post("/api/data-intel/campaign-sizing").send(VALID);
    for (const f of SIZED_FIELDS) expect(res.body, f).not.toHaveProperty(f);
  });

  it("has no calculator left to run on assumed rates", async () => {
    // sizeCampaign hard-coded the two unmeasured rates. With the door refusing
    // it had no caller, so it was deleted; a restored door must be built on
    // measured rates, not wired back to the assumed ones.
    const calc = await import("../../server/services/blindOfferCalculator");
    // Vacuity guard: the module was read, and its live exports are there.
    expect(typeof calc.calculateBlindOffer).toBe("function");
    expect(Object.keys(calc).filter((k) => /siz/i.test(k))).toEqual([]);
  });

  it("says what is missing, and states no rate of its own", async () => {
    const res = await request(app()).post("/api/data-intel/campaign-sizing").send(VALID);
    expect(res.body.message).toMatch(/response and acceptance rates are measured/);
    expect(res.body.message).not.toMatch(/\d\s*%|0\.\d|\b\d+ (?:of|in) \d+\b/);
  });

  it("refuses every body the same way and does not validate inputs", async () => {
    const a = app();
    const first = await request(a).post("/api/data-intel/campaign-sizing").send(VALID);
    for (const body of [{}, { county: "Mohave" }, { targetDealsPerMonth: "abc" }, { ...VALID, expectedAcceptanceRate: 0.9 }]) {
      const res = await request(a).post("/api/data-intel/campaign-sizing").send(body);
      expect(res.status, JSON.stringify(body)).toBe(501);
      expect(res.body, JSON.stringify(body)).toEqual(first.body);
    }
  });

  it("stays mounted: the door is refused, not deleted", async () => {
    const res = await request(app()).post("/api/data-intel/campaign-sizing").send(VALID);
    expect(res.status).not.toBe(404);
    const routes = (dataIntelRouter as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> }).stack
      .filter((l) => l.route)
      .map((l) => l.route!);
    expect(routes.some((r) => r.path === "/campaign-sizing" && r.methods.post)).toBe(true);
  });
});
