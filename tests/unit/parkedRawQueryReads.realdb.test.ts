/**
 * The raw-query reads in four parked-vertical handlers, pinned on a real
 * database before and after their `as any` / `: any` casts were removed.
 *
 * Each handler reads rows from `db.execute(sql\`...\`)`. The casts erased the
 * QueryResult's row type; the reads now go through drizzle's typed
 * `QueryResult<Record<string, unknown>>` instead. The change is type-only, and
 * this file is how "behaviour identical" is checked rather than asserted:
 * every figure below is what main returns, and the branch returns the same.
 *
 *   - POST /api/rehabs/:id/line-items      next line sequence (MAX + 1)
 *   - POST /api/rehabs/:id/seed-template   template lines continue the sequence
 *   - PATCH a line's spend                 the project's spent total (recomputeRehabSpend)
 *   - GET  /api/flipper/dashboard          per-project budget / spent and the totals
 *   - POST /api/rehabs/:id/draws           next draw sequence (MAX + 1, from 1)
 *   - GET  /api/subdivider/dashboard       parents, lots, basis, proceeds, stalled gates
 *   - POST /api/parcels/:id/pricing-rules/preview  child lots' pricingFacts (was `as any`)
 *   - POST /api/parcels/:id/plans, PATCH /api/plans/:id  GeoJSON summary (was `gj: any`)
 *   - GET  /api/parcels/:id/subdivision    the parent rollup (computeRollup, was `parent: any`)
 *
 * Runs where ACREOS_REAL_DATABASE_URL is set (the CI Test job); skips elsewhere.
 * Two throwaway orgs are created and deleted. Nothing is sent.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("parkedRawQueryReads.realdb.test.ts");

vi.hoisted(() => {
  process.env.ENCRYPTION_KEY ??= "0".repeat(64);
  process.env.FIELD_ENCRYPTION_KEY ??= "0".repeat(64);
});

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_r: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_r: unknown, _s: unknown, next: () => void) => next() }));

const tag = `prq-${Math.random().toString(36).slice(2, 10)}`;
let orgA = 0;
let orgB = 0;
let propA = 0;
let rehabA = "";

async function appFor(organizationId: number) {
  const { registerRehabRoutes } = await import("../../server/routes-rehabs");
  const { registerConstructionDrawRoutes } = await import("../../server/routes-construction-draws");
  const { registerSubdivisionRoutes } = await import("../../server/routes-subdivisions");
  const { registerLotPricingRoutes } = await import("../../server/routes-lot-pricing");
  const { registerSubdivisionPlanRoutes } = await import("../../server/routes-subdivision-plans");
  const a = express();
  a.use(express.json());
  a.use((req: any, _res, next) => {
    req.organization = { id: organizationId };
    req.organizationId = organizationId;
    req.user = { id: `${tag}-user` };
    next();
  });
  registerRehabRoutes(a);
  registerConstructionDrawRoutes(a);
  registerSubdivisionRoutes(a);
  registerLotPricingRoutes(a);
  registerSubdivisionPlanRoutes(a);
  return a;
}
async function q<T = Record<string, any>>(text: string, ...vals: unknown[]): Promise<T[]> {
  const { pool } = await import("../../server/db");
  return (await pool.query(text, vals)).rows as T[];
}
const sequencesOf = async (rehabId: string) =>
  (await q<{ sequence: number }>("SELECT sequence FROM rehab_line_items WHERE rehab_id = $1 ORDER BY sequence", rehabId)).map((r) => r.sequence);

describe.runIf(realDbAvailable)("parked-vertical raw-query reads — real database", () => {
  beforeAll(async () => {
    const [a] = await q<{ id: number }>("INSERT INTO organizations (name, slug, owner_id) VALUES ($1, $1, $2) RETURNING id", `${tag}-a`, `${tag}-oa`);
    const [b] = await q<{ id: number }>("INSERT INTO organizations (name, slug, owner_id) VALUES ($1, $1, $2) RETURNING id", `${tag}-b`, `${tag}-ob`);
    orgA = a.id;
    orgB = b.id;
    propA = (await q<{ id: number }>("INSERT INTO properties (organization_id, apn, county, state, size_acres, status) VALUES ($1, $2, 'Middlesex', 'MA', '0.2', 'owned') RETURNING id", orgA, `${tag}-a1`))[0].id;
  });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgA) await pool.query("DELETE FROM organizations WHERE id = ANY($1)", [[orgA, orgB]]);
    await pool.end();
  });

  it("line items take the next sequence, seeded template lines continue it, and spend rolls up to the project", async () => {
    const app = await appFor(orgA);
    const created = await request(app).post("/api/rehabs").send({ propertyId: propA, name: "PRQ Maple St", status: "planning", budgetTotalCents: 4_000_000 });
    expect(created.status).toBe(201);
    rehabA = created.body.rehab?.id ?? created.body.id;
    expect(rehabA).toMatch(/[0-9a-f-]{36}/);

    // An empty project: COALESCE(MAX(sequence), -1) + 1 = 0, then 1.
    const k = await request(app).post(`/api/rehabs/${rehabA}/line-items`).send({ category: "kitchen", scope: "PRQ kitchen", budgetCents: 1_500_000 });
    expect(k.status).toBe(201);
    const f = await request(app).post(`/api/rehabs/${rehabA}/line-items`).send({ category: "flooring", scope: "PRQ flooring", budgetCents: 500_000 });
    expect(f.status).toBe(201);
    expect(await sequencesOf(rehabA)).toEqual([0, 1]);

    // The template appends after the existing lines: its first line is 2.
    const seeded = await request(app).post(`/api/rehabs/${rehabA}/seed-template`).send({ templateKey: "full_house_starter_scope" });
    expect(seeded.status).toBe(201);
    const n = seeded.body.inserted as number;
    expect(n).toBeGreaterThan(2);
    expect(await sequencesOf(rehabA)).toEqual(Array.from({ length: n + 2 }, (_v, i) => i));

    // Spend on two lines: the project's spent total is their sum.
    const kitchenId = (await q<{ id: string }>("SELECT id FROM rehab_line_items WHERE rehab_id = $1 AND sequence = 0", rehabA))[0].id;
    const flooringId = (await q<{ id: string }>("SELECT id FROM rehab_line_items WHERE rehab_id = $1 AND sequence = 1", rehabA))[0].id;
    expect((await request(app).patch(`/api/rehab-line-items/${kitchenId}`).send({ spentCents: 900_000 })).status).toBe(200);
    expect((await request(app).patch(`/api/rehab-line-items/${flooringId}`).send({ spentCents: 100_000 })).status).toBe(200);
    const [row] = await q<{ spent_total_cents: string }>("SELECT spent_total_cents FROM rehabs WHERE id = $1", rehabA);
    expect(Number(row.spent_total_cents)).toBe(1_000_000);
  });

  it("the flipper dashboard reads each project's budget and spend, and totals them", async () => {
    const app = await appFor(orgA);
    const res = await request(app).get("/api/flipper/dashboard");
    expect(res.status).toBe(200);
    expect(res.body.hasData).toBe(true);
    // 2027-01-01: the budget is the priced lines ($15,000 + $5,000), not the $40,000 typed before them.
    const mine = (res.body.activeRehabs as Array<Record<string, unknown>>).find((r) => r.id === rehabA);
    expect(mine).toMatchObject({ id: rehabA, name: "PRQ Maple St", status: "planning", budgetCents: 2_000_000, budgetSource: "lines", spentCents: 1_000_000, spentPct: 50 });
    expect(typeof mine?.id).toBe("string");
    // This org has one active project, so the totals are its figures.
    expect(res.body.totals).toMatchObject({ projectCount: 1, totalBudgetCents: 2_000_000, totalSpentCents: 1_000_000, spentPct: 50 });
  });

  it("draws take the next sequence, starting from 1", async () => {
    const app = await appFor(orgA);
    for (const label of ["Draw 1", "Draw 2", "Draw 3"]) {
      const r = await request(app).post(`/api/rehabs/${rehabA}/draws`).send({ label, pctOfLoan: 0.25, amountCents: 1_000_000 });
      expect(r.status).toBe(201);
    }
    const seqs = (await q<{ sequence: number }>("SELECT sequence FROM construction_draws WHERE rehab_id = $1 ORDER BY sequence", rehabA)).map((r) => r.sequence);
    expect(seqs).toEqual([1, 2, 3]);
  });

  it("the subdivider dashboard reads parents, lots, basis, proceeds and stalled gates", async () => {
    // Org B: one parent bought for $120,000.50 with three lots, two sold.
    const [parent] = await q<{ id: number }>(
      "INSERT INTO properties (organization_id, apn, county, state, size_acres, status, purchase_price) VALUES ($1, $2, 'Worcester', 'MA', '30', 'owned', 120000.50) RETURNING id",
      orgB,
      `${tag}-parent`,
    );
    const lot = (n: string, status: string, sold: number | null) =>
      q(
        "INSERT INTO properties (organization_id, apn, county, state, size_acres, status, parent_parcel_id, child_lot_number, sold_price) VALUES ($1, $2, 'Worcester', 'MA', '10', $3, $4, $5, $6)",
        orgB,
        `${tag}-lot-${n}`,
        status,
        parent.id,
        n,
        sold,
      );
    await lot("1", "sold", 50000.25);
    await lot("2", "sold", 45000);
    await lot("3", "owned", null);
    const [cl] = await q<{ id: string }>(
      "INSERT INTO permit_checklists (organization_id, parent_parcel_id, county_state, county_name) VALUES ($1, $2, 'MA', 'Worcester') RETURNING id",
      orgB,
      parent.id,
    );
    const gate = (seq: number, status: string, due: string) =>
      q(
        "INSERT INTO permit_gates (organization_id, checklist_id, sequence, gate_key, label, status, expected_return_at) VALUES ($1, $2, $3, $4, $4, $5, $6::date)",
        orgB,
        cl.id,
        seq,
        `g${seq}`,
        status,
        due,
      );
    await gate(1, "submitted", "2020-01-02"); // stalled
    await gate(2, "in_review", "2020-03-04"); // stalled
    await gate(3, "submitted", "2999-01-01"); // not due yet
    await gate(4, "approved", "2020-01-02"); // not waiting

    const app = await appFor(orgB);
    const res = await request(app).get("/api/subdivider/dashboard");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      hasData: true,
      parentCount: 1,
      totalChildLots: 3,
      soldChildLots: 2,
      soldLotsWithoutPrice: 0,
      totalParentBasisCents: 12_000_050,
      totalSoldProceedsCents: 9_500_025,
      recoveredPct: 79,
      stalledGates: 2,
    });
  });

  it("an account with no subdivided parent gets hasData false", async () => {
    const app = await appFor(orgA);
    const res = await request(app).get("/api/subdivider/dashboard");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ hasData: false });
  });
  it("lot pricing reads each child's operator-typed pricingFacts from due diligence data", async () => {
    const app = await appFor(orgA);
    const parentId = (await q<{ id: number }>(
      "INSERT INTO properties (organization_id, apn, county, state, size_acres, status) VALUES ($1, $2, 'Worcester', 'MA', '10', 'owned') RETURNING id",
      orgA, `${tag}-lp`,
    ))[0].id;
    const child = async (lot: string, acres: string, dd: unknown) =>
      (await q<{ id: number }>(
        "INSERT INTO properties (organization_id, apn, county, state, size_acres, status, parent_parcel_id, child_lot_number, due_diligence_data) VALUES ($1, $2, 'Worcester', 'MA', $3, 'owned', $4, $5, $6) RETURNING id",
        orgA, `${tag}-lp-${lot}`, acres, parentId, lot, dd === null ? null : JSON.stringify(dd),
      ))[0].id;
    const corner = await child("1", "2", { pricingFacts: { corner: true } });
    const plain = await child("2", "3", {});
    const none = await child("3", "1", null);

    const put = await request(app).put(`/api/parcels/${parentId}/pricing-rules`).send({
      name: "Corner premium",
      basePriceSource: "fixed_per_acre",
      fixedPerAcreCents: 100_000,
      rules: [{ attribute: "corner", operator: "==", threshold: true, premiumPct: 0.1 }],
    });
    expect(put.status).toBeLessThan(300);

    const res = await request(app).post(`/api/parcels/${parentId}/pricing-rules/preview`).send({});
    expect(res.status).toBe(200);
    expect(res.body.basePerAcreCents).toBe(100_000);
    // 2026-12-31: a row now also says the lot's price now and whether locking would change it.
    expect(res.body.grid).toHaveLength(3);
    expect(res.body.grid).toMatchObject([
      { childParcelId: corner, childLotNumber: "1", sizeAcres: 2, basePriceCents: 200_000, premiumPct: 0.1, askingPriceCents: 220_000, matchedRules: [{ attribute: "corner", premiumPct: 0.1 }] },
      { childParcelId: plain, childLotNumber: "2", sizeAcres: 3, basePriceCents: 300_000, premiumPct: 0, askingPriceCents: 300_000, matchedRules: [] },
      { childParcelId: none, childLotNumber: "3", sizeAcres: 1, basePriceCents: 100_000, premiumPct: 0, askingPriceCents: 100_000, matchedRules: [] },
    ]);
  });

  it("a subdivision plan's lot count, road feet and acres are summarized from its GeoJSON on create and on change", async () => {
    const app = await appFor(orgA);
    const parentId = (await q<{ id: number }>(
      "INSERT INTO properties (organization_id, apn, county, state, size_acres, status) VALUES ($1, $2, 'Worcester', 'MA', '12', 'owned') RETURNING id",
      orgA, `${tag}-plan`,
    ))[0].id;
    const square = [[[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]]];
    const feature = (kind: string, props: Record<string, unknown> = {}) => ({
      type: "Feature",
      geometry: kind === "road_centerline" ? { type: "LineString", coordinates: [[0, 0], [1, 1]] } : { type: "Polygon", coordinates: square },
      properties: { kind, ...props },
    });
    const created = await request(app).post(`/api/parcels/${parentId}/plans`).send({
      name: "Sketch A",
      geojson: {
        type: "FeatureCollection",
        features: [
          feature("parent_boundary"),
          feature("lot", { lotNumber: "1", areaAcres: 1.5 }),
          feature("lot", { lotNumber: "2", areaAcres: 2.25 }),
          // 2026-12-31: a lot with no typed acres was left out of the total. It is
          // now measured from its shape; this one is about an acre.
          { ...feature("lot", { lotNumber: "3" }), geometry: { type: "Polygon", coordinates: [square[0].map(([x, y]) => [x * 0.00058, y * 0.00058])] } },
          feature("road_centerline", { frontageFeet: 300 }),
          feature("road_centerline", { frontageFeet: 120 }),
        ],
      },
    });
    expect(created.status).toBe(201);
    expect({
      lotCount: created.body.plan.lotCount,
      totalRoadFeet: Number(created.body.plan.totalRoadFeet),
      totalAcres: Math.round(Number(created.body.plan.totalAcres) * 10) / 10,
    }).toEqual({ lotCount: 3, totalRoadFeet: 420, totalAcres: 4.8 });

    const changed = await request(app).patch(`/api/plans/${created.body.plan.id}`).send({
      geojson: { type: "FeatureCollection", features: [feature("lot", { lotNumber: "1", areaAcres: 4 })] },
    });
    expect(changed.status).toBe(200);
    const [row] = await q<{ lot_count: number | null; total_road_feet: string | null; total_acres: string | null }>(
      "SELECT lot_count, total_road_feet, total_acres FROM subdivision_plans WHERE id = $1",
      created.body.plan.id,
    );
    expect({ lotCount: row.lot_count, totalRoadFeet: row.total_road_feet, totalAcres: Number(row.total_acres) })
      .toEqual({ lotCount: 1, totalRoadFeet: null, totalAcres: 4 });
  });
  it("a parent's subdivision rollup reads its basis and acres against its lots", async () => {
    const app = await appFor(orgA);
    const parentId = (await q<{ id: number }>(
      "INSERT INTO properties (organization_id, apn, county, state, size_acres, status, purchase_price) VALUES ($1, $2, 'Worcester', 'MA', '20', 'owned', 50000.25) RETURNING id",
      orgA, `${tag}-roll`,
    ))[0].id;
    const lot = (n: string, acres: string, status: string, list: number | null, sold: number | null) =>
      q(
        "INSERT INTO properties (organization_id, apn, county, state, size_acres, status, parent_parcel_id, child_lot_number, list_price, sold_price) VALUES ($1, $2, 'Worcester', 'MA', $3, $4, $5, $6, $7, $8)",
        orgA, `${tag}-roll-${n}`, acres, status, parentId, n, list, sold,
      );
    await lot("1", "5", "sold", 20000, 21000.5);
    await lot("2", "7", "listed", 15000, null);
    await lot("3", "8", "owned", null, null);

    const res = await request(app).get(`/api/parcels/${parentId}/subdivision`);
    expect(res.status).toBe(200);
    expect(res.body.metrics).toEqual({
      childCount: 3,
      totalChildAcres: 20,
      totalParentAcres: 20,
      parentBasisCents: 5_000_025,
      soldChildCount: 1,
      soldWithoutPriceCount: 0,
      soldProceedsCents: 2_100_050,
      remainingChildCount: 2,
      remainingChildAcres: 15,
      // 2026-12-30: the lots cover the parcel, so they carry its whole cost.
      lotsCostCents: 5_000_025,
      keptLand: { acres: 0, costCents: 0, how: "0 of 20 acres" },
      blendedCostPerRemainingAcreCents: Math.round((5_000_025 - 2_100_050) / 15),
      breakevenAtCurrentAskingCents: 5_000_025 - 2_100_050 - 1_500_000,
      pipelineCounts: { sold: 1, listed: 1, owned: 1 },
    });
  });

  it("a lot sold with no recorded price is sold, and its proceeds are unknown rather than $0", async () => {
    const [org] = await q<{ id: number }>("INSERT INTO organizations (name, slug, owner_id) VALUES ($1, $1, $2) RETURNING id", `${tag}-np`, `${tag}-onp`);
    try {
      const app = await appFor(org.id);
      const parentId = (await q<{ id: number }>(
        "INSERT INTO properties (organization_id, apn, county, state, size_acres, status, purchase_price) VALUES ($1, $2, 'Worcester', 'MA', '20', 'owned', 50000) RETURNING id",
        org.id, `${tag}-np-parent`,
      ))[0].id;
      const lot = (n: string, acres: string, status: string, list: number | null, sold: number | null) =>
        q(
          "INSERT INTO properties (organization_id, apn, county, state, size_acres, status, parent_parcel_id, child_lot_number, list_price, sold_price) VALUES ($1, $2, 'Worcester', 'MA', $3, $4, $5, $6, $7, $8)",
          org.id, `${tag}-np-${n}`, acres, status, parentId, n, list, sold,
        );
      await lot("1", "5", "sold", 20000, 21000);
      await lot("2", "7", "sold", 15000, null);
      await lot("3", "8", "listed", 30000, null);

      const res = await request(app).get(`/api/parcels/${parentId}/subdivision`);
      expect(res.status).toBe(200);
      expect(res.body.metrics).toMatchObject({
        soldChildCount: 2,
        soldWithoutPriceCount: 1,
        soldProceedsCents: 2_100_000,
        remainingChildCount: 1,
        remainingChildAcres: 8,
        // Both subtract the proceeds, and one lot's are missing.
        blendedCostPerRemainingAcreCents: null,
        breakevenAtCurrentAskingCents: null,
      });

      const dash = await request(app).get("/api/subdivider/dashboard");
      expect(dash.status).toBe(200);
      expect(dash.body).toMatchObject({ soldChildLots: 2, soldLotsWithoutPrice: 1, totalSoldProceedsCents: 2_100_000 });
    } finally {
      await q("DELETE FROM organizations WHERE id = $1", org.id);
    }
  });
});
