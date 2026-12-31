/**
 * The three places that still left a flip's costs out: the Portfolio P&L
 * report, the "Gain" on a sold property, and the return learned from a closed
 * deal. One house: bought for $130,000, $82,350 recorded on it, sold for
 * $230,000, so it made $17,650. SYNTHETIC data only.
 */
import express from "express";
import rateLimit from "express-rate-limit";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("rehabCostsElsewhere.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAuthenticated: (req: { user?: unknown; headers: Record<string, unknown> }, _res: unknown, next: () => void) => {
    req.user = { id: req.headers["x-test-user"] };
    next();
  },
}));

const tag = `rce${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

describe.runIf(realDbAvailable)("a flip's costs come off everywhere — real database", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let pnl: typeof import("../../server/services/portfolioPnl").getPortfolioPnl;
  const orgs: number[] = [];

  async function newOrg() {
    const user = `${tag}-${orgs.length}`;
    const [org] = await db.insert(s.organizations).values({ name: user, slug: user, ownerId: user, timezone: "America/New_York" }).returning();
    await db.insert(s.teamMembers).values({ organizationId: org.id, userId: user, displayName: "Dana Owner", role: "owner" });
    orgs.push(org.id);
    return { orgId: org.id, user };
  }
  async function house(orgId: number, over: Partial<typeof s.properties.$inferInsert> = {}) {
    const [p] = await db.insert(s.properties).values({
      organizationId: orgId, apn: `${tag}-${Math.random()}`, county: "Fulton", state: "GA", sizeAcres: "0.2",
      status: "sold", purchasePrice: "130000", soldPrice: "230000", soldDate: new Date("2026-02-10T00:00:00Z"), ...over,
    }).returning();
    return p.id;
  }
  async function deal(orgId: number, propertyId: number, type: "acquisition" | "disposition", price: string | null, day: string, closingCosts: string | null = null) {
    const [d] = await db.insert(s.deals).values({
      organizationId: orgId, propertyId, type, status: "closed", acceptedAmount: price, closingCosts, closingDate: new Date(`${day}T00:00:00Z`),
    }).returning();
    return d.id;
  }
  /** $60,000 of work, $3,750 of holding, $16,000 of selling costs. */
  async function project(orgId: number, propertyId: number, over: Partial<typeof s.rehabs.$inferInsert> = {}, holding = true) {
    const [r] = await db.insert(s.rehabs).values({
      organizationId: orgId, propertyId, name: "12 Elm", status: "closed", purchasePriceCents: 13_000_000, purchaseClosingCents: 260_000,
      realizedSalePriceCents: 23_000_000, realizedSellingCostsCents: 1_600_000, realizedClosingDate: "2026-02-10", realizedRecordedAt: new Date(), realizedRecordedBy: "x", ...over,
    }).returning();
    await db.insert(s.rehabLineItems).values([
      { organizationId: orgId, rehabId: r.id, category: "kitchen", scope: "Kitchen", spentCents: 4_000_000 },
      { organizationId: orgId, rehabId: r.id, category: "roof", scope: "Roof", spentCents: 2_000_000 },
    ]);
    if (holding) await db.insert(s.rehabHoldingCostEntries).values({ organizationId: orgId, rehabId: r.id, entryDate: "2025-12-20", category: "interest", amountCents: 375_000, recordedBy: "x" });
    return r.id;
  }
  const year = (orgId: number, y: number) => pnl(orgId, `${y}-01-01`, `${y}-12-31`);
  const get = (user: string, url: string) => request(app).get(url).set("x-test-user", user);

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    pnl = (await import("../../server/services/portfolioPnl")).getPortfolioPnl;
    app = express();
    app.use(rateLimit({ windowMs: 60_000, limit: 10_000 }));
    app.use(express.json());
    (await import("../../server/routes-properties")).registerPropertyRoutes(app);
  });
  afterAll(async () => {
    await deleteOrgRows(db, orgs).catch(() => undefined);
    await (await import("../../server/db")).pool.end();
  });

  it("the report takes the whole project off in the year the sale closed", async () => {
    const { orgId } = await newOrg();
    const id = await house(orgId);
    // The purchase deal repeats the closing costs the project already has.
    await deal(orgId, id, "acquisition", "130000", "2025-11-10", "2600");
    await deal(orgId, id, "disposition", "230000", "2026-02-10");
    await project(orgId, id);

    const bought = await year(orgId, 2025);
    expect(bought.totals).toMatchObject({ acquisitionCost: 130_000, otherCosts: 0, netProfit: -130_000 });
    const sold = await year(orgId, 2026);
    expect(sold.totals).toMatchObject({ saleProceeds: 230_000, otherCosts: 82_350, totalRevenue: 230_000, netProfit: 147_650 });
    expect(sold.periods).toEqual([expect.objectContaining({ label: "2026-Q1", otherCosts: 82_350, grossProfit: 230_000, netProfit: 147_650 })]);
    expect(sold.rehabs).toEqual({ soldWithCostsMissing: 0, missing: [], notCountedYet: 0 });

    const both = await pnl(orgId, "2025-01-01", "2026-12-31");
    expect(both.totals.netProfit).toBe(17_650);
    expect(both.totals.cocReturn).toBeCloseTo(17_650 / 212_350, 10);
    // $130,000 out, $147,650 back 92 days later.
    expect(both.totals.irr).toBeCloseTo(Math.pow(147_650 / 130_000, 365 / 92) - 1, 5);
  });

  it("closing costs written only on the deals come off on their own days, and what nobody recorded is named", async () => {
    const { orgId } = await newOrg();
    const id = await house(orgId);
    await deal(orgId, id, "acquisition", "130000", "2025-11-10", "2600");
    await deal(orgId, id, "disposition", "230000", "2026-02-10", "1500");
    await project(orgId, id, { purchaseClosingCents: null, realizedSellingCostsCents: null, realizedRecordedAt: null }, false);
    expect((await year(orgId, 2025)).totals).toMatchObject({ otherCosts: 2_600, netProfit: -132_600 });
    const sold = await year(orgId, 2026);
    expect(sold.totals.otherCosts).toBe(61_500);
    expect(sold.rehabs).toEqual({ soldWithCostsMissing: 1, missing: ["holding costs", "selling costs"], notCountedYet: 0 });
  });

  it("land with no project: its closing costs come off, and nothing is said about a rehab", async () => {
    const { orgId } = await newOrg();
    const id = await house(orgId);
    await deal(orgId, id, "acquisition", "10000", "2026-03-01", "500");
    await deal(orgId, id, "disposition", "30000", "2026-05-01", "700");
    const r = await year(orgId, 2026);
    expect(r.totals).toMatchObject({ acquisitionCost: 10_000, saleProceeds: 30_000, otherCosts: 1_200, netProfit: 18_800 });
    expect(r.periods.map((p) => [p.label, p.grossProfit, p.netProfit])).toEqual([["2026-Q1", -10_000, -10_500], ["2026-Q2", 30_000, 29_300]]);
    expect(r.rehabs).toEqual({ soldWithCostsMissing: 0, missing: [], notCountedYet: 0 });
  });

  it("a project with no closed sale is in no year and is added up on its own", async () => {
    const { orgId } = await newOrg();
    const other = await newOrg();
    const unsold = { realizedSalePriceCents: null, realizedSellingCostsCents: null, realizedClosingDate: null, realizedRecordedAt: null, realizedRecordedBy: null };
    const id = await house(orgId, { status: "owned", soldPrice: null, soldDate: null });
    await deal(orgId, id, "acquisition", "130000", "2026-01-10");
    await project(orgId, id, unsold);
    await project(orgId, await house(orgId, { status: "deleted" }), unsold);
    await project(other.orgId, await house(other.orgId), unsold);
    let r = await year(orgId, 2026);
    expect(r.totals).toMatchObject({ otherCosts: 0, netProfit: -130_000 });
    expect(r.rehabs).toEqual({ soldWithCostsMissing: 0, missing: [], notCountedYet: 66_350 });

    // A sale deal with no price counts no sale, so the costs stay out with it.
    await deal(orgId, id, "disposition", null, "2026-06-01");
    r = await year(orgId, 2026);
    expect(r.totals.otherCosts).toBe(0);
    expect(r.rehabs.notCountedYet).toBe(66_350);
  });

  it("a house sold twice has its project taken off once, on the later sale", async () => {
    const { orgId } = await newOrg();
    const id = await house(orgId);
    await deal(orgId, id, "disposition", "100000", "2025-02-01");
    await deal(orgId, id, "disposition", "230000", "2026-02-10");
    await project(orgId, id);
    expect((await year(orgId, 2025)).totals.otherCosts).toBe(0);
    expect((await year(orgId, 2026)).totals.otherCosts).toBe(82_350);
  });

  it("the property's own page is given what the sale made, and only its own organization's", async () => {
    const { orgId, user } = await newOrg();
    const other = await newOrg();
    // Another house's closing costs are not this one's.
    await deal(orgId, await house(orgId), "acquisition", "50000", "2025-01-01", "9999");
    const id = await house(orgId);
    const bare = (await get(user, `/api/properties/${id}/sale-result`).expect(200)).body;
    expect(bare).toEqual({ sale: { basis: "price_only", cents: 10_000_000, missing: [] } });

    await deal(orgId, id, "acquisition", "130000", "2025-11-10", "2600");
    await project(orgId, id, { purchaseClosingCents: null });
    // The closing costs are on the deal only: they still count.
    expect((await get(user, `/api/properties/${id}/sale-result`).expect(200)).body).toEqual({ sale: { basis: "all_costs", cents: 1_765_000, missing: [] } });

    const unsold = await house(orgId, { status: "owned", soldPrice: null, soldDate: null });
    expect((await get(user, `/api/properties/${unsold}/sale-result`).expect(200)).body).toEqual({ sale: null });
    const noCost = await house(orgId, { purchasePrice: null });
    expect((await get(user, `/api/properties/${noCost}/sale-result`).expect(200)).body).toEqual({ sale: null });
    await get(other.user, `/api/properties/${id}/sale-result`).expect(404);
    await get(user, "/api/properties/nope/sale-result").expect(404);
  });

  it("the return learned from the closed deal counts the project too", async () => {
    const { orgId } = await newOrg();
    const id = await house(orgId);
    const buy = await deal(orgId, id, "acquisition", "130000", "2025-11-10");
    const sale = await deal(orgId, id, "disposition", "230000", "2026-02-10");
    await project(orgId, id);
    const { dealPatternCloningService } = await import("../../server/services/dealPatternCloning");
    vi.spyOn(dealPatternCloningService, "generateEmbedding").mockResolvedValue(null);
    for (const dealId of [buy, sale]) {
      const learned = await dealPatternCloningService.recordPatternFromClosedDeal(orgId, dealId);
      expect(Number(learned?.profitAmount)).toBe(17_650);
      expect(Number(learned?.roiPercent)).toBeCloseTo((17_650 / 212_350) * 100, 6);
      expect(learned?.outcome).toBe("partial_success");
      expect((learned?.fingerprint as { deal: { finalMargin?: number } }).deal.finalMargin).toBeCloseTo((17_650 / 212_350) * 100, 6);
    }
  });
});
