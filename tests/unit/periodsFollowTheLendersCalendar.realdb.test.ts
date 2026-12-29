/**
 * A payment belongs to the lender's own day, month and year (2026-12-28).
 *
 * Reports cut their months and years at UTC midnight, which is six in the
 * evening in Chicago. $100 of interest received at 7:30 pm on December 31 was
 * in 2026 on the borrower's Form 1098 and in 2027 in the lender's own interest
 * report, P&L, Finance months, dashboard and Pax's answer.
 *
 * Every report below is asked about the same two payments for a lender in
 * Chicago and for one in UTC, whose days really are different.
 *
 * The database half skips without ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { dayIn, dayStartsAt, monthsUpTo, recordedDay, yearIn } from "../../shared/dates/periods";
import { summarizeAcquiredBook } from "../../server/services/finance/acquiredBook";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("periodsFollowTheLendersCalendar");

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

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const CHICAGO = "America/Chicago";
/** 7:30 pm on December 31 in Chicago; already January 1 in UTC. */
const EVENING = new Date("2027-01-01T01:30:00Z");
const NEW_YEAR = new Date("2027-01-01T18:00:00Z");
const NOW = new Date("2027-01-20T18:00:00Z");

describe("where a day, month and year begin", () => {
  it("each day starts the moment it becomes that day, clock changes included", () => {
    for (const zone of [CHICAGO, "America/New_York", "Pacific/Honolulu", "Australia/Sydney", "Asia/Kolkata", "UTC"]) {
      for (let at = Date.UTC(2026, 0, 1); at < Date.UTC(2027, 0, 3); at += 86_400_000) {
        const day = new Date(at).toISOString().slice(0, 10);
        const starts = dayStartsAt(day, zone);
        expect(dayIn(starts, zone), `${zone} ${day}`).toBe(day);
        expect(dayIn(new Date(starts.getTime() - 1), zone) < day, `${zone} ${day} starts late`).toBe(true);
      }
    }
    expect(dayStartsAt("2026-03-08", CHICAGO).toISOString()).toBe("2026-03-08T06:00:00.000Z");
    expect(dayStartsAt("2026-03-09", CHICAGO).toISOString()).toBe("2026-03-09T05:00:00.000Z");
    expect(yearIn(2026, CHICAGO).endsBefore.toISOString()).toBe("2027-01-01T06:00:00.000Z");
  });

  it("an unknown or missing time zone reads as UTC", () => {
    for (const zone of [null, undefined, "", "Mars/Olympus"]) {
      expect(dayStartsAt("2026-07-01", zone).toISOString()).toBe("2026-07-01T00:00:00.000Z");
      expect(dayIn(EVENING, zone)).toBe("2027-01-01");
    }
  });

  it("months run back from the lender's current one, each ending where the next begins", () => {
    const months = monthsUpTo(EVENING, 12, CHICAGO);
    expect(months.map((m) => m.month)).toEqual(
      ["01", "02", "03", "04", "05", "06", "07", "08", "09", "10", "11", "12"].map((m) => `2026-${m}`),
    );
    for (let i = 1; i < 12; i++) expect(months[i].startsAt).toEqual(months[i - 1].endsBefore);
    expect(months[11].endsBefore.toISOString()).toBe("2027-01-01T06:00:00.000Z");
    expect(monthsUpTo(EVENING, 1, "UTC")[0].month).toBe("2027-01");
  });

  it("a picked date is that day everywhere; a moment is the day it was there", () => {
    expect(recordedDay("2027-01-01T00:00:00.000Z", CHICAGO)).toBe("2027-01-01");
    expect(recordedDay(EVENING, CHICAGO)).toBe("2026-12-31");
  });

  it("a bought note's payment is in the month of its date, and this month is the lender's", () => {
    const paid = (paymentDate: string, principalCents: number) => ({ paymentDate, principalCents, interestCents: 0, lateFeeCents: 0 });
    const payments = [paid("2026-12-01", 100), paid("2026-12-31", 200), paid("2027-01-01", 5000)];
    const inDecember = summarizeAcquiredBook([], payments.slice(0, 2), EVENING, new Date("2026-12-31T00:00:00Z"));
    expect(inDecember.monthlyCashFlow.at(-1)).toEqual({ month: "2026-12", amount: 3 });
    expect(inDecember.netInflowMtd).toBe(3);
    const inJanuary = summarizeAcquiredBook([], payments, NOW, new Date("2027-01-20T00:00:00Z"));
    expect(inJanuary.monthlyCashFlow.slice(-2)).toEqual([{ month: "2026-12", amount: 3 }, { month: "2027-01", amount: 50 }]);
    expect(inJanuary.netInflowMtd).toBe(50);
  });
});

