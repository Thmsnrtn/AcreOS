/**
 * Editing a property's coordinates puts its flood, wetlands, soil and EPA
 * checks back to "needs a check": what they found was about the old point.
 * Real handlers, REAL database, SYNTHETIC data, own organization.
 */
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { applyLookups, setItemStatus, type DiligenceItem } from "@shared/diligence/checklistLookups";

useRealDb("movedPropertyNeedsNewChecks.realdb.test.ts");

const h = vi.hoisted(() => ({ org: { id: 0 } }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => { req.user = { id: "mpnc" }; n(); } }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (req: object, _s: unknown, n: () => void) => { Object.assign(req, { organization: h.org, organizationId: h.org.id }); n(); } }));
vi.mock("../../server/utils/permissions", () => ({ requirePermission: () => (_q: unknown, _s: unknown, n: () => void) => n(), attachPermissionContext: () => (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../server/services/usageLimits", () => ({ checkUsageLimit: async () => ({ allowed: true, current: 0, limit: null }) }));
vi.mock("../../server/services/propertyEvents", () => ({ emitPropertyCreated: vi.fn(), emitPropertyStatusChanged: vi.fn() }));
vi.mock("../../server/services/data-cache/observation-log", () => ({ recordParcelObservations: vi.fn(async () => undefined) }));
vi.mock("../../server/services/activation", () => ({ recordActivationEventAsync: vi.fn() }));

const tag = `mpnc${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const NOW = "2026-12-01T00:00:00.000Z";
const MOVED = /location changed since this was looked up/;
let app: express.Express;

describe.runIf(realDbAvailable)("moving a property — real database", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    h.org.id = (await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning())[0].id;
    const { registerPropertyRoutes } = await import("../../server/routes-properties");
    app = express();
    app.use(express.json());
    registerPropertyRoutes(app);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { eq } = await import("drizzle-orm");
    const { activityEvents, activityLog, auditLog, dueDiligenceChecklists, organizations, properties } = await import("@shared/schema");
    for (const table of [dueDiligenceChecklists, auditLog, activityLog, activityEvents, properties]) {
      await db.delete(table).where(eq(table.organizationId, h.org.id)).catch(() => undefined);
    }
    await db.delete(organizations).where(eq(organizations.id, h.org.id)).catch(() => undefined);
    await pool.end();
  });

  /** A property at (35.10, -110) whose lookups all answered; everything else decided by a person. */
  async function checkedProperty() {
    const { db } = await import("../../server/db");
    const { properties } = await import("@shared/schema");
    const { storage } = await import("../../server/storage");
    const [p] = await db.insert(properties).values({ organizationId: h.org.id, apn: tag, county: "Navajo", state: "AZ", sizeAcres: "10", latitude: "35.10", longitude: "-110" } as never).returning();
    const list = (await storage.getOrCreateDueDiligenceChecklist(h.org.id, p.id))!;
    let items: DiligenceItem[] = applyLookups(list.items ?? [], [
      { type: "flood", result: { status: "mapped", zone: "Zone X", riskLevel: "low", source: "FEMA NFHL" } },
      { type: "wetlands", result: { hasWetlands: false, source: "NWI" } },
      { type: "soil", result: { soilType: "Loam", suitability: "good", source: "USDA" } },
      { type: "tax", result: { backTaxes: 0, lastPaidDate: "2026-01-01", taxSaleStatus: "none", source: "County" } },
    ], NOW);
    // A person's own decision, over what the soil lookup said.
    items = setItemStatus(items, "env-soil", "failed", NOW);
    for (const i of items) if (i.status === "pending") items = setItemStatus(items, i.id, "passed", NOW);
    await storage.updateDueDiligenceChecklist(list.id, { items } as never, h.org.id);
    return p.id;
  }
  const checklist = async (propertyId: number) => {
    const { storage } = await import("../../server/storage");
    const list = (await storage.getDueDiligenceChecklist(h.org.id, propertyId))!;
    return { list, item: (id: string) => list.items!.find((i) => i.id === id)! };
  };
  const put = (id: number, body: object) => request(app).put(`/api/properties/${id}`).send(body);

  it("new coordinates reopen the flood and wetlands checks and say why", async () => {
    const id = await checkedProperty();
    const before = await checklist(id);
    expect([before.item("env-flood").status, before.list.status, before.list.completedPercent]).toEqual(["passed", "completed", 100]);

    expect((await put(id, { latitude: "35.2" })).status).toBe(200);
    const { list, item } = await checklist(id);
    for (const reopened of ["env-flood", "env-wetlands"]) {
      expect(item(reopened).status).toBe("pending");
      expect(item(reopened).lookupNote).toMatch(MOVED);
      expect(item(reopened).researchData).toBeUndefined();
      expect(item(reopened).verifiedAt).toBeUndefined();
    }
    expect([list.status, list.completedAt]).toEqual(["in_progress", null]);
    expect(list.completedPercent).toBeLessThan(100);
  });

  it("a person's own decision stays, without the old point's reading beside it; tax is untouched", async () => {
    const id = await checkedProperty();
    const taxBefore = (await checklist(id)).item("tax-back");
    await put(id, { longitude: "-111" });
    const { item } = await checklist(id);
    expect(item("env-soil").status).toBe("failed");
    expect(item("env-soil").lookupNote).toMatch(MOVED);
    expect(item("env-soil").researchData).toBeUndefined();
    expect(item("tax-back")).toEqual(taxBefore);
  });

  it("the same place written differently, or another field, changes nothing", async () => {
    const id = await checkedProperty();
    const before = (await checklist(id)).list;
    expect((await put(id, { latitude: "35.1", longitude: "-110.0", sizeAcres: "12" })).status).toBe(200);
    expect((await put(id, { address: "1 Test Rd" })).status).toBe(200);
    expect((await checklist(id)).list).toEqual(before);
  });
});
