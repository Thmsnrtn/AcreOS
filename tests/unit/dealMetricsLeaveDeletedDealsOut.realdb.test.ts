/**
 * The analytics page's deal figures leave deleted deals out.
 *
 * A deleted deal is not removed: `bulkDeleteDeals` and `deleteProperty`'s
 * cascade set its status to "deleted". `getDealMetrics` (GET
 * /api/analytics/deals, the analytics page behind the Finance door) read every
 * row of the org, so a deleted deal:
 *   - counted in "Total deals";
 *   - drew its own "deleted" bar, with its accepted amounts, in the
 *     pipeline-by-stage chart, and a "deleted" row in the CSV export;
 *   - moved "Average deal value" (its amount in the sum, its row in the count).
 *     That figure became the average purchase price on 2026-12-31.
 *
 * The figures now leave `ADMINISTRATIVE_DEAL_STATUSES` out, the deals list's
 * own rule (dealRepo.getDeals / getDealsPaginated), so "Total deals" is the
 * number of deals the Deals door lists. Legacy `closing` rows still count.
 *
 * The book org holds, live: 2 closed ($100,000 and $200,000), 1 legacy
 * closing ($70,000), 1 in escrow ($50,000), 3 negotiating with no accepted
 * amount and 1 cancelled. That is 8 deals worth $420,000. It also holds 4
 * deleted deals at $1,000,000 each, one of them deleted after it closed.
 * Another org holds 3 negotiating deals.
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

useRealDb("dealMetricsDeleted");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

type Metrics = {
  totalDeals: number;
  wonDeals: number;
  lostDeals: number;
  winRate: number;
  dealsByStage: { stage: string; count: number; value: number }[];
  avgPurchasePrice: number | null;
  avgSalePrice: number | null;
};

describeReal("deal metrics leave deleted deals out (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let bookOrg = 0;
  let otherOrg = 0;
  let deletedOnlyOrg = 0;

  const metrics = async (org: number): Promise<Metrics> => {
    const { registerAnalyticsRoutes } = await import("../../server/routes-analytics");
    const app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.organization = { id: org, name: "Deal metrics", settings: {} };
      req.organizationId = org;
      req.user = { id: "deal-metrics-user" };
      next();
    });
    registerAnalyticsRoutes(app);
    const res = await request(app).get("/api/analytics/deals?range=30d");
    expect(res.status).toBe(200);
    return res.body as Metrics;
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    const newOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Deal metrics ${tag} ${suffix}`, slug: `deal-metrics-${tag}-${suffix}`, ownerId: `deal-metrics-${tag}-${suffix}` })
          .returning()
      )[0].id;
    bookOrg = await newOrg("book");
    otherOrg = await newOrg("other");
    deletedOnlyOrg = await newOrg("deleted-only");

    const propertyFor = async (org: number) =>
      (
        await db
          .insert(schema.properties)
          .values({ organizationId: org, apn: `DM-${suffix}-${org}`, state: "TX", county: "Travis", sizeAcres: "1", status: "owned" } as any)
          .returning()
      )[0].id;
    const bookProperty = await propertyFor(bookOrg);
    const otherProperty = await propertyFor(otherOrg);
    const deletedOnlyProperty = await propertyFor(deletedOnlyOrg);

    const deal = (org: number, propertyId: number, status: string, acceptedAmount: string | null = null) => ({
      organizationId: org,
      propertyId,
      type: "acquisition",
      status,
      acceptedAmount,
    });
    await db.insert(schema.deals).values([
      deal(bookOrg, bookProperty, "closed", "100000"),
      deal(bookOrg, bookProperty, "closed", "200000"),
      deal(bookOrg, bookProperty, "closing", "70000"),
      deal(bookOrg, bookProperty, "in_escrow", "50000"),
      deal(bookOrg, bookProperty, "negotiating"),
      deal(bookOrg, bookProperty, "negotiating"),
      deal(bookOrg, bookProperty, "negotiating"),
      deal(bookOrg, bookProperty, "cancelled"),
      ...Array.from({ length: 4 }, () => deal(bookOrg, bookProperty, "deleted", "1000000")),
      ...Array.from({ length: 3 }, () => deal(otherOrg, otherProperty, "negotiating", "5000")),
      ...Array.from({ length: 2 }, () => deal(deletedOnlyOrg, deletedOnlyProperty, "deleted", "250000")),
    ] as any);
  });

  afterAll(async () => {
    if (!db) return;
    const orgs = [bookOrg, otherOrg, deletedOnlyOrg].filter(Boolean);
    await db.delete(schema.deals).where(drizzle.inArray(schema.deals.organizationId, orgs));
    await db.delete(schema.properties).where(drizzle.inArray(schema.properties.organizationId, orgs));
    await db.delete(schema.organizations).where(drizzle.inArray(schema.organizations.id, orgs));
  });

  it("counts the funnel deals only, legacy closing included", async () => {
    const m = await metrics(bookOrg);
    expect(m.totalDeals).toBe(8);
    expect(m.wonDeals).toBe(2);
    expect(m.lostDeals).toBe(1);
    expect(m.winRate).toBe(66.7);
  });

  it("draws no deleted stage, and each live stage carries its own count and value", async () => {
    const m = await metrics(bookOrg);
    const byStage = Object.fromEntries(m.dealsByStage.map((s) => [s.stage, { count: s.count, value: s.value }]));
    expect(Object.keys(byStage).sort()).toEqual(["cancelled", "closed", "closing", "in_escrow", "negotiating"]);
    expect(byStage.closed).toEqual({ count: 2, value: 300000 });
    expect(byStage.closing).toEqual({ count: 1, value: 70000 });
    expect(byStage.in_escrow).toEqual({ count: 1, value: 50000 });
    expect(byStage.negotiating).toEqual({ count: 3, value: 0 });
    expect(byStage.cancelled).toEqual({ count: 1, value: 0 });
  });

  // Until 2026-12-31 this was one average over every live deal ($52,500). It is
  // now the average price paid, so the four deleted $1,000,000 deals would move it.
  it("averages the price paid over the closed purchases, legacy closing included: $370,000 across 3 deals", async () => {
    const m = await metrics(bookOrg);
    expect(m.avgPurchasePrice).toBe(123333.33);
    expect(m.avgSalePrice).toBeNull();
  });

  it("an org whose only deals are deleted reads as having none", async () => {
    const m = await metrics(deletedOnlyOrg);
    expect(m.totalDeals).toBe(0);
    expect(m.dealsByStage).toEqual([]);
    expect(m.avgPurchasePrice).toBeNull();
  });

  it("counts the deals the deals list shows, by the list's own read", async () => {
    const { storage } = await import("../../server/storage");
    for (const org of [bookOrg, deletedOnlyOrg, otherOrg]) {
      const listed = await storage.getDeals(org);
      const page = await storage.getDealsPaginated(org, { page: 1, pageSize: 50, sortBy: "createdAt", sortOrder: "desc" });
      const m = await metrics(org);
      expect(m.totalDeals).toBe(listed.length);
      expect(m.totalDeals).toBe(page.total);
      expect(m.dealsByStage.reduce((n, s) => n + s.count, 0)).toBe(listed.length);
    }
  });

  it("reads one org: another org's deals are not counted", async () => {
    const m = await metrics(otherOrg);
    expect(m.totalDeals).toBe(3);
    expect(m.dealsByStage).toEqual([{ stage: "negotiating", count: 3, value: 15000 }]);
  });
});
