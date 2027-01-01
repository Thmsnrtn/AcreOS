/**
 * The cost split starts from what was saved and refuses a blank, and a permit
 * gate with no expected date is never counted as on time. Through the real
 * routes and a real database. Before 2026-12-31 a blank figure was sent, and
 * saved, as 0, and "every gate is moving on time" was said of gates with no date.
 *
 * The last block is about who may change any of this. Runs where
 * ACREOS_REAL_DATABASE_URL is set (the CI Test job); skips elsewhere.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express, { type Express } from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

vi.hoisted(() => {
  process.env.ENCRYPTION_KEY ??= "0".repeat(64);
  process.env.FIELD_ENCRYPTION_KEY ??= "0".repeat(64);
});
const orgGate = vi.hoisted(() => (_r: unknown, _s: unknown, next: () => void) => next());
const role = vi.hoisted(() => ({ current: "viewer" }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_r: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: orgGate }));
vi.mock("../../server/utils/permissions", async (orig) => ({ ...(await orig<object>()), getUserPermissionContext: async () => ({ role: role.current }) }));

useRealDb("lotCostAndPermitForms.realdb.test.ts");
const tag = `lcp-${Math.random().toString(36).slice(2, 10)}`;
type Lot = typeof import("@shared/schema").properties.$inferInsert;

describe.runIf(realDbAvailable)("lot costs and permit gates (real database)", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("@shared/schema");
  let org = 0;
  let api: ReturnType<typeof request>;
  let n = 0;

  beforeAll(async () => {
    schema = await import("@shared/schema");
    ({ db } = await import("../../server/db"));
    org = (await db.insert(schema.organizations).values({ name: tag, slug: tag, ownerId: tag }).returning())[0].id;
    const { registerLotBasisRoutes } = await import("../../server/routes-lot-basis");
    const { registerPermitTrackerRoutes } = await import("../../server/routes-permit-tracker");
    const a = express();
    a.use(express.json());
    a.use((req, _res, next) => { Object.assign(req, { organization: { id: org, timezone: "UTC" }, organizationId: org, user: { id: `${tag}-user` } }); next(); });
    registerLotBasisRoutes(a);
    registerPermitTrackerRoutes(a);
    api = request(a);
  });
  afterAll(async () => { await deleteOrgRows(db, [org]); });

  const add = async (extra: Partial<Lot>) =>
    (await db.insert(schema.properties).values({ organizationId: org, apn: `${tag}-${++n}`, county: "Llano", state: "TX", status: "owned", sizeAcres: "10", ...extra }).returning())[0].id;
  const parcelWithLots = async (count: number) => {
    const parent = await add({ purchasePrice: "200000", sizeAcres: "100" });
    const lots: number[] = [];
    for (let i = 1; i <= count; i++) lots.push(await add({ parentParcelId: parent, childLotNumber: String(i) }));
    return { lots, url: `/api/parcels/${parent}/basis-allocation` };
  };

  it("hands back the saved method and figures", async () => {
    const { lots, url } = await parcelWithLots(2);
    expect((await api.get(url)).body).toMatchObject({ method: null, figures: {} });
    expect((await api.post(url).send({ method: "frontage", frontages: { [lots[0]]: 300, [lots[1]]: 100.5 } })).status).toBe(201);
    expect((await api.get(url)).body).toMatchObject({ method: "frontage", figures: { [lots[0]]: 300, [lots[1]]: 100.5 } });
  });

  it("refuses a blank or missing figure, names the lot and keeps the saved split", async () => {
    const { lots, url } = await parcelWithLots(2);
    await api.post(url).send({ method: "frontage", frontages: { [lots[0]]: 300, [lots[1]]: 100 } });
    const before = (await api.get(url)).body.allocations;
    for (const second of ["", null, undefined, "  "]) {
      const res = await api.post(url).send({ method: "frontage", frontages: { [lots[0]]: 300, [lots[1]]: second } });
      expect(res.status, JSON.stringify(second)).toBe(400);
      expect(res.body.message).toBe("Enter a figure for Lot 2. Nothing was changed.");
    }
    expect((await api.get(url)).body.allocations).toEqual(before);
    // A 0 someone typed is a figure.
    expect((await api.post(url).send({ method: "frontage", frontages: { [lots[0]]: 300, [lots[1]]: 0 } })).status).toBe(201);
  });

  it("asks nothing for a lot already sold, which keeps its cost", async () => {
    const { lots, url } = await parcelWithLots(2);
    await api.post(url).send({ method: "frontage", frontages: { [lots[0]]: 300, [lots[1]]: 100 } });
    const cost = (body: { allocations: Array<{ childParcelId: number; allocatedBasisCents: number }> }) =>
      body.allocations.find((a) => a.childParcelId === lots[0])?.allocatedBasisCents;
    const sold = cost((await api.get(url)).body);
    await db.update(schema.properties).set({ status: "sold" }).where(eq(schema.properties.id, lots[0]));
    const res = await api.post(url).send({ method: "appraisal", appraisals: { [lots[1]]: 50000 } });
    expect(res.status).toBe(201);
    expect(cost(res.body)).toBe(sold);
  });

  it("counts a submitted gate with no date, and calls it stalled only once it has one that passed", async () => {
    const parent = await add({});
    const made = await api.post(`/api/parcels/${parent}/permits`).send({ templateKey: "generic_residential_subdivision_v1" });
    const gate = made.body.checklist.gates[0].id;
    const stalled = async () => (await api.get("/api/permits/stalled")).body;
    expect(await stalled()).toMatchObject({ count: 0, submitted: 0, submittedWithoutDate: 0 });
    await api.patch(`/api/permit-gates/${gate}`).send({ status: "submitted", submittedAt: "2026-01-05" });
    expect(await stalled()).toMatchObject({ count: 0, submitted: 1, submittedWithoutDate: 1 });

    const details = { expectedReturnAt: "2026-02-20", feeCents: 45050, contactName: "County desk", contactEmail: null, contactPhone: "555-0100", referenceNumber: "P-1", notes: "Two copies" };
    expect((await api.patch(`/api/permit-gates/${gate}`).send(details)).body.gate).toMatchObject(details);
    expect(await stalled()).toMatchObject({ count: 1, submitted: 1, submittedWithoutDate: 0 });
    const gates = (await api.get(`/api/parcels/${parent}/permits`)).body.checklists[0].gates;
    expect(gates.filter((g: { stalled: boolean }) => g.stalled).map((g: { id: string }) => g.id)).toEqual([gate]);

    expect((await api.patch(`/api/permit-gates/${gate}`).send({ expectedReturnAt: "next week" })).status).toBe(422);
    // A blank clears the date.
    expect((await api.patch(`/api/permit-gates/${gate}`).send({ expectedReturnAt: "" })).body.gate.expectedReturnAt).toBeNull();
  });
});

describe("who may change lot prices, costs, plans and permits", () => {
  it("a read-only member is refused every change, and a member is not", async () => {
    const { viewerReadOnlyGate } = await import("../../server/middleware/viewerReadOnlyGate");
    const routes: Array<{ method: string; path: string; handlers: unknown[] }> = [];
    const record = (method: string) => (path: string, ...handlers: unknown[]) => { routes.push({ method, path, handlers }); };
    const stub = { get: record("GET"), post: record("POST"), put: record("PUT"), patch: record("PATCH"), delete: record("DELETE") } as unknown as Express;
    (await import("../../server/routes-lot-pricing")).registerLotPricingRoutes(stub);
    (await import("../../server/routes-lot-basis")).registerLotBasisRoutes(stub);
    (await import("../../server/routes-subdivision-plans")).registerSubdivisionPlanRoutes(stub);
    (await import("../../server/routes-permit-tracker")).registerPermitTrackerRoutes(stub);

    const allowed = async (r: { method: string; path: string }) => {
      let next = false;
      let status = 0;
      const res = { status(c: number) { status = c; return this; }, json() { return this; } };
      const req = { method: r.method, path: r.path.replace(/:\w+/g, "1"), user: { id: "u1" }, organization: { id: 7 } };
      await viewerReadOnlyGate(req as never, res as never, () => { next = true; });
      return next ? "allowed" : status;
    };
    const changes = routes.filter((r) => r.method !== "GET");
    expect(changes.map((r) => `${r.method} ${r.path}`)).toEqual(expect.arrayContaining([
      "PUT /api/parcels/:id/pricing-rules", "POST /api/parcels/:id/pricing-rules/lock", "PUT /api/parcels/:id/lots/:lotId/pricing-facts",
      "POST /api/parcels/:id/basis-allocation", "PATCH /api/plans/:planId", "PATCH /api/permit-gates/:gateId",
    ]));
    for (const r of changes) {
      // The real getOrCreateOrg ends in viewerReadOnlyGate (viewerReadOnlyGate.test.ts).
      expect(r.handlers, `${r.method} ${r.path} is not behind getOrCreateOrg`).toContain(orgGate);
      role.current = "viewer";
      expect(await allowed(r), `${r.method} ${r.path}`).toBe(403);
      role.current = "member";
      expect(await allowed(r), `${r.method} ${r.path}`).toBe("allowed");
    }
  });
});
