/**
 * The command palette's recent items leave deleted properties and deals out.
 *
 * Properties and deals are soft-deleted by status: deleteProperty sets the
 * property and its deals to "deleted", bulkDeleteDeals sets deals to
 * "deleted", and both stamp updatedAt. GET /api/recent-items (the command
 * palette's "Recent" group) ordered each type by updatedAt with no status
 * predicate, so the property or deal just deleted came FIRST in the palette.
 *
 * Each type now reads its list's own rule: getProperties' status != 'deleted',
 * getDeals' ADMINISTRATIVE_DEAL_STATUSES. Leads already read deletedAt.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: any, _res: any, next: any) => next() }));

useRealDb("recentItemsDeleted");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

type Recent = {
  leads: { id: number }[];
  properties: { id: number; name: string }[];
  deals: { id: number }[];
};

describeReal("recent items leave deleted properties and deals out (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let storage: typeof import("../../server/storage").storage;
  let bookOrg = 0;
  let otherOrg = 0;
  const live = { properties: [] as number[], deals: [] as number[] };
  let otherPropertyId = 0;

  const recent = async (org: number): Promise<Recent> => {
    const { registerOrganizationRoutes } = await import("../../server/routes-organization");
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.organization = { id: org, name: "Recent items", settings: {} };
      req.organizationId = org;
      req.user = { id: "recent-items-user" };
      next();
    });
    registerOrganizationRoutes(app);
    const res = await request(app).get("/api/recent-items");
    expect(res.status).toBe(200);
    return res.body as Recent;
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    const newOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Recent items ${tag} ${suffix}`, slug: `recent-items-${tag}-${suffix}`, ownerId: `recent-items-${tag}-${suffix}` })
          .returning()
      )[0].id;
    bookOrg = await newOrg("book");
    otherOrg = await newOrg("other");

    const newProperty = async (org: number, n: number) =>
      (
        await db
          .insert(schema.properties)
          .values({ organizationId: org, apn: `RI-${suffix}-${org}-${n}`, address: `${n} Recent Rd`, state: "TX", county: "Travis", sizeAcres: "1", status: "owned" } as any)
          .returning()
      )[0].id as number;
    const newDeal = async (org: number, propertyId: number) =>
      (
        await db
          .insert(schema.deals)
          .values({ organizationId: org, propertyId, type: "acquisition", status: "negotiating" } as any)
          .returning()
      )[0].id as number;

    // Six live properties, each with one live deal: more than the palette's
    // five per type, so a deleted row that leads the order displaces a live one.
    for (let n = 1; n <= 6; n++) {
      const p = await newProperty(bookOrg, n);
      live.properties.push(p);
      live.deals.push(await newDeal(bookOrg, p));
    }
    // A property deleted through the product's own path: its deal goes with it.
    const doomedProperty = await newProperty(bookOrg, 7);
    await newDeal(bookOrg, doomedProperty);
    // A deal on a live property, deleted through the product's own bulk path.
    const doomedDeal = await newDeal(bookOrg, live.properties[0]);
    // The deletions happen last, so they carry the newest updatedAt.
    await new Promise((r) => setTimeout(r, 20));
    await storage.deleteProperty(doomedProperty, bookOrg);
    await storage.bulkDeleteDeals(bookOrg, [doomedDeal]);

    otherPropertyId = await newProperty(otherOrg, 1);
    await newDeal(otherOrg, otherPropertyId);
  });

  afterAll(async () => {
    if (!db) return;
    const orgs = [bookOrg, otherOrg].filter(Boolean);
    await db.delete(schema.deals).where(drizzle.inArray(schema.deals.organizationId, orgs));
    await db.delete(schema.properties).where(drizzle.inArray(schema.properties.organizationId, orgs));
    await db.delete(schema.organizations).where(drizzle.inArray(schema.organizations.id, orgs));
  });

  it("the deletions really happened through the product's paths", async () => {
    const rows = await db
      .select({ status: schema.deals.status })
      .from(schema.deals)
      .where(drizzle.eq(schema.deals.organizationId, bookOrg));
    expect(rows.filter((r: any) => r.status === "deleted")).toHaveLength(2);
    const props = await db
      .select({ status: schema.properties.status })
      .from(schema.properties)
      .where(drizzle.eq(schema.properties.organizationId, bookOrg));
    expect(props.filter((r: any) => r.status === "deleted")).toHaveLength(1);
  });

  it("lists five live properties and no deleted one", async () => {
    const r = await recent(bookOrg);
    expect(r.properties).toHaveLength(5);
    for (const p of r.properties) expect(live.properties).toContain(p.id);
  });

  it("lists five live deals and no deleted one", async () => {
    const r = await recent(bookOrg);
    expect(r.deals).toHaveLength(5);
    for (const d of r.deals) expect(live.deals).toContain(d.id);
  });

  it("every item it lists is one the list reads would show", async () => {
    const r = await recent(bookOrg);
    const listedProperties = new Set((await storage.getProperties(bookOrg)).map((p: any) => p.id));
    const listedDeals = new Set((await storage.getDeals(bookOrg)).map((d: any) => d.id));
    for (const p of r.properties) expect(listedProperties.has(p.id)).toBe(true);
    for (const d of r.deals) expect(listedDeals.has(d.id)).toBe(true);
  });

  it("reads one org", async () => {
    const r = await recent(otherOrg);
    expect(r.properties.map((p) => p.id)).toEqual([otherPropertyId]);
    expect(r.deals).toHaveLength(1);
  });
});
