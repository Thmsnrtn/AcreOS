/**
 * The rehab's loan and its draws, through the real routes and database.
 *
 * Hunt 6, finding 6: no screen could record the lender, so nobody had used
 * these paths. A cleared loan amount was coerced to $0, a cleared date or
 * inspector was refused, and a funded date left the draw "planned", so Funded
 * and Daily interest ignored it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import rateLimit from "express-rate-limit";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("rehabLoanAndDraws.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_r: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_r: unknown, _s: unknown, next: () => void) => next() }));

const tag = `rl-${Math.random().toString(36).slice(2, 10)}`;
let org = 0;
let otherOrg = 0;
let rehabId = "";
let drawId = "";
let app: express.Express;

async function q<T = Record<string, unknown>>(text: string, ...vals: unknown[]): Promise<T[]> {
  const { pool } = await import("../../server/db");
  return (await pool.query(text, vals)).rows as T[];
}
const patchRehab = (body: object) => request(app).patch(`/api/rehabs/${rehabId}`).send(body);
const patchDraw = (body: object, as = org) => request(app).patch(`/api/draws/${drawId}`).set("x-org", String(as)).send(body);
const schedule = async () => (await request(app).get(`/api/rehabs/${rehabId}/draws`).expect(200)).body;
const draw = async () => (await schedule()).draws[0];

describe.runIf(realDbAvailable)("a rehab's loan and draws", () => {
  beforeAll(async () => {
    const { registerRehabRoutes } = await import("../../server/routes-rehabs");
    const { registerConstructionDrawRoutes } = await import("../../server/routes-construction-draws");
    org = (await q<{ id: number }>("INSERT INTO organizations (name, slug, owner_id) VALUES ($1, $1, $1) RETURNING id", tag))[0].id;
    otherOrg = (await q<{ id: number }>("INSERT INTO organizations (name, slug, owner_id) VALUES ($1, $1, $1) RETURNING id", `${tag}-b`))[0].id;
    const p = (await q<{ id: number }>("INSERT INTO properties (organization_id, apn, county, state, size_acres, status) VALUES ($1, $2, 'X', 'MA', '1', 'owned') RETURNING id", org, tag))[0].id;
    rehabId = (await q<{ id: string }>("INSERT INTO rehabs (organization_id, property_id, name, status) VALUES ($1, $2, 'R', 'framing') RETURNING id", org, p))[0].id;
    app = express();
    app.use(express.json());
    app.use(rateLimit({ windowMs: 60_000, limit: 10_000 }));
    app.use((req, _res, next) => {
      const id = Number(req.headers["x-org"] ?? org);
      Object.assign(req, { organization: { id }, organizationId: id, user: { id: `${tag}-u` } });
      next();
    });
    registerRehabRoutes(app);
    registerConstructionDrawRoutes(app);
  });

  beforeEach(async () => {
    await q("DELETE FROM construction_draws WHERE rehab_id = $1", rehabId);
    await q("UPDATE rehabs SET lender_name = 'Hard Money Co', lender_loan_cents = 18000000, lender_rate_bps = 1150 WHERE id = $1", rehabId);
    drawId = (await q<{ id: string }>("INSERT INTO construction_draws (organization_id, rehab_id, sequence, label, pct_of_loan, amount_cents, status) VALUES ($1, $2, 1, 'Draw 1', 0.25, 4500000, 'planned') RETURNING id", org, rehabId))[0].id;
  });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (org) await pool.query("DELETE FROM organizations WHERE id = ANY($1)", [[org, otherOrg]]);
    await pool.end();
  });

  it("a cleared lender, loan and rate are stored as not recorded, never $0, and nothing is worked out from them", async () => {
    await patchDraw({ status: "funded" }).expect(200);
    await patchRehab({ lenderName: null, lenderLoanCents: null, lenderRateBps: null }).expect(200);
    expect(await q("SELECT name, lender_name, lender_loan_cents, lender_rate_bps FROM rehabs WHERE id = $1", rehabId)).toEqual([
      { name: "R", lender_name: null, lender_loan_cents: null, lender_rate_bps: null },
    ]);
    const { rehab, summary } = await schedule();
    expect(rehab).toMatchObject({ lenderName: null, lenderLoanCents: null, lenderRateBps: null });
    expect(summary).toMatchObject({ fundedCents: 4_500_000, remainingCents: null, dailyInterestCents: null });
  });

  it("a 0% loan has $0 of daily interest, which is not the same as no rate", async () => {
    await patchDraw({ status: "funded" }).expect(200);
    await patchRehab({ lenderRateBps: 0 }).expect(200);
    expect((await schedule()).summary.dailyInterestCents).toBe(0);
  });

  it("a funded date makes the draw count in Funded and Daily interest", async () => {
    const res = await patchDraw({ fundedAt: "2026-11-02" }).expect(200);
    expect(res.body.draw).toMatchObject({ status: "funded", fundedAt: "2026-11-02" });
    // $45,000 at 11.5% over 365 days is $14.18 a day.
    expect((await schedule()).summary).toMatchObject({ fundedCents: 4_500_000, remainingCents: 13_500_000, dailyInterestCents: 1418 });
  });

  it("clearing the funded date takes the draw back to the furthest step still recorded", async () => {
    await patchDraw({ fundedAt: "2026-11-02" }).expect(200);
    await patchDraw({ fundedAt: null }).expect(200);
    expect(await draw()).toMatchObject({ status: "planned", fundedAt: null });

    await patchDraw({ requestedAt: "2026-10-20", fundedAt: "2026-11-02" }).expect(200);
    await patchDraw({ fundedAt: null }).expect(200);
    expect(await draw()).toMatchObject({ status: "requested" });

    await patchDraw({ inspectionAt: "2026-10-28", fundedAt: "2026-11-02" }).expect(200);
    await patchDraw({ fundedAt: null }).expect(200);
    expect(await draw()).toMatchObject({ status: "inspected", inspectionAt: "2026-10-28" });
    expect((await schedule()).summary.fundedCents).toBe(0);
  });

  it("a draw marked funded with no date stays funded when the empty date is sent again", async () => {
    await patchDraw({ status: "funded" }).expect(200);
    await patchDraw({ fundedAt: null }).expect(200);
    expect(await draw()).toMatchObject({ status: "funded", fundedAt: null });
  });

  it("moving the status off funded clears the funded date; other edits leave both alone", async () => {
    await patchDraw({ fundedAt: "2026-11-02" }).expect(200);
    await patchDraw({ notes: "wire received" }).expect(200);
    expect(await draw()).toMatchObject({ status: "funded", fundedAt: "2026-11-02" });
    await patchDraw({ status: "rejected" }).expect(200);
    expect(await draw()).toMatchObject({ status: "rejected", fundedAt: null });
  });

  it("the inspection date and inspector can be cleared", async () => {
    await patchDraw({ inspectionAt: "2026-10-28", inspectorName: "Ana" }).expect(200);
    await patchDraw({ inspectionAt: null }).expect(200);
    await patchDraw({ inspectorName: null }).expect(200);
    expect(await draw()).toMatchObject({ inspectionAt: null, inspectorName: null, status: "planned" });
  });

  it("a funded date that hasn't come is refused in words, and so is text that isn't a date", async () => {
    const ahead = await patchDraw({ fundedAt: "2999-01-01" });
    expect([ahead.status, ahead.body.message]).toEqual([400, "That funded date hasn't come yet. Enter it once the lender has sent the money."]);
    const added = await request(app).post(`/api/rehabs/${rehabId}/draws`).send({ label: "X", pctOfLoan: 0.1, amountCents: 100, fundedAt: "2999-01-01" });
    expect(added.status).toBe(400);
    expect((await patchDraw({ fundedAt: "soon" })).status).toBe(422);
    expect(await draw()).toMatchObject({ status: "planned", fundedAt: null });
  });

  it("a draw added with a funded date is funded", async () => {
    const res = await request(app).post(`/api/rehabs/${rehabId}/draws`).send({ label: "Framing", pctOfLoan: 0.1, amountCents: 1_800_000, fundedAt: "2026-11-02" });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.draw).toMatchObject({ sequence: 2, status: "funded" });
  });

  it("another organization cannot change the draw", async () => {
    await patchDraw({ fundedAt: "2026-11-02" }, otherOrg).expect(404);
    expect(await draw()).toMatchObject({ status: "planned", fundedAt: null });
  });
});