describe.runIf(realDbAvailable)("the same two payments in every report (real DB, real routes)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let d: typeof import("drizzle-orm");
  let app: express.Express;
  interface Lender { org: typeof schema.organizations.$inferSelect; noteId: number; session: string }
  let chicago: Lender;
  let utc: Lender;

  async function makeLender(timezone: string): Promise<Lender> {
    const key = `periods-${timezone.replace(/\W/g, "")}-${suffix}`.toLowerCase();
    const [org] = await db.insert(schema.organizations).values({ name: key, slug: key, ownerId: key, timezone }).returning();
    const [lead] = await db.insert(schema.leads).values({ organizationId: org.id, firstName: "Ana", lastName: "Ruiz", email: `${key}@example.test` }).returning();
    const [note] = await db.insert(schema.notes).values({
      organizationId: org.id, borrowerId: lead.id, originalPrincipal: "10000", currentBalance: "9500", interestRate: "10",
      termMonths: 60, monthlyPayment: "500", status: "active", atrExemptionCode: "legacy", accessToken: key,
      startDate: new Date("2026-06-01T00:00:00Z"), firstPaymentDate: new Date("2026-07-01T00:00:00Z"),
      nextPaymentDate: new Date("2027-02-01T00:00:00Z"),
    }).returning();
    const payment = (paymentDate: Date, amount: string, interestAmount: string) => ({
      organizationId: org.id, noteId: note.id, amount, interestAmount, paymentDate, dueDate: paymentDate, status: "completed",
      principalAmount: String(Number(amount) - Number(interestAmount)),
    });
    await db.insert(schema.payments).values([payment(EVENING, "500", "100"), payment(NEW_YEAR, "70", "7")]);
    const [parcel] = await db.insert(schema.properties).values({ organizationId: org.id, apn: key, county: "Costilla", state: "CO", sizeAcres: "5" }).returning();
    // Bought on January 1, as the date field stores it.
    await db.insert(schema.deals).values({
      organizationId: org.id, propertyId: parcel.id, type: "acquisition", status: "closed", acceptedAmount: "3000",
      closingDate: new Date("2027-01-01T00:00:00Z"), offerDate: new Date("2027-01-01T00:00:00Z"),
    });
    // A contract assigned for a $900 fee, closed on January 1.
    const [assigned] = await db.insert(schema.deals).values({
      organizationId: org.id, propertyId: parcel.id, type: "wholesale", status: "closed", closingDate: new Date("2027-01-01T00:00:00Z"),
    }).returning();
    await db.insert(schema.contractAssignments).values({ organizationId: org.id, dealId: assigned.id, assignmentFeeCents: 90_000, status: "signed" });
    const verified = await request(app).post("/api/borrower/verify").send({ accessToken: key, email: lead.email });
    return { org, noteId: note.id, session: verified.body.sessionToken };
  }

  beforeAll(async () => {
    d = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    const { clock } = await import("../../server/utils/clock");
    vi.spyOn(clock, "now").mockImplementation(() => new Date(NOW));
    app = express();
    app.use(express.json());
    const { registerFinanceRoutes } = await import("../../server/routes-finance");
    const { registerDashboardRoutes } = await import("../../server/routes-dashboard");
    const { registerPlatformFeatureRoutes } = await import("../../server/routes-platform-features");
    const { registerBorrowerRoutes } = await import("../../server/routes-borrower");
    registerFinanceRoutes(app);
    registerDashboardRoutes(app);
    registerPlatformFeatureRoutes(app);
    registerBorrowerRoutes(app);
    app.use("/api/portfolio-pnl", (await import("../../server/routes-portfolio-pnl")).default);
    chicago = await makeLender(CHICAGO);
    utc = await makeLender("UTC");
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (!db) return;
    const ids = [chicago, utc].filter(Boolean).map((l) => l.org.id);
    if (!ids.length) return;
    for (const t of [schema.contractAssignments, schema.borrowerSessions, schema.payments, schema.notes, schema.deals, schema.leads, schema.properties, schema.activityLog, schema.notifications]) {
      await db.delete(t).where(d.inArray(t.organizationId, ids));
    }
    await db.delete(schema.organizations).where(d.inArray(schema.organizations.id, ids));
  });

  const get = async (lender: Lender, path: string) => {
    ACTING.org = lender.org;
    const res = await request(app).get(path).set("x-borrower-session", lender.session ?? "");
    expect(res.status, `${path}: ${JSON.stringify(res.body)}`).toBe(200);
    return res.body;
  };

  it("the annual interest report agrees with Form 1098", async () => {
    const { generateAnnualInterestReport } = await import("../../server/services/bookkeeping");
    const { collectOriginatedCandidates, deriveInterestBoxes } = await import("../../server/services/form1098Batch");
    for (const [lender, in2026, in2027] of [[chicago, 100, 7], [utc, 0, 107]] as const) {
      const [candidate] = await collectOriginatedCandidates(lender.org.id, [lender.noteId]);
      for (const [year, interest] of [[2026, in2026], [2027, in2027]] as const) {
        expect((await generateAnnualInterestReport(lender.org.id, year)).totalInterestIncome, `${lender.org.timezone} ${year}`).toBe(interest);
        expect(deriveInterestBoxes(candidate.ledger, year).box1Cents, `1098 ${lender.org.timezone} ${year}`).toBe(interest * 100);
      }
    }
  });

  it("the portfolio P&L puts the interest in the lender's year and quarter, and a picked closing date on its day", async () => {
    const year = async (lender: Lender, y: number) => (await get(lender, `/api/portfolio-pnl/${y}`)).report;
    const periods = (r: { periods: Array<{ label: string; interestIncome: number; acquisitionCost: number }> }) =>
      r.periods.map((p) => [p.label, p.interestIncome, p.acquisitionCost]);
    expect(periods(await year(chicago, 2026))).toEqual([["2026-Q4", 100, 0]]);
    expect(periods(await year(chicago, 2027))).toEqual([["2027-Q1", 7, 3000]]);
    // On that evening the report opens on the year it still is there.
    const { clock } = await import("../../server/utils/clock");
    vi.mocked(clock.now).mockImplementation(() => new Date(EVENING));
    try {
      expect((await get(chicago, "/api/portfolio-pnl/periods")).years[0]).toBe(2026);
      expect(periods((await get(chicago, "/api/portfolio-pnl")).report)).toEqual([["2026-Q4", 100, 0]]);
      expect((await get(utc, "/api/portfolio-pnl/periods")).years[0]).toBe(2027);
    } finally {
      vi.mocked(clock.now).mockImplementation(() => new Date(NOW));
    }
    expect(periods(await year(utc, 2026))).toEqual([]);
    expect(periods(await year(utc, 2027))).toEqual([["2027-Q1", 107, 3000]]);
  });

  it("the Finance page's months, both charts, the waterfall and the dashboard's agree", async () => {
    for (const [lender, december, january] of [[chicago, 500, 70], [utc, 0, 570]] as const) {
      const summary = await get(lender, "/api/finance/portfolio-summary");
      expect(summary.monthlyCashFlow.slice(-2)).toEqual([{ month: "2026-12", amount: december }, { month: "2027-01", amount: january }]);
      expect(JSON.stringify(summary)).toContain(`"netInflowMtd":${january}`);
      expect(summary.assignmentFees.mtdClosedFees, "a closing on the 1st is this month's").toBe(900);
      const delinquency = await get(lender, "/api/finance/delinquency");
      expect(delinquency.monthlyBreakdown.slice(-2).map((m: { month: string; principal: number; interest: number }) => [m.month, m.principal + m.interest]))
        .toEqual([["Dec 26", december], ["Jan 27", january]]);
      const waterfall = await get(lender, "/api/finance/cash-flow-waterfall");
      expect(waterfall.slice(-2)).toMatchObject([{ month: "Dec 26", collected: december }, { month: "Jan 27", collected: january }]);
      const spark = await get(lender, "/api/dashboard/sparklines?months=2");
      expect(spark).toMatchObject({ months: ["2026-12", "2027-01"], revenue: [december, january], pipeline: [0, 3000] });
    }
  });

  it("Pax answers for the lender's year", async () => {
    const { readFinanceSummaryForPax } = await import("../../server/services/paxAccountReads");
    const received = async (lender: Lender, period: string) =>
      (await readFinanceSummaryForPax(lender.org.id, { period, now: NOW })).incomeRecorded.totalReceived;
    expect([await received(chicago, "last_year"), await received(chicago, "this_year")]).toEqual([500, 70]);
    expect([await received(utc, "last_year"), await received(utc, "this_year")]).toEqual([0, 570]);
    // At 7:30 pm on December 31 "this year" is still 2026 there.
    const still = await readFinanceSummaryForPax(chicago.org.id, { period: "this_year", now: EVENING });
    expect([still.from, still.to]).toEqual(["2026-01-01", "2026-12-31"]);
  });

  it("a borrower's statement through December 31 includes December 31", async () => {
    const statement = (lender: Lender, range: string) => get(lender, `/api/borrower/statements/generate?type=statement&${range}`);
    const upTo = await statement(chicago, "startDate=2026-01-01&endDate=2026-12-31");
    expect(upTo.payments.map((p: { date: string; amount: number }) => [p.date, p.amount])).toEqual([["2026-12-31", 500]]);
    expect(upTo.summary.totalPaid).toBe(500);
    const lastDay = await statement(utc, "startDate=2027-01-01&endDate=2027-01-01");
    expect(lastDay.summary.totalPaid).toBe(570);
    ACTING.org = chicago.org;
    const bad = await request(app).get("/api/borrower/statements/generate?type=statement&endDate=2026-02-30").set("x-borrower-session", chicago.session);
    expect(bad.status).toBe(400);
  });
});
