/**
 * Founder ruling 2026-12-20, item 5, on a real database: every note FIGURE
 * counts the open notes `classifyNote` names (stored "active" or
 * "delinquent"), and every late count is `classifyNote`'s.
 *
 * Before, each of these readers narrowed to `status = 'active'` in SQL, so a
 * note the servicer had marked delinquent — the note they most need to see —
 * vanished from the count, the balance, the monthly figure and the late
 * count. The book below has one note of each shape, and every expected
 * number is counted by hand from it:
 *
 *   A  active,     due in 20 days, $100/mo, balance $1,000   performing
 *   B  delinquent, due 30 days ago, $200/mo, balance $2,000, matured   late
 *   C  paid_off,   $400/mo, balance $0                         excluded
 *   D  active,     due 3 days ago, $800/mo, balance $8,000     late
 *   E  active,     due LATER TODAY, $1,600/mo, balance $16,000 performing
 *
 * Open = A, B, D, E (4). Balance = 27,000. Monthly = 2,700. Late = B, D.
 * E pins the day rule: a due timestamp a few hours from now is not overdue.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("noteFiguresReadOpenNotes");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;

describeReal("note figures read the open notes, and late is classifyNote's (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  const ids: Record<"A" | "B" | "C" | "D" | "E", number> = { A: 0, B: 0, C: 0, D: 0, E: 0 };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Open notes ${suffix}`, slug: `open-notes-${suffix}`, ownerId: `open-notes-owner-${suffix}` })
      .returning();
    orgId = org.id;

    const now = Date.now();
    // E is due later today in UTC calendar terms: noon UTC today if that is
    // still ahead, otherwise one minute before midnight UTC.
    const todayNoon = new Date(new Date().setUTCHours(12, 0, 0, 0));
    const laterToday = todayNoon.getTime() > now ? todayNoon : new Date(new Date().setUTCHours(23, 59, 0, 0));
    const base = {
      organizationId: orgId,
      interestRate: "6.00",
      termMonths: 120,
      startDate: new Date("2024-01-15T12:00:00Z"),
      firstPaymentDate: new Date("2024-02-15T12:00:00Z"),
      atrExemptionCode: "legacy",
      originalPrincipal: "20000",
    };
    const rows: Array<[keyof typeof ids, string, string, string, Date | null, Date]> = [
      ["A", "active", "100", "1000", new Date(now + 20 * DAY), new Date(now + 3650 * DAY)],
      ["B", "delinquent", "200", "2000", new Date(now - 30 * DAY), new Date(now - 10 * DAY)],
      ["C", "paid_off", "400", "0", null, new Date(now - 10 * DAY)],
      ["D", "active", "800", "8000", new Date(now - 3 * DAY), new Date(now + 3650 * DAY)],
      ["E", "active", "1600", "16000", laterToday, new Date(now + 3650 * DAY)],
    ];
    for (const [key, status, monthlyPayment, currentBalance, nextPaymentDate, maturityDate] of rows) {
      const [n] = await db
        .insert(schema.notes)
        .values({ ...base, status, monthlyPayment, currentBalance, nextPaymentDate, maturityDate } as any)
        .returning();
      ids[key] = n.id;
    }
  }, 60_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { eq } = drizzle;
    await db.delete(schema.systemAlerts).where(eq(schema.systemAlerts.organizationId, orgId));
    await db.delete(schema.notes).where(eq(schema.notes.organizationId, orgId));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
  }, 60_000);

  it("Pax and MCP totals: the open notes, delinquent included", async () => {
    const { activeNoteTotals } = await import("../../server/storage/bookAggregates");
    expect(await activeNoteTotals(orgId)).toEqual({ activeNotesCount: 4, totalOutstandingBalance: 27000, monthlyCashflow: 2700 });
  });

  it("the agent's delinquency check: classifyNote's late notes, oldest due first, status-only late included", async () => {
    const { lateOpenNotes } = await import("../../server/storage/bookAggregates");
    const late = await lateOpenNotes(orgId, new Date());
    expect(late.map((n: { id: number }) => n.id)).toEqual([ids.B, ids.D]);
  });

  it("the VA briefing: open count, open monthly, and late — not 'due timestamp passed'", async () => {
    const { vaBriefingFigures } = await import("../../server/storage/vaBriefingFigures");
    const f = await vaBriefingFigures(orgId, new Date());
    expect(f.activeNoteCount).toBe(4);
    expect(f.monthlyCashflow).toBe(2700);
    expect(f.overduePayments).toBe(2);
  });

  it("Pax's book context: the serviced-notes figures and the recent list", async () => {
    const { paxBookContext } = await import("../../server/storage/paxBookContext");
    const ctx = await paxBookContext(orgId, new Date(Date.now() - 7 * DAY));
    expect(ctx.servicedNotes.count).toBe(5);
    expect(ctx.servicedNotes.active).toBe(4);
    expect(ctx.servicedNotes.monthlyCashflow).toBe(2700);
    expect(ctx.servicedNotes.totalOutstanding).toBe(27000);
    expect(ctx.servicedNotes.recentActive.map((n: { id: number }) => n.id).sort()).toEqual([ids.A, ids.B, ids.D, ids.E].sort());
  });

  it("dashboard stats and the analytics notes value", async () => {
    const { storage } = await import("../../server/storage");
    const stats = await storage.getDashboardStats(orgId);
    expect(stats.activeNotes).toBe(4);
    expect(stats.monthlyRevenue).toBe(2700);
    expect(await storage.getActiveNotesValue(orgId)).toBe(27000);
    expect(await storage.getNoteCount(orgId)).toBe(4);
  });

  it("the P&L's notes-receivable block", async () => {
    const { getPortfolioPnl } = await import("../../server/services/portfolioPnl");
    const r = await getPortfolioPnl(orgId, new Date(Date.now() - 365 * DAY), new Date());
    expect(r.notesReceivable.count).toBe(4);
    expect(r.notesReceivable.outstanding).toBe(27000);
    expect(r.notesReceivable.monthlyIncome).toBe(2700);
  });

  it("the stress test and the annual summary count the delinquent note", async () => {
    const { stressTestPortfolio } = await import("../../server/services/financeEnhancements");
    const s = await stressTestPortfolio(orgId, 0.25);
    expect(s.totalNotes).toBe(4);
    expect(s.totalMonthlyIncome).toBe(2700);
    // 25% of 4 notes = 1 at risk: the largest payment, E's $1,600.
    expect(s.notesAtRisk).toBe(1);
    expect(s.incomeReduction).toBe(1600);

    const { getPortfolioAnnualSummary } = await import("../../server/services/bookkeeping");
    const a = await getPortfolioAnnualSummary(orgId, new Date().getUTCFullYear());
    expect(a.activeNotesCount).toBe(4);
    expect(a.paidOffNotesCount).toBe(1);
  });

  it("the past-maturity alert names the matured delinquent note", async () => {
    const { runPortfolioHealthJob } = await import("../../server/services/portfolioHealth");
    await runPortfolioHealthJob(orgId);
    const { eq, and } = drizzle;
    const [alert] = await db
      .select()
      .from(schema.systemAlerts)
      .where(and(eq(schema.systemAlerts.organizationId, orgId), eq(schema.systemAlerts.type, "note_overdue")));
    expect(alert, "a matured delinquent note raises the past-maturity alert").toBeTruthy();
    expect(alert.title).toBe("1 Note Past Maturity");
    expect(alert.message).toContain("1 open note is past their maturity date");
    expect(JSON.stringify(alert.metadata)).toContain(String(ids.B));
  }, 60_000);
});
