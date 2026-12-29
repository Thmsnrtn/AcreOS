/**
 * A returned bank payment is taken out of the income reports once, not twice,
 * on a real database.
 *
 * A return marks the original payment `failed` and adds a negative row that is
 * `completed`. A report reading only completed payments dropped the original
 * and still subtracted the negative one, so $1,000.00 that never arrived showed
 * as $1,000.00 less than the lender really received. The same goes for how a
 * borrower pays: extra principal, a refund and a payment taken back by hand are
 * not installments paid on time.
 *
 * tests/unit/paymentReadersCountOneWay.test.ts holds the list of every reader.
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { dayIn } from "../../shared/dates/periods";

useRealDb("returnedPaymentIsNotIncome");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const HOUR = 3_600_000;

describeReal("money that came back was never received (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orgId = 0;
  let lastMonthOrgId = 0;
  let noteId = 0;
  const now = new Date();
  const paidAt = new Date(now.getTime() - HOUR);
  const from = new Date(now.getTime() - 24 * HOUR);
  const to = new Date(now.getTime() + 24 * HOUR);

  type Row = Partial<typeof schema.payments.$inferInsert>;
  const makeOrg = async (tag: string) =>
    (await db.insert(schema.organizations).values({
      name: `Returned ${tag} ${suffix}`, slug: `returned-${tag}-${suffix}`, ownerId: `returned-${tag}-${suffix}`, timezone: "UTC",
    }).returning())[0].id;
  const makeNote = async (organizationId = orgId) =>
    (await db.insert(schema.notes).values({
      organizationId, originalPrincipal: "50000.00", currentBalance: "49000.00", interestRate: "9.6", termMonths: 72,
      monthlyPayment: "1000.00", status: "active", atrExemptionCode: "legacy", startDate: now, firstPaymentDate: now, nextPaymentDate: now,
    }).returning())[0].id;
  const add = (note: number, amount: string, interest: string, over: Row = {}) =>
    db.insert(schema.payments).values({
      organizationId: orgId, noteId: note, amount, interestAmount: interest, principalAmount: (Number(amount) - Number(interest)).toFixed(2),
      paymentDate: paidAt, dueDate: paidAt, status: "completed", paymentMethod: "check", ...over,
    });

  /** $300.00 received ($100.00 interest); $1,000.00 returned by the bank; $500.00 refunded to a card. */
  const book = async (note: number, over: Row = {}) => {
    // Recorded with no method, which older rows can be: it still counts.
    await add(note, "300.00", "100.00", { paymentMethod: null, ...over });
    await add(note, "1000.00", "400.00", { status: "failed", paymentMethod: "ach", ...over });
    await add(note, "-1000.00", "-400.00", { paymentMethod: "ach_return", ...over });
    await add(note, "500.00", "200.00", { paymentMethod: "card", ...over });
    await add(note, "-500.00", "-200.00", { paymentMethod: "card_refund", ...over });
  };

  beforeAll(async () => {
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    orgId = await makeOrg("main");
    lastMonthOrgId = await makeOrg("last-month");
    noteId = await makeNote();
    await book(noteId);
  }, 60_000);

  afterAll(async () => {
    if (!orgId) return;
    const { deleteOrgRows } = await import("../helpers/deleteOrgRows");
    await deleteOrgRows(db, [orgId, lastMonthOrgId]).catch(() => undefined);
  }, 60_000);

  it("the interest report, the profit and loss and Pax's finance figures say $300.00 and $100.00 interest", async () => {
    const { generateAnnualInterestReport } = await import("../../server/services/bookkeeping");
    const { getPortfolioPnl } = await import("../../server/services/portfolioPnl");
    const { readFinanceSummaryForPax } = await import("../../server/services/paxAccountReads");
    const report = await generateAnnualInterestReport(orgId, paidAt.getFullYear());
    expect(report.notes.find((n) => n.noteId === noteId)).toMatchObject({ interestCollected: 100, principalCollected: 200 });
    // 2026-12-29: the report takes the first and last DAY now, not two instants.
    expect((await getPortfolioPnl(orgId, dayIn(from, null), dayIn(to, null))).totals.interestIncome).toBe(100);
    const pax = await readFinanceSummaryForPax(orgId, { now: paidAt });
    expect(pax.incomeRecorded).toMatchObject({ totalReceived: 300, interest: 100 });
  });

  it("revenue, the weekly digest and the collection rate say $300.00", async () => {
    const { storage } = await import("../../server/storage");
    const { weeklyDigestFigures } = await import("../../server/storage/weeklyDigestFigures");
    const { getCollectionRate } = await import("../../server/services/financeEnhancements");
    const revenue = await storage.getRevenueMetrics(orgId, { startDate: from, endDate: to });
    expect(revenue.revenueOverTime.reduce((s: number, r: { revenue: number }) => s + r.revenue, 0)).toBe(300);
    expect((await storage.getExecutiveMetrics(orgId, { startDate: from, endDate: to })).totalRevenue).toBe(300);
    expect((await weeklyDigestFigures(orgId, from)).totalCollected).toBe(300);
    // One note, $1,000.00 a month, and last month's book dated the 10th.
    const tenth = new Date(now.getFullYear(), now.getMonth() - 1, 10, 12);
    await book(await makeNote(lastMonthOrgId), { organizationId: lastMonthOrgId, paymentDate: tenth, dueDate: tenth });
    expect((await getCollectionRate(lastMonthOrgId, 2)).monthlyRates.map((m) => m.rate)).toEqual([0, 30]);
  });

  it("the forecast counts the installment that arrived and the one that failed, and nothing else", async () => {
    const { cashFlowForecasterService } = await import("../../server/services/cashFlowForecaster");
    const note = await makeNote();
    await book(note);
    await add(note, "2000.00", "0.00", { transactionId: `op:${orgId}:extra-principal:${suffix}` });
    await add(note, "700.00", "0.00", { status: "reversed" });
    await add(note, "-700.00", "0.00", { status: "reversed" });
    // $300.00 and the refunded $500.00 arrived; the $1,000.00 failed.
    expect(await cashFlowForecasterService.analyzePaymentHealth(note, orgId)).toMatchObject({ onTimePayments: 2, latePayments: 0, missedPayments: 1 });
  });

  it("a borrower's run of on-time payments is made of installments only", async () => {
    const { countConsecutiveOnTimePayments } = await import("../../server/services/noteEvents");
    const note = await makeNote();
    await add(note, "1000.00", "400.00");
    await add(note, "2000.00", "0.00", { transactionId: `op:${orgId}:extra-principal:run-${suffix}` });
    await add(note, "1000.00", "400.00", { status: "failed", paymentMethod: "ach" });
    await add(note, "-1000.00", "-400.00", { paymentMethod: "ach_return" });
    expect(await countConsecutiveOnTimePayments(orgId, note, 0)).toBe(1);
  });

  it("a finished forecast is compared with the money that arrived", async () => {
    const { cashFlowForecasterService } = await import("../../server/services/cashFlowForecaster");
    const note = await makeNote();
    const then = new Date(now.getTime() - 70 * 24 * HOUR);
    const mid = new Date(now.getTime() - 60 * 24 * HOUR);
    await add(note, "300.00", "100.00", { paymentDate: mid, dueDate: mid });
    await add(note, "1000.00", "400.00", { status: "failed", paymentMethod: "ach", paymentDate: mid, dueDate: mid });
    await add(note, "-1000.00", "-400.00", { paymentMethod: "ach_return", paymentDate: mid, dueDate: mid });
    const [forecast] = await db.insert(schema.cashFlowForecasts).values({
      organizationId: orgId, noteId: note, forecastDate: then, forecastPeriodMonths: 1, totalProjectedIncome: "1000.00",
    }).returning();
    const compared = await cashFlowForecasterService.compareActualVsProjected(orgId, 6);
    expect(compared.forecasts.find((f) => f.forecastId === forecast.id)?.actualIncome).toBe(300);
  });
});
