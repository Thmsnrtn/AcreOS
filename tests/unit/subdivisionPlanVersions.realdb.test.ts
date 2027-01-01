/**
 * Saving a plan keeps the drawing it replaces, through the real routes and a
 * real database. Before 2026-12-31 the drawing was overwritten while the
 * screen said earlier plans stay intact.
 *
 * Runs where ACREOS_REAL_DATABASE_URL is set (the CI Test job); skips elsewhere.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

vi.hoisted(() => {
  process.env.ENCRYPTION_KEY ??= "0".repeat(64);
  process.env.FIELD_ENCRYPTION_KEY ??= "0".repeat(64);
});
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_r: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_r: unknown, _s: unknown, next: () => void) => next() }));

useRealDb("subdivisionPlanVersions.realdb.test.ts");
const tag = `spv-${Math.random().toString(36).slice(2, 10)}`;

const lot = (lotNumber: string, x: number) => ({
  type: "Feature", properties: { kind: "lot", lotNumber },
  geometry: { type: "Polygon", coordinates: [[[x, 30], [x + 0.001, 30], [x + 0.001, 30.001], [x, 30.001], [x, 30]]] },
});
const drawing = (...lots: string[]) => ({ type: "FeatureCollection", features: lots.map((l, i) => lot(l, -98 + i * 0.01)) });

describe.runIf(realDbAvailable)("a plan's earlier drawings (real database)", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("@shared/schema");
  let org = 0;
  let parent = 0;
  let api: ReturnType<typeof request>;

  beforeAll(async () => {
    schema = await import("@shared/schema");
    ({ db } = await import("../../server/db"));
    org = (await db.insert(schema.organizations).values({ name: tag, slug: tag, ownerId: tag }).returning())[0].id;
    parent = (await db.insert(schema.properties).values({ organizationId: org, apn: tag, county: "Llano", state: "TX", status: "owned", sizeAcres: "100" }).returning())[0].id;
    const { registerSubdivisionPlanRoutes } = await import("../../server/routes-subdivision-plans");
    const { registerLotBasisRoutes } = await import("../../server/routes-lot-basis");
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => { Object.assign(req, { organization: { id: org }, organizationId: org, user: { id: `${tag}-user` } }); next(); });
    registerSubdivisionPlanRoutes(a);
    registerLotBasisRoutes(a);
    api = request(a);
  });
  afterAll(async () => { await deleteOrgRows(db, [org]); });

  const plansOf = async () => (await api.get(`/api/parcels/${parent}/plans`)).body.plans;
  const create = async (name: string, geojson?: object) => (await api.post(`/api/parcels/${parent}/plans`).send({ name, geojson })).body.plan;
  const labels = (plan: { geojson: { features: Array<{ properties: { lotNumber?: string } }> } }) => plan.geojson.features.map((f) => f.properties.lotNumber);

  it("keeps each drawing it replaces, opens it, and counts one plan", async () => {
    const plan = await create("Plan A", drawing("one"));
    expect((await api.patch(`/api/plans/${plan.id}`).send({ geojson: drawing("one", "two") })).body.plan.versionNumber).toBe(2);
    expect((await api.patch(`/api/plans/${plan.id}`).send({ geojson: drawing("three") })).body.plan.versionNumber).toBe(3);

    const plans = await plansOf();
    expect(plans.map((p: { id: string }) => p.id)).toEqual([plan.id]);
    expect(plans[0].versions.map((v: { versionNumber: number; lotCount: number }) => [v.versionNumber, v.lotCount])).toEqual([[2, 2], [1, 1]]);
    const opened = await Promise.all(plans[0].versions.map(async (v: { id: string }) => labels((await api.get(`/api/plans/${v.id}`)).body.plan)));
    expect(opened).toEqual([["one", "two"], ["one"]]);
    expect(labels((await api.get(`/api/plans/${plan.id}`)).body.plan)).toEqual(["three"]);
    // Finance counts plans, not drawings.
    expect((await api.get("/api/lots/economics-summary")).body.plansCount).toBe(1);

    // An earlier drawing can't be sent on, redrawn or deleted.
    const old = plans[0].versions[0].id;
    for (const body of [{ status: "recorded" }, { geojson: drawing("x") }]) expect((await api.patch(`/api/plans/${old}`).send(body)).status).toBe(409);
    expect((await api.delete(`/api/plans/${old}`)).status).toBe(404);
    // And no plan can be given its status.
    expect((await api.patch(`/api/plans/${plan.id}`).send({ status: "superseded" })).status).toBe(422);

    // Deleting the plan takes its drawings with it.
    expect((await api.delete(`/api/plans/${plan.id}`)).status).toBe(200);
    expect(await db.select().from(schema.subdivisionPlans).where(eq(schema.subdivisionPlans.organizationId, org))).toEqual([]);
  });

  it("makes no version for the same drawing, a new status, or a plan with nothing drawn", async () => {
    const plan = await create("Plan B");
    expect((await api.patch(`/api/plans/${plan.id}`).send({ geojson: drawing("one") })).status).toBe(200);
    await api.patch(`/api/plans/${plan.id}`).send({ geojson: drawing("one") });
    await api.patch(`/api/plans/${plan.id}`).send({ status: "engineer_review" });
    const row = (await plansOf()).find((p: { id: string }) => p.id === plan.id);
    expect(row).toMatchObject({ versionNumber: 2, status: "engineer_review", versions: [] });
  });

  it("two people saving at once each keep the drawing they replaced", async () => {
    const plan = await create("Plan C", drawing("start"));
    await Promise.all(["a", "b", "c"].map((l) => api.patch(`/api/plans/${plan.id}`).send({ geojson: drawing(l) })));
    const row = (await plansOf()).find((p: { id: string }) => p.id === plan.id);
    const kept = await db.select().from(schema.subdivisionPlans)
      .where(and(eq(schema.subdivisionPlans.organizationId, org), eq(schema.subdivisionPlans.status, "superseded")));
    const every = [...kept.filter((v) => v.geojson?.versionOf === plan.id), (await api.get(`/api/plans/${plan.id}`)).body.plan].flatMap((p) => labels(p as Parameters<typeof labels>[0]));
    expect(every.sort()).toEqual(["a", "b", "c", "start"]);
    expect(row).toMatchObject({ versionNumber: 4 });
    expect(row.versions.map((v: { versionNumber: number }) => v.versionNumber)).toEqual([3, 2, 1]);
  });

  it("a drawn lot has its acres measured, on a plan saved before too", async () => {
    const plan = await create("Plan D", drawing("one"));
    // 0.001° by 0.001° at 30° north is 2.65 acres.
    expect(Number(plan.totalAcres)).toBeCloseTo(2.65, 1);
    await db.update(schema.subdivisionPlans).set({ totalAcres: null }).where(eq(schema.subdivisionPlans.id, plan.id));
    expect((await plansOf()).find((p: { id: string }) => p.id === plan.id).totalAcres).toBeCloseTo(2.65, 1);
  });
});
