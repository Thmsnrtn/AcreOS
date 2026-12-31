/**
 * A wholesaler's assignment fees are income in both profit reports, once each.
 *
 * Finance showed the fees; the Portfolio P&L, the profit by business line and
 * Pax's answer left them out, so a wholesaler who assigned a contract for a
 * $10,000 fee read a profit of $0. All four now read one function
 * (server/storage/assignmentFees.ts). Every case below asks all four, through
 * the real routes and a real database, and requires them to agree.
 *
 * The main danger is counting the same money twice: the fee, and the price of
 * the deal the assignment is on or of a second deal entered for the same trade.
 *
 * SYNTHETIC data only. Skips without ACREOS_REAL_DATABASE_URL.
 */
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("assignmentFeesAreIncome.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (original) => ({
  ...(await original<typeof import("../../server/auth")>()),
  isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
const ACTING = vi.hoisted(() => ({ org: {} as object }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: object, _res: unknown, next: () => void) => {
    const org = ACTING.org as { id: number };
    Object.assign(req, { organization: org, organizationId: org.id, user: { id: "u1" }, permissionContext: { role: "owner" } });
    next();
  },
}));

const tag = `afi${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const NOW = new Date("2026-12-20T18:00:00Z");
const TODAY = new Date("2026-12-20T00:00:00Z");

describe.runIf(realDbAvailable)("assignment fees are income, once — real database", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  type Org = typeof s.organizations.$inferSelect;
  const orgs: number[] = [];

  async function newOrg(timezone = "UTC"): Promise<Org> {
    const slug = `${tag}-${orgs.length}`;
    const [org] = await db.insert(s.organizations).values({ name: slug, slug, ownerId: slug, timezone }).returning();
    orgs.push(org.id);
    return org;
  }
  async function newParcel(org: Org, apn = `${tag}-${Math.random()}`) {
    const [p] = await db.insert(s.properties).values({ organizationId: org.id, apn, county: "Navajo", state: "AZ", sizeAcres: "10", status: "prospect" }).returning();
    return p.id;
  }
  async function newDeal(org: Org, over: Partial<typeof s.deals.$inferInsert> = {}) {
    const [d] = await db.insert(s.deals).values({
      organizationId: org.id, propertyId: over.propertyId ?? await newParcel(org), type: "acquisition", status: "closed",
      acceptedAmount: "80000", closingDate: TODAY, ...over,
    }).returning();
    return d;
  }
  async function assign(org: Org, dealId: number, status: "draft" | "sent_for_signature" | "signed" | "cancelled" = "signed", feeCents = 1_000_000) {
    await db.insert(s.contractAssignments).values({ organizationId: org.id, dealId, endBuyerName: "Cash Buyer LLC", assignmentFeeCents: feeCents, status });
  }
  const get = async (org: Org, path: string) => {
    ACTING.org = org;
    const res = await request(app).get(path);
    expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(200);
    return res.body;
  };

  /** The same question to all four, in dollars. */
  async function ask(org: Org, year = 2026) {
    const { report } = await get(org, `/api/portfolio-pnl/${year}`);
    const finance = (await get(org, "/api/finance/portfolio-summary")).assignmentFees;
    const { aggregateMultiVerticalPnL } = await import("../../server/services/multiVerticalPnL");
    const land = (await aggregateMultiVerticalPnL(org.id)).verticals.find((v) => v.vertical === "land")!;
    const { readFinanceSummaryForPax } = await import("../../server/services/paxAccountReads");
    const pax = await readFinanceSummaryForPax(org.id, { period: year === 2026 ? "this_year" : "last_year" });
    return {
      fees: { pnl: report.totals.assignmentFees, line: (land.assignmentFeesCents ?? NaN) / 100, finance: finance.mtdClosedFees, pax: pax.assignmentFeesRecorded.total },
      sales: report.totals.saleProceeds, cost: report.totals.acquisitionCost, net: report.totals.netProfit,
      report, finance, land,
    };
  }
  const everywhere = (dollars: number) => ({ pnl: dollars, line: dollars, finance: dollars, pax: dollars });

  beforeAll(async () => {
    s = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    const { clock } = await import("../../server/utils/clock");
    vi.spyOn(clock, "now").mockImplementation(() => new Date(NOW));
    app = express();
    app.use(express.json());
    (await import("../../server/routes-finance")).registerFinanceRoutes(app);
    app.use("/api/portfolio-pnl", (await import("../../server/routes-portfolio-pnl")).default);
    (await import("../../server/routes-wholesaler-dashboard")).registerWholesalerDashboardRoutes(app);
  });
  afterAll(async () => {
    vi.restoreAllMocks();
    await deleteOrgRows(db, orgs).catch(() => undefined);
    await (await import("../../server/db")).pool.end();
  });

  // Founder decision 2026-12-30: one fee per deal, the latest signed one, everywhere it is shown.
  it("the dashboard shows Finance's fee, even when the recorded sale named an earlier assignment", async () => {
    const org = await newOrg();
    const closed = await newDeal(org);
    await assign(org, closed.id, "signed", 900_000);
    await assign(org, closed.id, "signed", 1_200_000);
    await assign(org, closed.id, "cancelled", 5_000_000);
    const [decision] = await db.insert(s.decisionSnapshots).values({
      organizationId: org.id, subjectType: "property", subjectId: closed.propertyId, kind: "offer", choice: "assign", rationale: "test",
      actorType: "user", actorRef: "u1", authority: "owner", evidenceAsOf: TODAY, resolutionPolicyVersion: 1,
    }).returning();
    await db.insert(s.outcomes).values({
      decisionSnapshotId: decision.id, organizationId: org.id, subjectType: "property", subjectId: closed.propertyId, kind: "sold", observedAt: TODAY,
      summary: "Exit: assigned on 2026-12-20, 10 days after the decision. Realised fee $9,000.",
      actuals: [{ id: "assignment_fee", value: 900_000, unit: "cents" }, { id: "profit", value: 900_000, unit: "cents" }],
    });
    const open = await newDeal(org, { status: "in_escrow", closingDate: null });
    await assign(org, open.id, "signed", 400_000);
    await assign(org, open.id, "signed", 300_000);
    await assign(org, (await newDeal(org, { status: "cancelled" })).id, "signed", 8_000_000);
    await assign(await newOrg(), closed.id, "signed", 6_000_000);

    const dashboard = await get(org, "/api/wholesaler/dashboard");
    expect(dashboard).toMatchObject({
      feePerCloseCents: 1_200_000, feePerCloseCount: 1,
      assignmentFeesCents: 1_500_000, avgAssignmentFeeCents: 750_000, signedAssignmentCount: 2, assignmentFeeSource: "assignments",
    });
    expect((await ask(org)).fees).toEqual(everywhere(12_000));
  });

  it("a closed assignment earned its fee: income in every answer, on its own line", async () => {
    const org = await newOrg();
    await assign(org, (await newDeal(org)).id);
    const a = await ask(org);
    expect(a.fees).toEqual(everywhere(10_000));
    expect(a).toMatchObject({ sales: 0, cost: 0, net: 10_000 });
    expect(a.report.periods).toMatchObject([{ label: "2026-Q4", assignmentFees: 10_000, totalRevenue: 10_000, grossProfit: 10_000, saleProceeds: 0 }]);
    expect(a.report.totals.totalRevenue).toBe(10_000);
    expect(a.land).toMatchObject({ revenueCents: 1_000_000, costsCents: 0, netCents: 1_000_000, trailing30Days: { revenueCents: 1_000_000, costsCents: 0 } });
  });

  it("a fee agreed is not a fee earned: not signed, not closed, cancelled or deleted", async () => {
    const org = await newOrg();
    for (const status of ["draft", "sent_for_signature", "cancelled"] as const) await assign(org, (await newDeal(org, { acceptedAmount: null })).id, status);
    await assign(org, (await newDeal(org, { status: "in_escrow" })).id, "sent_for_signature");
    for (const status of ["in_escrow", "cancelled", "deleted"]) await assign(org, (await newDeal(org, { status })).id);
    const a = await ask(org);
    expect(a.fees).toEqual(everywhere(0));
    expect(a.net).toBe(0);
    expect(a.finance).toMatchObject({ pendingCount: 1, pendingFees: 10_000, closedCount: 0, avgFeePerClose: null });
  });

  it("two signed assignments on one deal are one fee, the latest signed", async () => {
    const org = await newOrg();
    const deal = await newDeal(org);
    await assign(org, deal.id, "signed", 300_000);
    await assign(org, deal.id, "signed", 500_000);
    await assign(org, deal.id, "draft", 900_000);
    expect((await ask(org)).fees).toEqual(everywhere(5_000));
  });

  it("the sale entered as a second closed deal is not counted beside the fee", async () => {
    const org = await newOrg();
    const bought = await newDeal(org);
    await assign(org, bought.id);
    await newDeal(org, { type: "disposition", propertyId: bought.propertyId, acceptedAmount: "90000" });
    const a = await ask(org);
    expect(a.fees).toEqual(everywhere(10_000));
    expect(a).toMatchObject({ sales: 0, cost: 0, net: 10_000 });
    expect(a.report).toMatchObject({ dealsAssigned: 1, dealsCountedAsFee: 1 });
    expect(a.land).toMatchObject({ revenueCents: 1_000_000, costsCents: 0 });
  });

  it("the same when the assignment is recorded on the sale: the fee, not the two prices as well", async () => {
    const org = await newOrg();
    const bought = await newDeal(org);
    const sold = await newDeal(org, { type: "disposition", propertyId: bought.propertyId, acceptedAmount: "90000" });
    await assign(org, sold.id);
    const a = await ask(org);
    expect(a.fees).toEqual(everywhere(10_000));
    expect(a).toMatchObject({ sales: 0, cost: 0, net: 10_000 });
    expect(a.land).toMatchObject({ revenueCents: 1_000_000, costsCents: 0 });
  });

  it("the other half is left out even when it closed in another year", async () => {
    const org = await newOrg();
    const bought = await newDeal(org, { closingDate: new Date("2025-12-30T00:00:00Z") });
    await assign(org, bought.id);
    await newDeal(org, { type: "disposition", propertyId: bought.propertyId, acceptedAmount: "90000" });
    expect((await ask(org)).report).toMatchObject({ totals: { saleProceeds: 0, assignmentFees: 0, netProfit: 0 }, dealsAssigned: 0, dealsCountedAsFee: 1 });
    expect((await ask(org, 2025)).report.totals).toMatchObject({ assignmentFees: 10_000, netProfit: 10_000 });
  });

  it("land really bought and sold still counts, on the assigned parcel and on any other", async () => {
    const org = await newOrg();
    const assigned = await newDeal(org);
    await assign(org, assigned.id);
    // The same parcel, bought outright later and sold; and another parcel sold.
    await newDeal(org, { propertyId: assigned.propertyId, acceptedAmount: "20000" });
    await newDeal(org, { type: "disposition", propertyId: assigned.propertyId, acceptedAmount: "50000" });
    await newDeal(org, { type: "disposition", acceptedAmount: "7000" });
    const a = await ask(org);
    expect(a.fees).toEqual(everywhere(10_000));
    expect(a).toMatchObject({ sales: 57_000, cost: 20_000, net: 47_000 });
    expect(a.report.dealsCountedAsFee).toBe(0);
    // The fee is not a return on the $20,000 put into land.
    expect(a.report.totals.cocReturn).toBeCloseTo((57_000 - 20_000) / 20_000);
    expect(a.land).toMatchObject({ revenueCents: 6_700_000, costsCents: 2_000_000 });
  });

  it("a purchase after an assigned one, with no sale, is still a cost", async () => {
    const org = await newOrg();
    const assigned = await newDeal(org);
    await assign(org, assigned.id);
    await newDeal(org, { propertyId: assigned.propertyId, acceptedAmount: "20000" });
    expect(await ask(org)).toMatchObject({ fees: everywhere(10_000), cost: 20_000, net: -10_000 });
    // Each parcel is judged by its own deals: another one's sale is still that trade's other half.
    const second = await newDeal(org);
    await assign(org, second.id);
    await newDeal(org, { type: "disposition", propertyId: second.propertyId, acceptedAmount: "90000" });
    expect(await ask(org)).toMatchObject({ fees: everywhere(20_000), cost: 20_000, sales: 0, net: 0 });
  });

  it("a double close after the assignment earned the resale, not the fee", async () => {
    const org = await newOrg();
    const deal = await newDeal(org);
    await assign(org, deal.id);
    await newDeal(org, { type: "disposition", propertyId: deal.propertyId, acceptedAmount: "90000" });
    await db.insert(s.doubleCloseDeals).values({
      organizationId: org.id, propertyId: deal.propertyId, aSellerName: "Ann", aSidePurchasePriceCents: 8_000_000, status: "both_closed", updatedAt: new Date(Date.now() + 60_000),
    });
    const a = await ask(org);
    expect(a.fees).toEqual(everywhere(0));
    expect(a).toMatchObject({ sales: 90_000, cost: 80_000, net: 10_000 });
    expect(a.finance).toMatchObject({ closedCount: 0, pendingCount: 0 });
  });

  it("the fee is in the year the deal closed where the wholesaler is", async () => {
    // 7:30 pm on December 31, 2025 in Chicago; already 2026 in UTC.
    const evening = new Date("2026-01-01T01:30:00Z");
    for (const [zone, in2025, in2026] of [["America/Chicago", 10_000, 0], ["UTC", 0, 10_000]] as const) {
      const org = await newOrg(zone);
      await assign(org, (await newDeal(org, { closingDate: evening })).id);
      const was = await ask(org, 2025);
      const is = await ask(org, 2026);
      expect([was.fees.pnl, was.fees.pax, is.fees.pnl, is.fees.pax], zone).toEqual([in2025, in2025, in2026, in2026]);
      // Earned, and neither this month's nor in the last 30 days.
      expect(is.fees).toMatchObject({ line: 10_000, finance: 0 });
      expect(is.land.trailing30Days.revenueCents).toBe(0);
    }
  });

  it("the sample book and another account's assignments are not income", async () => {
    const org = await newOrg();
    const sample = await newDeal(org, { propertyId: await newParcel(org, `SAMPLE-${tag}`) });
    await assign(org, sample.id);
    const other = await newOrg();
    // The other account's signed assignment names this account's deal number.
    await assign(other, (await newDeal(org, { acceptedAmount: null })).id);
    for (const o of [org, other]) expect((await ask(o)).fees).toEqual(everywhere(0));
    expect((await ask(org)).cost).toBe(0);
  });

  it("the profit by business line counts closed deals only, by the day they closed", async () => {
    const org = await newOrg();
    for (const type of ["acquisition", "disposition"]) {
      for (const status of ["negotiating", "in_escrow", "cancelled", "deleted"]) await newDeal(org, { type, status });
    }
    expect((await ask(org)).land).toMatchObject({ revenueCents: 0, costsCents: 0, netCents: 0, trailing30Days: { revenueCents: 0, costsCents: 0 } });
    await newDeal(org, { acceptedAmount: "3000" });
    await newDeal(org, { type: "disposition", acceptedAmount: "9000", closingDate: new Date("2026-06-01T00:00:00Z") });
    expect((await ask(org)).land).toMatchObject({ revenueCents: 900_000, costsCents: 300_000, netCents: 600_000, trailing30Days: { revenueCents: 0, costsCents: 300_000 } });
  });
});
