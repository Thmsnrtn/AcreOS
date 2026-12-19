/**
 * Fix-and-Flip support drill set (bar item `fix_and_flip (e)`), against a REAL
 * database built from this repo (the rehabVarianceRoutes / rehabExitRealized
 * realdb pattern). The rehab routes read and write through raw SQL and joins,
 * so a mock could not evaluate them; here every query runs for real.
 *
 *   Drill 1 — money: "my spend and my profit look wrong". Line spends roll up
 *     to the project total; realized economics at close count the purchase
 *     closing in the invested basis (FF-DEF-2) and are written once.
 *   Drill 2 — stuck: "my contractor's bid won't save, and the kitchen shows
 *     nothing committed". A partial bid saves (FF-DEF-1); applying the
 *     accepted bid is the act that sets committed; after the planning exit an
 *     estimate edit is refused naming change orders, and spend still moves.
 *   Drill 3 — "Pax told me X": the real support read get_rehab_detail_view
 *     answers from the same rows, refuses a name for an id and another
 *     account's project, and is on the resolver subset.
 *   Drill 4 — data-wrong: another account's project, line and realized facts
 *     are not reachable, and a malformed fact is refused with nothing written.
 *
 * Skipped where ACREOS_REAL_DATABASE_URL is unset (tests/helpers/realDb.ts);
 * the jobs that build a schema require it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import fs from "node:fs";
import path from "node:path";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("fixAndFlipSupportDrills.realdb.test.ts");

vi.hoisted(() => {
  process.env.ENCRYPTION_KEY ??= "0".repeat(64);
  process.env.FIELD_ENCRYPTION_KEY ??= "0".repeat(64);
});

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_r: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_r: unknown, _s: unknown, next: () => void) => next() }));

const tag = `ffd-${Math.random().toString(36).slice(2, 10)}`;
let orgA = 0;
let orgB = 0;
let propA = 0;
let propA2 = 0;
let propB = 0;
let gcA = "";
let rehabA = "";
let rehab2 = "";
let rehabB = "";
let lineB = "";
const lineA: Record<string, string> = {};
const line2: Record<string, string> = {};

// ── The walk's figures (docs/evidence/2026-12-01/fix-and-flip-journey-walk.md, Leg 5 and Leg 7) ──
const PURCHASE = 13_000_000;
const PURCHASE_CLOSING = 260_000;
const HEADER_BUDGET = 6_500_000;
const KITCHEN_SPENT = 900_000;
const FLOORING_SPENT = 650_000;
const REHAB_SPENT = KITCHEN_SPENT + FLOORING_SPENT; // 1_550_000
const HOLDING = 375_000;
const SALE = 28_900_000;
const SELLING = 2_023_000;
const CLOSING = "2026-12-01";
const SC_ARV = 29_500_000;
const SC_PROFIT = 6_125_000;
const NET = SALE - SELLING - PURCHASE - PURCHASE_CLOSING - REHAB_SPENT - HOLDING; // 11_692_000
const INVESTED = PURCHASE + PURCHASE_CLOSING + REHAB_SPENT + HOLDING; // 15_185_000

async function appFor(organizationId: number) {
  const { registerRehabRoutes } = await import("../../server/routes-rehabs");
  const { registerBidEstimateRoutes } = await import("../../server/routes-bid-estimates");
  const a = express();
  a.use(express.json());
  a.use((req: any, _res, next) => {
    req.organization = { id: organizationId };
    req.organizationId = organizationId;
    req.user = { id: `${tag}-user` };
    next();
  });
  registerRehabRoutes(a);
  registerBidEstimateRoutes(a);
  return a;
}
async function q<T = Record<string, any>>(text: string, ...vals: unknown[]): Promise<T[]> {
  const { pool } = await import("../../server/db");
  return (await pool.query(text, vals)).rows as T[];
}
const rehabRow = async (id: string) => (await q<{ j: string }>("SELECT row_to_json(r)::text AS j FROM rehabs r WHERE id = $1", id))[0].j;
const lineRows = async (id: string) =>
  (await q<{ j: string }>("SELECT row_to_json(l)::text AS j FROM rehab_line_items l WHERE rehab_id = $1 ORDER BY id", id)).map((r) => r.j);
const bidCount = async (id: string) => Number((await q<{ c: string }>("SELECT COUNT(*) AS c FROM bid_estimates WHERE rehab_id = $1", id))[0].c);
const fields = (body: any): string[] => (body?.details ?? body?.issues ?? []).map((i: any) => (i.path ?? []).join("."));

describe.runIf(realDbAvailable)("fix_and_flip (e) support drills — real database", () => {
  beforeAll(async () => {
    const [a] = await q<{ id: number }>("INSERT INTO organizations (name, slug, owner_id) VALUES ($1, $1, $2) RETURNING id", `${tag}-a`, `${tag}-oa`);
    const [b] = await q<{ id: number }>("INSERT INTO organizations (name, slug, owner_id) VALUES ($1, $1, $2) RETURNING id", `${tag}-b`, `${tag}-ob`);
    orgA = a.id;
    orgB = b.id;
    const prop = async (org: number, apn: string) =>
      (await q<{ id: number }>("INSERT INTO properties (organization_id, apn, county, state, size_acres, status) VALUES ($1, $2, 'Middlesex', 'MA', '0.2', 'owned') RETURNING id", org, apn))[0].id;
    propA = await prop(orgA, `${tag}-a1`);
    propA2 = await prop(orgA, `${tag}-a2`);
    propB = await prop(orgB, `${tag}-b`);
    gcA = (await q<{ id: string }>("INSERT INTO contractors (organization_id, name) VALUES ($1, 'FF-Drill GC') RETURNING id", orgA))[0].id;
    rehabB = (await q<{ id: string }>("INSERT INTO rehabs (organization_id, property_id, name, status) VALUES ($1, $2, 'FF-Drill other account', 'closed') RETURNING id", orgB, propB))[0].id;
    lineB = (await q<{ id: string }>("INSERT INTO rehab_line_items (organization_id, rehab_id, category, scope, budget_cents, spent_cents) VALUES ($1, $2, 'roof', 'Other roof', 100, 50) RETURNING id", orgB, rehabB))[0].id;
    // The frozen flip_mao analysis the realized grading compares against.
    await q(
      `INSERT INTO scenarios (organization_id, subject_type, subject_id, label, engine_id, engine_version, strategy_pack_id, inputs, assumptions, metrics)
       VALUES ($1, 'property', $2, 'Flip decision', 'flip_mao', 'flip-mao-1', 'fix_and_flip', $3::jsonb, '[]'::jsonb, $4::jsonb)`,
      orgA,
      propA,
      JSON.stringify({ arvCents: SC_ARV, holdMonths: 6 }),
      JSON.stringify([{ id: "profit", value: SC_PROFIT, unit: "cents" }, { id: "roi", value: 0.4, unit: "ratio" }]),
    );
  });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgA) await pool.query("DELETE FROM organizations WHERE id = ANY($1)", [[orgA, orgB]]);
    await pool.end();
  });

  // ── Drill 1 — money ──────────────────────────────────────────────────────
  it("drill 1a: line spends roll up to the project's spent total, and the dashboard reads the same figure", async () => {
    const app = await appFor(orgA);
    const created = await request(app).post("/api/rehabs").send({
      propertyId: propA, name: "FF-Drill Maple St", status: "planning", startedAt: "2026-09-01",
      purchasePriceCents: PURCHASE, purchaseClosingCents: PURCHASE_CLOSING, budgetTotalCents: HEADER_BUDGET,
      holdingCostMonthlyCents: 150_000, arvCents: SC_ARV,
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    rehabA = created.body.rehab.id;
    for (const [key, category, budget] of [["kitchen", "kitchen", 3_500_000], ["flooring", "flooring", 1_000_000], ["bath", "bathroom", 2_000_000]] as const) {
      const r = await request(app).post(`/api/rehabs/${rehabA}/line-items`).send({ category, scope: key, budgetCents: budget });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      lineA[key] = r.body.item.id;
    }
    await request(app).patch(`/api/rehabs/${rehabA}`).send({ status: "demo" }).expect(200);
    await request(app).patch(`/api/rehab-line-items/${lineA.kitchen}`).send({ spentCents: KITCHEN_SPENT }).expect(200);
    await request(app).patch(`/api/rehab-line-items/${lineA.flooring}`).send({ spentCents: FLOORING_SPENT }).expect(200);

    const [{ spent }] = await q<{ spent: string }>("SELECT spent_total_cents::text AS spent FROM rehabs WHERE id = $1", rehabA);
    expect(Number(spent)).toBe(REHAB_SPENT);
    const dash = await request(app).get("/api/flipper/dashboard").expect(200);
    const mine = dash.body.activeRehabs.find((r: any) => r.id === rehabA);
    expect(mine).toMatchObject({ budgetCents: HEADER_BUDGET, spentCents: REHAB_SPENT, spentPct: 24 });
  });

  it("drill 1b: a negative or fractional spend is refused naming spentCents, and nothing moves", async () => {
    const app = await appFor(orgA);
    const before = { rehab: await rehabRow(rehabA), lines: await lineRows(rehabA) };
    for (const spentCents of [-500, 12.5]) {
      const r = await request(app).patch(`/api/rehab-line-items/${lineA.kitchen}`).send({ spentCents });
      expect(r.status, JSON.stringify(r.body)).toBe(422);
      expect(JSON.stringify(r.body)).toContain("spentCents");
    }
    expect(await rehabRow(rehabA)).toBe(before.rehab);
    expect(await lineRows(rehabA)).toEqual(before.lines);
  });

  it("drill 1c: realized economics are refused before close, then graded at close with the purchase closing in the basis, once", async () => {
    const app = await appFor(orgA);
    const facts = { salePriceCents: SALE, sellingCostsCents: SELLING, closingDate: CLOSING };

    const early = await request(app).post(`/api/rehabs/${rehabA}/realized`).send(facts);
    expect(early.status, JSON.stringify(early.body)).toBe(400);
    expect(early.body.message).toMatch(/recorded at close/);
    const [{ at }] = await q<{ at: string | null }>("SELECT realized_recorded_at::text AS at FROM rehabs WHERE id = $1", rehabA);
    expect(at).toBeNull();

    await request(app).post(`/api/rehabs/${rehabA}/holding-entries`).send({ entryDate: "2026-11-01", category: "taxes", amountCents: HOLDING }).expect(200);
    await request(app).patch(`/api/rehabs/${rehabA}`).send({ status: "listed" }).expect(200);
    await request(app).patch(`/api/rehabs/${rehabA}`).send({ status: "closed" }).expect(200);

    const ok = await request(app).post(`/api/rehabs/${rehabA}/realized`).send(facts);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    const g = ok.body.realized.grading;
    expect(g.investedParts).toEqual({ purchaseCents: PURCHASE, purchaseClosingCents: PURCHASE_CLOSING, rehabSpentCents: REHAB_SPENT, holdingRecordedCents: HOLDING });
    expect(g.investedCents).toBe(INVESTED);
    expect(g.realizedNetCents).toBe(NET);
    expect(g.netMissing).toEqual([]);
    expect(g.realizedRoiRatio).toBeCloseTo(NET / INVESTED, 10);
    expect(g.deltas.netVsScenarioProfitCents).toBe(NET - SC_PROFIT); // +$55,670, the walk's like-for-like figure
    expect(g.deltas.saleVsArvCents).toBe(SALE - SC_ARV);

    const afterFirst = await rehabRow(rehabA);
    const again = await request(app).post(`/api/rehabs/${rehabA}/realized`).send({ ...facts, salePriceCents: 30_000_000 });
    expect(again.status).toBe(400);
    expect(again.body.message).toContain("$289,000");
    expect(again.body.message).toMatch(/recorded facts are not edited/);
    expect(await rehabRow(rehabA)).toBe(afterFirst);
  });

  // ── Drill 2 — stuck ──────────────────────────────────────────────────────
  it("drill 2a: a partial contractor bid saves, zero categories are dropped, and a bad amount is refused with nothing saved", async () => {
    const app = await appFor(orgA);
    const created = await request(app).post("/api/rehabs").send({ propertyId: propA2, name: "FF-Drill Oak Ave", status: "planning" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    rehab2 = created.body.rehab.id;
    for (const [key, category, budget] of [["kitchen", "kitchen", 1_500_000], ["flooring", "flooring", 700_000]] as const) {
      line2[key] = (await request(app).post(`/api/rehabs/${rehab2}/line-items`).send({ category, scope: key, budgetCents: budget }).expect(201)).body.item.id;
    }

    const bid = await request(app).post(`/api/rehabs/${rehab2}/bids`).send({
      contractorId: gcA, totalCents: 2_400_000, categoryBreakdown: { kitchen: 1_750_000, flooring: 650_000, roof: 0 },
    });
    expect(bid.status, JSON.stringify(bid.body)).toBe(201);
    expect(bid.body.bid.categoryBreakdown).toEqual({ kitchen: 1_750_000, flooring: 650_000 });
    line2.bid = bid.body.bid.id;

    const before = await bidCount(rehab2);
    for (const categoryBreakdown of [{ kitchen: "about 17k" }, { kitchen: -1 }]) {
      const bad = await request(app).post(`/api/rehabs/${rehab2}/bids`).send({ contractorId: gcA, totalCents: 100, categoryBreakdown });
      expect(bad.status, JSON.stringify(bad.body)).toBe(422);
      expect(JSON.stringify(bad.body)).toContain("categoryBreakdown");
    }
    expect(await bidCount(rehab2)).toBe(before);
  });

  it("drill 2b: accepting the bid writes nothing; applying it is the act that sets committed, and only once accepted", async () => {
    const app = await appFor(orgA);
    const before = await lineRows(rehab2);
    const early = await request(app).post(`/api/bids/${line2.bid}/apply-to-lines`).send({ categories: ["kitchen", "flooring"] });
    expect(early.status).toBe(400);
    expect(await lineRows(rehab2)).toEqual(before);

    await request(app).post(`/api/bids/${line2.bid}/accept`).expect(200);
    expect(await lineRows(rehab2)).toEqual(before);

    await request(app).post(`/api/bids/${line2.bid}/apply-to-lines`).send({ categories: ["kitchen", "flooring"] }).expect(200);
    const rows = await q<{ id: string; budget_cents: string; committed_cents: string }>(
      "SELECT id, budget_cents::text, committed_cents::text FROM rehab_line_items WHERE rehab_id = $1", rehab2,
    );
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(Number(byId[line2.kitchen].committed_cents)).toBe(1_750_000);
    expect(Number(byId[line2.flooring].committed_cents)).toBe(650_000);
    expect(Number(byId[line2.kitchen].budget_cents)).toBe(1_500_000); // the estimate is untouched
  });

  it("drill 2c: after the planning exit an estimate edit is refused naming change orders, spend still moves, and planning cannot be re-entered", async () => {
    const app = await appFor(orgA);
    await request(app).patch(`/api/rehabs/${rehab2}`).send({ status: "demo" }).expect(200);
    const before = await lineRows(rehab2);
    const edit = await request(app).patch(`/api/rehab-line-items/${line2.kitchen}`).send({ budgetCents: 1_900_000 });
    expect(edit.status).toBe(400);
    expect(edit.body.message).toMatch(/change order/);
    expect(await lineRows(rehab2)).toEqual(before);

    await request(app).patch(`/api/rehab-line-items/${line2.kitchen}`).send({ spentCents: 400_000 }).expect(200);
    const [{ spent }] = await q<{ spent: string }>("SELECT spent_total_cents::text AS spent FROM rehabs WHERE id = $1", rehab2);
    expect(Number(spent)).toBe(400_000);

    const back = await request(app).patch(`/api/rehabs/${rehab2}`).send({ status: "planning" });
    expect(back.status).toBe(400);
    expect(back.body.message).toMatch(/cannot go back/);
  });

  // ── Drill 3 — "Pax told me X" ───────────────────────────────────────────
  it("drill 3a: get_rehab_detail_view answers from the same rows: spent, the basis with the closing, and the realized net", async () => {
    const { executeSupportTool } = await import("../../server/ai/supportAgent");
    const r = await executeSupportTool("get_rehab_detail_view", { rehab_id: rehabA }, { id: orgA } as never, undefined, { userId: "u-ff" });
    expect(r.success, JSON.stringify(r)).toBe(true);
    const d = r.data as any;
    expect(d.coverage).toMatch(/reads ONE rehab project in THIS account/);
    expect(d.coverage).toMatch(/not costs paid outside AcreOS and never recorded/);
    expect(d.totals).toMatchObject({ budgetCents: 6_500_000, spentCents: REHAB_SPENT, varianceCents: REHAB_SPENT - 6_500_000 });
    expect(d.rehab).toMatchObject({ id: rehabA, status: "closed", purchaseClosingCents: PURCHASE_CLOSING, spentTotalCents: REHAB_SPENT });
    expect(d.realized.facts).toMatchObject({ salePriceCents: SALE, sellingCostsCents: SELLING, closingDate: CLOSING });
    expect(d.realized.grading.investedParts.purchaseClosingCents).toBe(PURCHASE_CLOSING);
    expect(d.realized.grading.realizedNetCents).toBe(NET);
    expect(d.realized.grading.deltas.netVsScenarioProfitCents).toBe(NET - SC_PROFIT);
    expect(d.holdingEntriesTotalCents).toBe(HOLDING);
  });

  it("drill 3b: a project name is refused as an id, another account's project is not found, and the read is on the resolver subset", async () => {
    const { executeSupportTool } = await import("../../server/ai/supportAgent");
    const named = await executeSupportTool("get_rehab_detail_view", { rehab_id: "FF-Drill Maple St" }, { id: orgA } as never, undefined, { userId: "u-ff" });
    expect(named.success).toBe(false);
    expect((named as any).refusal.what).toBe("That is not a rehab project id");
    const other = await executeSupportTool("get_rehab_detail_view", { rehab_id: rehabB }, { id: orgA } as never, undefined, { userId: "u-ff" });
    expect(other.success).toBe(false);
    expect((other as any).refusal.what).toBe("No rehab project with that id is in this account");
    expect(JSON.stringify(other)).not.toContain("Other roof");

    const src = fs.readFileSync(path.join(__dirname, "../../server/ai/paxSupportResolver.ts"), "utf8");
    const m = src.match(/const RESOLVER_TOOL_NAMES = \[([\s\S]*?)\] as const;/);
    expect(m).not.toBeNull();
    expect(m![1]).toContain('"get_rehab_detail_view"');
  });

  // ── Drill 4 — data-wrong ────────────────────────────────────────────────
  it("drill 4a: another account's project, line, holding costs and realized facts are 404s from this account, with nothing written", async () => {
    const app = await appFor(orgA);
    const before = { rehab: await rehabRow(rehabB), lines: await lineRows(rehabB) };
    expect((await request(app).get(`/api/rehabs/${rehabB}`)).status).toBe(404);
    expect((await request(app).patch(`/api/rehabs/${rehabB}`).send({ name: "renamed" })).status).toBe(404);
    expect((await request(app).patch(`/api/rehab-line-items/${lineB}`).send({ spentCents: 1 })).status).toBe(404);
    expect((await request(app).post(`/api/rehabs/${rehabB}/holding-entries`).send({ entryDate: "2026-11-01", category: "taxes", amountCents: 1 })).status).toBe(404);
    expect((await request(app).post(`/api/rehabs/${rehabB}/realized`).send({ salePriceCents: 1, sellingCostsCents: 0, closingDate: CLOSING })).status).toBe(404);
    expect(await rehabRow(rehabB)).toBe(before.rehab);
    expect(await lineRows(rehabB)).toEqual(before.lines);
    const [{ c }] = await q<{ c: string }>("SELECT COUNT(*) AS c FROM rehab_holding_cost_entries WHERE rehab_id = $1", rehabB);
    expect(Number(c)).toBe(0);
  });

  it("drill 4b: a closing date that is not a real calendar day and a $0 change order are refused in plain words, with nothing written", async () => {
    const app = await appFor(orgA);
    const before = await rehabRow(rehab2);
    const badDate = await request(app).post(`/api/rehabs/${rehab2}/realized`).send({ salePriceCents: 1, sellingCostsCents: 0, closingDate: "2026-02-30" });
    expect(badDate.status).toBe(422);
    expect(JSON.stringify(badDate.body)).toContain("closingDate");
    const zero = await request(app).post(`/api/rehabs/${rehab2}/change-orders`).send({ lineItemId: line2.kitchen, description: "Nothing", amountCents: 0 });
    expect(zero.status).toBe(422);
    expect(JSON.stringify(zero.body)).toContain("adjusts nothing");
    expect(await rehabRow(rehab2)).toBe(before);
    const [{ c }] = await q<{ c: string }>("SELECT COUNT(*) AS c FROM rehab_change_orders WHERE rehab_id = $1", rehab2);
    expect(Number(c)).toBe(0);
  });
});
