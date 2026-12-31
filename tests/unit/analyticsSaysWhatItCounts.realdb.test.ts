/**
 * What Finance > Analytics counts (2026-12-30).
 *
 * Its tabs added up the price of every closed deal and called it revenue, so
 * land bought for $10,000 and sold for $30,000 read as $40,000, and Attribution
 * gave a lead's whole total to each of its two close events: $80,000. Overview
 * called $9,000 "current MRR" on $2,400 a month of note payments, and its
 * conversion rate divided one group of leads by another. Real database, real
 * routes. SYNTHETIC data only.
 */
import express from "express";
import rateLimit from "express-rate-limit";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { addDaysIso } from "../../shared/dates/calendar";
import { dayIn, dayStartsAt } from "../../shared/dates/periods";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("analyticsSaysWhatItCounts.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAuthenticated: (req: Record<string, any>, _res: unknown, next: () => void) => { req.user = { id: req.headers["x-test-user"] }; next(); },
}));

const tag = `asc${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const ZONE = "America/Chicago";
const today = dayIn(new Date(), ZONE);
const ago = (days: number) => addDaysIso(today, -days);
/** A closing date as the app stores one: the calendar day, at UTC midnight. */
const closing = (days: number) => new Date(`${ago(days)}T00:00:00Z`);

describe.runIf(realDbAvailable)("Finance > Analytics says what it counts — real database", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  const orgs: number[] = [];

  async function newOrg() {
    const user = `${tag}-${orgs.length}`;
    const [org] = await db.insert(s.organizations).values({ name: user, slug: user, ownerId: user, timezone: ZONE } as never).returning();
    const [member] = await db.insert(s.teamMembers).values({ organizationId: org.id, userId: user, displayName: "Ann Owner", role: "owner" }).returning();
    orgs.push(org.id);
    const orgId = org.id;
    const read = async (path: string) => (await request(app).get(path).set("x-test-user", user).expect(200)).body;
    const lead = async (over: Record<string, unknown> = {}) =>
      (await db.insert(s.leads).values({
        organizationId: orgId, firstName: "Sam", lastName: "Seller", source: "direct_mail", createdAt: dayStartsAt(ago(20), ZONE), ...over,
      } as never).returning())[0].id;
    const parcel = async (sellerId: number | null, over: Record<string, unknown> = {}) =>
      (await db.insert(s.properties).values({
        organizationId: orgId, apn: `${tag}-${Math.random()}`, county: "Navajo", state: "AZ", sizeAcres: "10", status: "owned", sellerId, ...over,
      } as never).returning())[0].id;
    const deal = async (propertyId: number, type: string, amount: string | null, daysAgo: number, over: Record<string, unknown> = {}) =>
      (await db.insert(s.deals).values({
        organizationId: orgId, propertyId, type, status: "closed", acceptedAmount: amount, closingDate: closing(daysAgo), ...over,
      } as never).returning())[0].id;
    return {
      orgId, memberId: member.id, read, lead, parcel, deal,
      attribution: (from = ago(30), to = today) => read(`/api/analytics/attribution?from=${from}&to=${to}`),
      retention: async () => read("/api/analytics/cohort-dashboard?granularity=week&weeksBack=12"),
      cohorts: (by = "source") => read(`/api/analytics/cohorts?segmentBy=${by}`),
      team: (period = 30) => read(`/api/team/performance?period=${period}`),
      executive: (range = "30d") => read(`/api/analytics/executive?range=${range}`),
      revenue: (range = "30d") => read(`/api/analytics/revenue?range=${range}`),
      deals: () => read("/api/analytics/deals"),
      velocity: () => read("/api/analytics/velocity"),
    };
  }
  type Org = Awaited<ReturnType<typeof newOrg>>;
  /** Bought for $10,000 ten days ago, sold for $30,000 two days ago. */
  async function flip(o: Org, sellerId: number | null, over: Record<string, unknown> = {}) {
    const p = await o.parcel(sellerId);
    await o.deal(p, "acquisition", "10000", 10, over);
    await o.deal(p, "disposition", "30000", 2, over);
    return p;
  }
  const sum = <T,>(rows: T[], of: (r: T) => number) => rows.reduce((n, r) => n + of(r), 0);

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    const { isAuthenticated } = await import("../../server/auth");
    const { getOrCreateOrg } = await import("../../server/middleware/getOrCreateOrg");
    app = express();
    app.use(express.json());
    app.use("/api/analytics/cohorts", rateLimit({ windowMs: 60_000, limit: 10_000 }), isAuthenticated as never, getOrCreateOrg as never, (await import("../../server/routes-cohort-analysis")).default);
    (await import("../../server/routes-analytics")).registerAnalyticsRoutes(app);
    (await import("../../server/routes-organization")).registerOrganizationRoutes(app);
  });
  afterAll(async () => {
    await deleteOrgRows(db, orgs).catch(() => undefined);
    await (await import("../../server/db")).pool.end();
  });

  it("bought for $10,000 and sold for $30,000: $30,000 of sales on every tab, once", async () => {
    const o = await newOrg();
    const [campaign] = await db.insert(s.campaigns).values({ organizationId: o.orgId, name: "Spring letters", type: "direct_mail" } as never).returning();
    const leadId = await o.lead({ sourceCampaignId: campaign.id });
    const p = await flip(o, leadId, { assignedTo: o.memberId });
    // One close event for the purchase and one for the resale, as the app writes them.
    for (const conversionType of ["deal_closed", "deal_closed"]) {
      await db.insert(s.leadConversions).values({ organizationId: o.orgId, leadId, propertyId: p, conversionType, convertedAt: closing(2) } as never);
    }

    const a = await o.attribution();
    expect(a.summary).toMatchObject({ leadsClosed: 1, sales: 30000, salesWithoutPrice: 0, salesWithoutLead: 0, topCampaign: "Spring letters", topSource: "direct_mail" });
    expect(a.byCampaign).toEqual([{ name: "Spring letters", channel: "direct_mail", leadsClosed: 1, sales: 30000, salesCount: 1, salesWithoutPrice: 0 }]);
    expect(a.bySource).toEqual([{ name: "direct_mail", channel: null, leadsClosed: 1, sales: 30000, salesCount: 1, salesWithoutPrice: 0 }]);

    const r = await o.retention();
    expect(sum(r.cohorts, (c: any) => c.sales)).toBe(30000);
    expect(sum(r.cohorts, (c: any) => c.converted)).toBe(1);

    const t = await o.team();
    expect(t.teamTotals).toMatchObject({ totalDeals: 2, totalSales: 30000, salesWithoutMember: 0 });
    expect(t.leaderboard[0].metrics).toMatchObject({ dealsClosed: 2, sales: 30000 });

    // Added 20 days ago, bought 10 days ago.
    expect((await o.cohorts()).cohorts).toMatchObject([{ segment: "direct_mail", totalLeads: 1, closed: 1, closedRate: 1, avgDaysToClose: 10 }]);
  });

  it("the average price is of what was bought, and of what was sold, never of deals still open", async () => {
    const o = await newOrg();
    expect(await o.deals()).toMatchObject({ avgPurchasePrice: null, avgSalePrice: null });
    expect((await o.velocity()).avgTotalDays).toBeNull();

    // Until 2026-12-31 these read as one "Avg Deal Value" over every deal, open ones included.
    await flip(o, null, { createdAt: closing(20) }); // $10,000 in, $30,000 out
    await o.deal(await o.parcel(null), "acquisition", "20000.01", 4, { createdAt: closing(20) });
    await o.deal(await o.parcel(null), "acquisition", null, 4, { createdAt: closing(20) }); // nobody recorded the price
    await o.deal(await o.parcel(null), "acquisition", "999999", 3, { status: "in_escrow", closingDate: null });
    for (let i = 0; i < 3; i++) await o.deal(await o.parcel(null), "acquisition", null, 3, { status: "negotiating", closingDate: null });
    // Assigned to a buyer: a price nobody here paid.
    const assigned = await o.deal(await o.parcel(null), "acquisition", "80000", 5, { createdAt: closing(20) });
    await db.insert(s.contractAssignments).values({ organizationId: o.orgId, dealId: assigned, endBuyerName: "Cash Buyer LLC", assignmentFeeCents: 1_500_000, status: "signed" } as never);

    const deals = await o.deals();
    expect(deals).toMatchObject({ totalDeals: 9, avgPurchasePrice: 15000.01, avgSalePrice: 30000 });
    expect(deals).not.toHaveProperty("avgDealValue");
    expect((await o.velocity()).avgTotalDays).toBe(15); // 10, 18, 16, 16 and 15 days
  });

  it("an assigned contract closed with its seller, but its price is no sale", async () => {
    const o = await newOrg();
    const leadId = await o.lead();
    const p = await o.parcel(leadId);
    const bought = await o.deal(p, "acquisition", "80000", 5);
    await o.deal(p, "disposition", "95000", 5);
    await db.insert(s.contractAssignments).values({ organizationId: o.orgId, dealId: bought, endBuyerName: "Cash Buyer LLC", assignmentFeeCents: 1_500_000, status: "signed" } as never);
    expect((await o.attribution()).summary).toMatchObject({ leadsClosed: 1, sales: 0 });
    expect((await o.team()).teamTotals).toMatchObject({ totalSales: 0 });
    expect(sum((await o.retention()).cohorts, (c: any) => c.sales)).toBe(0);
    expect((await o.cohorts()).cohorts[0].closed).toBe(1);
  });

  it("deleted deals, properties and leads do not count", async () => {
    const o = await newOrg();
    const live = await o.lead();
    await flip(o, live, { status: "deleted" });
    await o.deal(await o.parcel(live, { status: "deleted" }), "disposition", "40000", 3);
    expect((await o.attribution()).summary).toMatchObject({ leadsClosed: 0, sales: 0, salesWithoutLead: 0 });
    expect((await o.team()).teamTotals).toMatchObject({ totalDeals: 0, totalSales: 0 });

    // The sale is real; the lead it came from is gone, so no lead gets it.
    await flip(o, await o.lead({ deletedAt: new Date() }));
    expect((await o.attribution()).summary).toMatchObject({ leadsClosed: 0, sales: 0, salesWithoutLead: 1, topSource: null });
    const r = await o.retention();
    expect(sum(r.cohorts, (c: any) => c.sales)).toBe(0);
    expect(r.salesWithoutLead).toBe(1);
    // The route holds each period's answer for five minutes, so ask for another.
    expect((await o.team(31)).teamTotals).toMatchObject({ totalSales: 30000, salesWithoutMember: 1 });
  });

  it("a sale nobody recorded a price for is unknown, never $0", async () => {
    const o = await newOrg();
    const leadId = await o.lead();
    await o.deal(await o.parcel(leadId), "disposition", null, 3, { assignedTo: o.memberId });
    expect((await o.attribution()).summary).toMatchObject({ sales: null, salesWithoutPrice: 1 });
    expect((await o.team()).teamTotals).toMatchObject({ totalSales: null, salesWithoutPrice: 1 });
    expect((await o.retention()).cohorts[0]).toMatchObject({ sales: null, salesWithoutPrice: 1 });

    // The property's own sold price stands in, for the one sale it can name.
    await o.deal(await o.parcel(leadId, { status: "sold", soldPrice: "22000" }), "disposition", null, 3);
    expect((await o.attribution()).summary).toMatchObject({ sales: 22000, salesWithoutPrice: 1 });
    const twice = await o.parcel(leadId, { status: "sold", soldPrice: "9000" });
    await o.deal(twice, "disposition", null, 4);
    await o.deal(twice, "disposition", null, 3);
    expect((await o.attribution()).summary).toMatchObject({ sales: 22000, salesWithoutPrice: 3 });
  });

  it("Attribution counts the last day of the range, and refuses a date that is not one", async () => {
    const o = await newOrg();
    const p = await o.parcel(await o.lead());
    await o.deal(p, "disposition", "30000", 0);
    expect((await o.attribution()).summary.sales).toBe(30000);
    expect((await o.attribution(ago(30), ago(1))).summary.sales).toBe(0);
    await request(app).get("/api/analytics/attribution?from=2026-02-31").set("x-test-user", `${tag}-${orgs.length - 1}`).expect(400);
  });

  it("leads with no campaign are not the top campaign", async () => {
    const o = await newOrg();
    await flip(o, await o.lead());
    const a = await o.attribution();
    expect(a.byCampaign[0]).toMatchObject({ name: "No campaign", channel: null, sales: 30000 });
    expect(a.summary.topCampaign).toBeNull();
  });

  it("another organization's deals are not counted", async () => {
    const a = await newOrg();
    await flip(a, await a.lead());
    const b = await newOrg();
    await b.lead();
    expect((await b.attribution()).summary).toMatchObject({ leadsClosed: 0, sales: 0 });
    expect((await b.cohorts()).cohorts[0].closed).toBe(0);
  });

  it("Cohorts names the county on the lead, with its state", async () => {
    const o = await newOrg();
    await flip(o, await o.lead({ county: "Navajo", state: "AZ" }));
    await o.lead({ county: "Navajo", state: "AZ" });
    await o.lead({ county: "Navajo" });
    await o.lead();
    const rows = Object.fromEntries((await o.cohorts("county")).cohorts.map((c: any) => [c.segment, [c.totalLeads, c.closed]]));
    expect(rows).toEqual({ "Navajo, AZ": [2, 1], Navajo: [1, 0], Unknown: [1, 0] });
  });

  it("Cohorts takes days to close only from a recorded purchase that came after the lead", async () => {
    const o = await newOrg();
    await o.deal(await o.parcel(await o.lead()), "acquisition", "10000", 0, { closingDate: null });
    await o.deal(await o.parcel(await o.lead()), "acquisition", "10000", 40);
    await o.deal(await o.parcel(await o.lead()), "disposition", "10000", 1);
    expect((await o.cohorts()).cohorts[0]).toMatchObject({ closed: 3, avgDaysToClose: null });
  });

  describe("Overview", () => {
    async function payer(o: Org) {
      const start = closing(400);
      return (await db.insert(s.notes).values({
        organizationId: o.orgId, originalPrincipal: "20000.00", currentBalance: "15000.00", interestRate: "9", termMonths: 84,
        monthlyPayment: "300.00", status: "active", atrExemptionCode: "legacy", startDate: start, firstPaymentDate: start, nextPaymentDate: start,
      } as never).returning())[0].id;
    }
    const pay = (o: Org, noteId: number, paymentDate: Date) => db.insert(s.payments).values({
      organizationId: o.orgId, noteId, amount: "300.00", principalAmount: "200.00", interestAmount: "100.00", paymentDate, dueDate: paymentDate, status: "completed", paymentMethod: "check",
    } as never);

    it("eight borrowers at $300 a month are $2,400 in the last 30 days, whatever range is picked", async () => {
      const o = await newOrg();
      // Everyone pays on one of four days, thirty days apart, for four months.
      for (let i = 0; i < 8; i++) {
        const note = await payer(o);
        for (let month = 0; month < 4; month++) await pay(o, note, new Date(dayStartsAt(ago(month * 30 + (i % 4)), ZONE).getTime() + 3_600_000));
      }
      for (const range of ["7d", "30d", "90d", "1y"]) expect((await o.revenue(range)).receivedLast30Days, range).toBe(2400);
      const month = await o.revenue("30d");
      expect(month).not.toHaveProperty("avgDealSize");
      expect(month.totalRevenue).toBe(2400);
      const executive = await o.executive("30d");
      expect(executive).toMatchObject({ totalRevenue: 2400, revenueChange: 0 });
      expect((await o.revenue("90d")).totalRevenue).toBe(7200);
    });

    it("a payment belongs to the lender's day, and thirty days are today and the 29 before it", async () => {
      const o = await newOrg();
      const note = await payer(o);
      // The last evening hour of a Chicago day is already tomorrow in UTC.
      await pay(o, note, new Date(dayStartsAt(ago(4), ZONE).getTime() - 1_800_000));
      await pay(o, note, dayStartsAt(ago(29), ZONE));
      await pay(o, note, new Date(dayStartsAt(ago(29), ZONE).getTime() - 1));
      const r = await o.revenue("30d");
      expect(r.receivedLast30Days).toBe(600);
      expect(r.revenueOverTime).toEqual([{ date: ago(29), revenue: 300 }, { date: ago(5), revenue: 300 }]);
      // The one just before the range is in the period before it, once.
      expect((await o.executive("30d")).revenueChange).toBe(100);
    });

    it("the close rate is one group of leads: it cannot pass 100%, and no leads is no rate", async () => {
      const o = await newOrg();
      expect((await o.executive("30d")).newLeadCloseRate).toBeNull();
      // Three older leads closed this month, and marked closed.
      for (let i = 0; i < 3; i++) await flip(o, await o.lead({ createdAt: dayStartsAt(ago(200), ZONE), status: "closed" }));
      expect((await o.executive("30d")).newLeadCloseRate).toBeNull();
      await o.lead();
      expect((await o.executive("30d")).newLeadCloseRate).toBe(0);
      await flip(o, await o.lead());
      await o.lead({ deletedAt: new Date() });
      expect((await o.executive("30d")).newLeadCloseRate).toBe(50);
      expect((await o.executive("1y")).newLeadCloseRate).toBe(80);
    });

    it("knows whether the organization bought notes", async () => {
      const o = await newOrg();
      expect((await o.executive()).hasBoughtNotes).toBe(false);
      await db.insert(s.acquiredNotes).values({
        organizationId: o.orgId, noteNumber: "N-1", payerName: "Ann", paymentDueDay: 1, nextPaymentDate: "2027-01-01", firstPaymentDate: "2026-02-01",
        acquisitionDate: "2026-01-01", acquisitionPriceCents: 1, originalPrincipalCents: 1_000_000, currentBalanceCents: 900_000, interestRateBps: 900,
        termMonths: 60, paymentAmountCents: 20_000, originationDate: "2026-01-01", maturityDate: "2031-01-01",
      } as never);
      expect((await o.executive()).hasBoughtNotes).toBe(true);
    });
  });
});
