/**
 * Hunt 2026-12-21, land findings 3 and 4, against a REAL database over the real
 * handlers. SYNTHETIC data, own organization.
 *
 *  - PUT /api/properties/:id leaves every field it is not sent alone, stores
 *    the purchase and sold dates the edit form sends (and still refuses a
 *    string that is not a date), and merges `dueDiligenceData`.
 *  - Closing an acquisition makes the parcel owned, including rows the add form
 *    saved as "available" and the bulk menu saved as "closing".
 *  - A saved checklist's percentage does not count an unanswered pass.
 */
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("propertyEditAndCloseAreReal.realdb.test.ts");

const h = vi.hoisted(() => ({ org: { id: 0 } as { id: number }, user: { id: "peac-user" } }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (req: any, _res: any, next: any) => { req.user = h.user; next(); } }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = h.org; req.organizationId = h.org.id; next(); } }));
vi.mock("../../server/utils/permissions", () => ({ requirePermission: () => (_req: any, _res: any, next: any) => next(), attachPermissionContext: () => (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/services/usageLimits", () => ({ checkUsageLimit: async () => ({ allowed: true, current: 0, limit: null }) }));
vi.mock("../../server/services/propertyEvents", () => ({ emitPropertyCreated: vi.fn(), emitPropertyStatusChanged: vi.fn() }));
vi.mock("../../server/services/data-cache/observation-log", () => ({ recordParcelObservations: vi.fn(async () => undefined) }));
vi.mock("../../server/services/activation", () => ({ recordActivationEventAsync: vi.fn() }));
vi.mock("../../server/services/eventMeshPublisher", () => {
  const record = async () => {};
  return { eventMeshPublisher: { dealDiscovered: record, dealUpdated: record, dealClosed: record } };
});

const tag = `peac${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let app: express.Express;

describe.runIf(realDbAvailable)("editing a property and closing its purchase — real database", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning();
    h.org = { id: org.id };
    const { registerPropertyRoutes } = await import("../../server/routes-properties");
    app = express();
    app.use(express.json());
    registerPropertyRoutes(app);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { eq } = await import("drizzle-orm");
    const { activityEvents, activityLog, auditLog, deals, dueDiligenceChecklists, organizations, properties } = await import("@shared/schema");
    for (const table of [dueDiligenceChecklists, auditLog, activityLog, activityEvents, deals, properties]) {
      await db.delete(table).where(eq(table.organizationId, h.org.id)).catch(() => undefined);
    }
    await db.delete(organizations).where(eq(organizations.id, h.org.id)).catch(() => undefined);
    await pool.end();
  });

  let n = 0;
  const addProperty = async (extra: Record<string, unknown> = {}) => {
    const { db } = await import("../../server/db");
    const { properties } = await import("@shared/schema");
    const [p] = await db.insert(properties).values({
      organizationId: h.org.id, apn: `${tag}-${++n}`, county: "Navajo", state: "AZ", sizeAcres: "10", ...extra,
    } as never).returning();
    return p;
  };
  const read = async (id: number) => {
    const { storage } = await import("../../server/storage");
    return (await storage.getProperty(h.org.id, id))!;
  };

  it("PUT with one field changes that field and no other", async () => {
    const before = await addProperty({
      status: "owned", address: "1 Test Rd", zoning: "RU-5", purchasePrice: "900", listPrice: "5000", description: "Desert lot",
      purchaseDate: new Date("2026-03-01T12:00:00Z"), dueDiligenceData: { researchNotes: "note", distress: { probate: true } },
    });
    const res = await request(app).put(`/api/properties/${before.id}`).send({ sizeAcres: "12.5" });
    expect(res.status, res.text).toBe(200);
    const after = await read(before.id);
    expect(after).toEqual({ ...before, sizeAcres: "12.5", updatedAt: after.updatedAt });
  });

  it("purchase date, list price, sold price and sold date are stored; null clears one", async () => {
    const p = await addProperty({ status: "sold" });
    const res = await request(app).put(`/api/properties/${p.id}`).send({
      purchaseDate: "2026-03-01T12:00:00.000Z", soldDate: "2026-12-20T12:00:00.000Z", listPrice: "9000", soldPrice: "8500",
    });
    expect(res.status, res.text).toBe(200);
    let after = await read(p.id);
    expect(after.purchaseDate?.toISOString()).toBe("2026-03-01T12:00:00.000Z");
    expect(after.soldDate?.toISOString()).toBe("2026-12-20T12:00:00.000Z");
    expect([after.listPrice, after.soldPrice]).toEqual(["9000", "8500"]);
    expect((await request(app).put(`/api/properties/${p.id}`).send({ soldDate: null })).status).toBe(200);
    after = await read(p.id);
    expect(after.soldDate).toBeNull();
    expect(after.purchaseDate).not.toBeNull();
    expect((await request(app).put(`/api/properties/${p.id}`).send({ soldDate: "not a date" })).status).toBe(400);
  });

  it("the Pursue decision and the research notes do not overwrite each other", async () => {
    const p = await addProperty({ dueDiligenceData: { distress: { probate: true } } });
    await request(app).put(`/api/properties/${p.id}`).send({ status: "due_diligence", dueDiligenceData: { verdictDecision: "pursue" } });
    await request(app).put(`/api/properties/${p.id}`).send({ dueDiligenceData: { researchNotes: "Road washed out" } });
    const after = await read(p.id);
    expect(after.status).toBe("due_diligence");
    expect(after.dueDiligenceData).toEqual({ distress: { probate: true }, verdictDecision: "pursue", researchNotes: "Road washed out" });
  });

  it.each(["prospect", "available", "closing"])("an acquisition closing on a parcel saved as %s makes it owned", async (status) => {
    const { db } = await import("../../server/db");
    const { deals } = await import("@shared/schema");
    const { storage } = await import("../../server/storage");
    const p = await addProperty({ status });
    const [d] = await db.insert(deals).values({ organizationId: h.org.id, propertyId: p.id, type: "acquisition", status: "in_escrow" } as never).returning();
    await storage.updateDeal(d.id, { status: "closed" } as never, undefined as never, h.org.id);
    expect((await read(p.id)).status).toBe("owned");
  });

  it.each(["listed", "sold"])("and leaves a %s one alone", async (status) => {
    const { db } = await import("../../server/db");
    const { deals } = await import("@shared/schema");
    const { storage } = await import("../../server/storage");
    const p = await addProperty({ status });
    const [d] = await db.insert(deals).values({ organizationId: h.org.id, propertyId: p.id, type: "acquisition", status: "in_escrow" } as never).returning();
    await storage.updateDeal(d.id, { status: "closed" } as never, undefined as never, h.org.id);
    expect((await read(p.id)).status).toBe(status);
  });

  it("a checklist's saved percentage does not count a pass nobody answered", async () => {
    const { storage } = await import("../../server/storage");
    const p = await addProperty();
    const checklist = (await storage.getOrCreateDueDiligenceChecklist(h.org.id, p.id))!;
    const items = checklist.items!.map((i) => (i.id === "tax-back" ? { ...i, status: "passed", notes: "No back taxes" } : i));
    expect((await storage.updateDueDiligenceChecklist(checklist.id, { items }, h.org.id)).completedPercent).toBe(0);
    const confirmed = items.map((i) => (i.id === "tax-back" ? { ...i, autoVerified: false } : i));
    expect((await storage.updateDueDiligenceChecklist(checklist.id, { items: confirmed }, h.org.id)).completedPercent).toBe(6);
  });
});
