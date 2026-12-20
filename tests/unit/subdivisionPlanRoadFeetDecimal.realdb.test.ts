/**
 * A subdivision plan's road frontage total keeps its decimals (founder ruling
 * 2026-12-20: change the column, do not round).
 *
 * The plan routes sum each road centerline's `frontageFeet` from the plan's
 * GeoJSON into subdivision_plans.total_road_feet. That column was integer, so
 * a fractional frontage such as 120.5 ft made the insert or update fail and
 * POST /api/parcels/:id/plans or PATCH /api/plans/:id answered 500. Migration
 * 0331 makes the column numeric, and shared/schema reads it as a JS number.
 *
 *   - POST  a plan with fractional frontage       201, total kept exactly
 *   - GET   the parcel's plans and the plan        the same total, as a number
 *   - PATCH the GeoJSON to another fractional sum  200, total kept exactly
 *   - a whole-number total still reads as the same number (passes on main too)
 *
 * Runs where ACREOS_REAL_DATABASE_URL is set (the CI Test job); skips elsewhere.
 * One throwaway org is created and deleted. Nothing is sent.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("subdivisionPlanRoadFeetDecimal.realdb.test.ts");

vi.hoisted(() => {
  process.env.ENCRYPTION_KEY ??= "0".repeat(64);
  process.env.FIELD_ENCRYPTION_KEY ??= "0".repeat(64);
});

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_r: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_r: unknown, _s: unknown, next: () => void) => next() }));

const tag = `srf-${Math.random().toString(36).slice(2, 10)}`;
let orgId = 0;

async function app() {
  const { registerSubdivisionPlanRoutes } = await import("../../server/routes-subdivision-plans");
  const a = express();
  a.use(express.json());
  a.use((req: express.Request & { organization?: { id: number }; organizationId?: number; user?: { id: string } }, _res, next) => {
    req.organization = { id: orgId };
    req.organizationId = orgId;
    req.user = { id: `${tag}-user` };
    next();
  });
  registerSubdivisionPlanRoutes(a);
  return a;
}
async function q<T>(text: string, ...vals: unknown[]): Promise<T[]> {
  const { pool } = await import("../../server/db");
  return (await pool.query(text, vals)).rows as T[];
}
const square = [[[0, 0], [0, 1], [1, 1], [1, 0], [0, 0]]];
const feature = (kind: string, props: Record<string, unknown> = {}) => ({
  type: "Feature",
  geometry: kind === "road_centerline" ? { type: "LineString", coordinates: [[0, 0], [1, 1]] } : { type: "Polygon", coordinates: square },
  properties: { kind, ...props },
});
const plan = (...roads: number[]) => ({
  type: "FeatureCollection",
  features: [
    feature("parent_boundary"),
    feature("lot", { lotNumber: "1", areaAcres: 2 }),
    ...roads.map((frontageFeet) => feature("road_centerline", { frontageFeet })),
  ],
});
const storedTotal = async (planId: string) =>
  (await q<{ total_road_feet: string | null }>("SELECT total_road_feet FROM subdivision_plans WHERE id = $1", planId))[0].total_road_feet;
const newParent = async (suffix: string) =>
  (await q<{ id: number }>(
    "INSERT INTO properties (organization_id, apn, county, state, size_acres, status) VALUES ($1, $2, 'Worcester', 'MA', '12', 'owned') RETURNING id",
    orgId, `${tag}-${suffix}`,
  ))[0].id;

describe.runIf(realDbAvailable)("subdivision plan road frontage keeps its decimals — real database", () => {
  beforeAll(async () => {
    orgId = (await q<{ id: number }>("INSERT INTO organizations (name, slug, owner_id) VALUES ($1, $1, $2) RETURNING id", tag, `${tag}-o`))[0].id;
  });
  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgId) await pool.query("DELETE FROM organizations WHERE id = $1", [orgId]);
    await pool.end();
  });

  it("the column holds decimals", async () => {
    const [col] = await q<{ data_type: string }>(
      "SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'subdivision_plans' AND column_name = 'total_road_feet'",
    );
    expect(col.data_type).toBe("numeric");
  });

  it("a plan with fractional road frontage is created, read back and changed with its exact total", async () => {
    const a = await app();
    const parentId = await newParent("frac");

    const created = await request(a).post(`/api/parcels/${parentId}/plans`).send({ name: "Sketch frac", geojson: plan(120.5, 99.25) });
    expect(created.status).toBe(201);
    expect(created.body.plan.totalRoadFeet).toBe(219.75);
    expect(await storedTotal(created.body.plan.id)).toBe("219.75");

    const listed = await request(a).get(`/api/parcels/${parentId}/plans`);
    expect(listed.status).toBe(200);
    const row = (listed.body.plans as Array<{ id: string; totalRoadFeet: unknown }>).find((p) => p.id === created.body.plan.id);
    expect(row?.totalRoadFeet).toBe(219.75);

    const one = await request(a).get(`/api/plans/${created.body.plan.id}`);
    expect(one.status).toBe(200);
    expect(one.body.plan.totalRoadFeet).toBe(219.75);

    const changed = await request(a).patch(`/api/plans/${created.body.plan.id}`).send({ geojson: plan(0.5, 310.125) });
    expect(changed.status).toBe(200);
    expect(await storedTotal(created.body.plan.id)).toBe("310.625");
  });

  it("a whole-number total reads back as the same number", async () => {
    const a = await app();
    const parentId = await newParent("whole");
    const created = await request(a).post(`/api/parcels/${parentId}/plans`).send({ name: "Sketch whole", geojson: plan(300, 120) });
    expect(created.status).toBe(201);
    expect(created.body.plan.totalRoadFeet).toBe(420);
    expect(Number(await storedTotal(created.body.plan.id))).toBe(420);
  });
});
