/**
 * Finance > Portfolio's 12-month income pays each note down, agrees with
 * Finance > Forecast month by month, and leaves the notes the customer bought
 * to their own line. Real routes, real forecaster, real database.
 *
 * Portfolio used today's balance for all 12 months ($500 left at $300 a month
 * read as $3,600 to come), and called everything ever collected, principal
 * included, a "cash-on-cash return".
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { setSimulatedClockOffset } from "../../server/utils/clock";

useRealDb("portfolioPaysNotesDown.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: () => null }));
const ACTING = vi.hoisted(() => ({ org: {} as object }));
vi.mock("../../server/auth", async (original) => ({
  ...(await original<typeof import("../../server/auth")>()),
  isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../server/middleware/getOrCreateOrg", async (original) => ({
  ...(await original<typeof import("../../server/middleware/getOrCreateOrg")>()),
  getOrCreateOrg: (req: object, _res: unknown, next: () => void) => {
    const org = ACTING.org as { id: number };
    Object.assign(req, { organization: org, organizationId: org.id, user: { id: "u1" }, permissionContext: { role: "owner" } });
    next();
  },
}));

const tag = `ppd${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const at = (day: string) => new Date(`${day}T00:00:00.000Z`);
const cents = (dollars: number) => Math.round(dollars * 100);

describe.runIf(realDbAvailable)("Portfolio and Forecast pay the same notes down the same way", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 90_000 });
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let forecaster: typeof import("../../server/services/cashFlowForecaster").cashFlowForecasterService;
  const made: number[] = [];

  async function customer() {
    const key = `${tag}-${made.length}`;
    const [org] = await db.insert(s.organizations).values({ name: key, slug: key, ownerId: key, timezone: "America/Chicago" }).returning();
    made.push(org.id);
    ACTING.org = org;
    return org;
  }
  type NoteRow = typeof import("@shared/schema").notes.$inferInsert;
  async function lend(org: number, over: Partial<NoteRow>) {
    const [note] = await db.insert(s.notes).values({
      organizationId: org, originalPrincipal: "10000", currentBalance: "10000", interestRate: "9", termMonths: 60, monthlyPayment: "300",
      startDate: at("2026-01-15"), firstPaymentDate: at("2026-02-15"), nextPaymentDate: at("2027-01-15"), maturityDate: at("2031-01-15"),
      status: "active", atrExemptionCode: "legacy", ...over,
    }).returning();
    return note;
  }
  const pay = (org: number, noteId: number, over: Partial<typeof import("@shared/schema").payments.$inferInsert> = {}) =>
    db.insert(s.payments).values({
      organizationId: org, noteId, amount: "300", principalAmount: "200", interestAmount: "75", feeAmount: "25",
      paymentDate: at("2026-06-15"), dueDate: at("2026-06-15"), status: "completed", ...over,
    });
  const buy = async (org: number, number: string, balanceCents: number, paymentCents: number, nextDue: string, status = "performing") => {
    const { pool } = await import("../../server/db");
    await pool.query(
      `INSERT INTO acquired_notes (organization_id, note_number, original_principal_cents, current_balance_cents, interest_rate_bps,
         term_months, payment_amount_cents, payment_due_day, origination_date, maturity_date, acquisition_date,
         acquisition_price_cents, status, payer_name, next_payment_date)
       VALUES ($1, $2, 1800000, $3, 800, 120, $4, 1, '2024-01-01', '2034-01-01', '2026-10-01', 1500000, $5, 'SYNTHETIC Payer', $6)`,
      [org, `${tag}-${number}`, balanceCents, paymentCents, status, nextDue],
    );
  };
  const get = async (path: string) => {
    const res = await request(app).get(path);
    expect(res.status, res.text).toBe(200);
    return res.body;
  };
  /** The Forecast tab's months, before it weighs them by how each borrower pays. */
  async function forecastMonths(org: number, noteIds: number[]) {
    const byMonth = new Map<string, number>();
    for (const id of noteIds) {
      for (const p of await forecaster.projectNoteIncome(id, org, 13)) {
        byMonth.set(p.month, (byMonth.get(p.month) ?? 0) + cents(p.expectedAmount));
      }
    }
    return Array.from({ length: 12 }, (_, i) => byMonth.get(`2027-${String(i + 1).padStart(2, "0")}`) ?? 0);
  }

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    ({ cashFlowForecasterService: forecaster } = await import("../../server/services/cashFlowForecaster"));
    app = express();
    app.use(express.json());
    (await import("../../server/routes-finance")).registerFinanceRoutes(app);
  }, 120_000);
  afterEach(() => setSimulatedClockOffset(0));
  afterAll(async () => {
    if (made.length) await deleteOrgRows(db, made);
  }, 90_000);
  const setNow = () => setSimulatedClockOffset(Date.parse("2026-12-30T18:00:00Z") - Date.now());

  it("$500 left at $300 a month is $505.28 over the year, not $3,600", async () => {
    const org = await customer();
    await lend(org.id, { currentBalance: "500" });
    setNow();
    const body = await get("/api/finance/projections");
    expect(body.projectedIncome.map((m: { expectedPayments: number }) => m.expectedPayments)).toEqual([300, 205.28, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(body.projectedIncome[0]).toEqual({ month: "Jan 27", expectedPayments: 300, principal: 296.25, interest: 3.75 });
    expect(body.amortizationSummary).toEqual({ totalExpectedInterest: 5.28, totalPaymentsRemaining: 2, activeNotes: 1 });
    expect(body.dueAtMaturity).toEqual({ notes: 0, amount: 0 });
  });

  it("agrees with the Forecast tab in every month, over every kind of note", async () => {
    const org = await customer();
    const book = [
      await lend(org.id, { currentBalance: "500" }),
      await lend(org.id, { currentBalance: "8123.45", interestRate: "9.875" }),
      await lend(org.id, { interestRate: "0", currentBalance: "1000" }),
      await lend(org.id, { currentBalance: "50000", interestRate: "12", monthlyPayment: "500", maturityDate: at("2027-05-15") }), // interest only
      await lend(org.id, { interestRate: "12", monthlyPayment: "50" }), // less than the interest
      await lend(org.id, { currentBalance: "900", nextPaymentDate: at("2026-10-01"), status: "delinquent" }), // three months late
      await lend(org.id, { nextPaymentDate: at("2026-12-31") }), // one payment still due this month
      await lend(org.id, { currentBalance: "2500", nextPaymentDate: at("2026-06-15"), maturityDate: at("2026-08-15") }), // past maturity
      await lend(org.id, { nextPaymentDate: null }),
    ];
    // None of these is an open loan.
    await lend(org.id, { status: "paid_off", currentBalance: "0" });
    await lend(org.id, { status: "defaulted" });
    setNow();
    const body = await get("/api/finance/projections");
    const shown = body.projectedIncome.map((m: { expectedPayments: number }) => cents(m.expectedPayments));
    expect(shown).toEqual(await forecastMonths(org.id, book.map((n) => n.id)));
    expect(shown[0]).toBeGreaterThan(200_000);
    for (const m of body.projectedIncome) {
      expect(cents(m.principal) + cents(m.interest)).toBe(cents(m.expectedPayments));
      for (const v of [m.principal, m.interest, m.expectedPayments]) expect(cents(v) / 100).toBe(v);
    }
    // The interest-only loan's $50,000 and the matured loan's $2,500 are owed, and not monthly income.
    expect(body.dueAtMaturity).toEqual({ notes: 2, amount: 52_500 });
  });

  it("a lump due in the last month shown is mentioned, and one a month later is not", async () => {
    const org = await customer();
    const interestOnly = { interestRate: "12", currentBalance: "10000", monthlyPayment: "100" };
    await lend(org.id, { ...interestOnly, maturityDate: at("2027-12-15") });
    await lend(org.id, { ...interestOnly, currentBalance: "20000", monthlyPayment: "200", maturityDate: at("2028-01-15") });
    setNow();
    const body = await get("/api/finance/projections");
    expect(body.projectedIncome.at(-1)).toMatchObject({ month: "Dec 27", expectedPayments: 300 });
    expect(body.dueAtMaturity).toEqual({ notes: 1, amount: 10_000 });
  });

  it("a loan that would never be paid off leaves what remains unknown, not zero", async () => {
    const org = await customer();
    await lend(org.id, { interestRate: "12", monthlyPayment: "50", maturityDate: null });
    setNow();
    const body = await get("/api/finance/projections");
    expect(body.projectedIncome.every((m: { expectedPayments: number; principal: number }) => m.expectedPayments === 50 && m.principal === 0)).toBe(true);
    expect(body.amortizationSummary).toEqual({ totalExpectedInterest: null, totalPaymentsRemaining: null, activeNotes: 1 });
  });

  it("collected so far is principal and interest on the loans made, as a share of what was lent", async () => {
    const org = await customer();
    const live = await lend(org.id, {});
    const gone = await lend(org.id, { deletedAt: at("2026-07-01") });
    await lend(org.id, { status: "pending" });
    await pay(org.id, live.id);
    await pay(org.id, live.id, { status: "failed" });
    await pay(org.id, gone.id);
    setNow();
    const body = await get("/api/finance/projections");
    expect(body).toMatchObject({ totalLent: 10_000, totalCollected: 275, collectedPctOfLent: 2.8 });
    expect(Object.keys(body)).not.toEqual(expect.arrayContaining(["cashOnCashReturn"]));
    expect(Object.keys(body)).not.toEqual(expect.arrayContaining(["annualYield"]));
  });

  it("the notes a customer bought are their own book in the summary and never in the projection", async () => {
    const org = await customer();
    await buy(org.id, "A", 1_785_000, 24_266, "2027-01-15");
    await buy(org.id, "B", 1_000_050, 10_000, "2026-11-15");
    await buy(org.id, "C", 0, 10_000, "2026-11-15", "paid_off");
    setNow();
    const summary = await get("/api/finance/portfolio-summary");
    expect(summary).toMatchObject({ totalNotes: 0, activeNotes: 0, totalPortfolioValue: 0, totalMonthlyPayment: 0 });
    expect(summary.byBook.acquired).toMatchObject({
      totalNotes: 3, activeNotes: 2, totalPortfolioValue: 27_850.5, totalMonthlyPayment: 342.66, delinquentCount: 1,
    });
    const body = await get("/api/finance/projections");
    expect(body).toMatchObject({ totalLent: 0, totalCollected: 0, collectedPctOfLent: null });
    expect(body.projectedIncome.every((m: { expectedPayments: number }) => m.expectedPayments === 0)).toBe(true);
    // The Forecast tab reads neither book as an answer about the bought notes.
    await expect(forecaster.generateForecast(org.id, {})).rejects.toThrow("Notes you acquired aren't included.");
  });
});
