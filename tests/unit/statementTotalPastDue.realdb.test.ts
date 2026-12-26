/**
 * Borrower portal hunt 2026-12-21, finding 4, on a real database: the monthly
 * statement said one payment was past due to a borrower several months behind.
 * A borrower who paid the printed amount was still behind.
 *
 * Expected amounts are worked out by hand from the notes below.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("statementTotalPastDue");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("the statement states everything past due (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let regz: typeof import("../../shared/schema/reg-z");
  let d: typeof import("drizzle-orm");
  let orgId = 0;
  let borrowerId = 0;

  beforeAll(async () => {
    d = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    regz = await import("../../shared/schema/reg-z");
    ({ db } = await import("../../server/db"));
    orgId = (await db.insert(schema.organizations).values({ name: `Past due ${suffix}`, slug: `past-due-${suffix}`, ownerId: `past-due-${suffix}` }).returning())[0].id;
    borrowerId = (await db.insert(schema.leads).values({ organizationId: orgId, firstName: "Ana", lastName: "Ruiz" }).returning())[0].id;
  }, 60_000);

  afterAll(async () => {
    if (!orgId) return;
    const { eq } = d;
    await db.delete(regz.periodicStatements).where(eq(regz.periodicStatements.organizationId, orgId));
    await db.delete(regz.lateFeeAssessments).where(eq(regz.lateFeeAssessments.organizationId, orgId));
    await db.delete(schema.payments).where(eq(schema.payments.organizationId, orgId));
    await db.delete(schema.notes).where(eq(schema.notes.organizationId, orgId));
    await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
  }, 60_000);

  /** $500 a month, October 1 the first payment missed. */
  const missedSinceOctober = async (over: Partial<typeof schema.notes.$inferInsert> = {}) =>
    (await db.insert(schema.notes).values({
      organizationId: orgId, borrowerId, originalPrincipal: "10000.00", currentBalance: "8000.00", interestRate: "12", termMonths: 24,
      monthlyPayment: "500.00", status: "active", atrExemptionCode: "legacy", startDate: new Date("2026-03-01T00:00:00Z"),
      firstPaymentDate: new Date("2026-04-01T00:00:00Z"), nextPaymentDate: new Date("2026-10-01T00:00:00Z"), daysDelinquent: 92, ...over,
    }).returning())[0].id;

  const pastDue = async (noteId: number, asOf: string) => {
    const { generateStatementsForCycle } = await import("../../server/services/periodicStatements/index");
    await db.delete(regz.periodicStatements).where(d.eq(regz.periodicStatements.organizationId, orgId));
    await generateStatementsForCycle(orgId, new Date(asOf));
    const [row] = await db.select().from(regz.periodicStatements).where(d.eq(regz.periodicStatements.loanId, String(noteId)));
    return row.delinquencyInfo!;
  };

  it("three payments missed is three payments, and the first missed one is named", async () => {
    const note = await missedSinceOctober();
    // Made on January 1: October, November and December. January's is due today.
    const info = await pastDue(note, "2027-01-01T09:00:00Z");
    expect(info.totalAmountDelinquentCents).toBe(150_000);
    expect(info.delinquentSinceDate).toBe("2026-10-01");
    // The next day January's is past due as well.
    expect((await pastDue(note, "2027-01-02T09:00:00Z")).totalAmountDelinquentCents).toBe(200_000);
  });

  it("late fees owed are added, and money already paid toward October is taken off", async () => {
    const note = await missedSinceOctober();
    await db.insert(regz.lateFeeAssessments).values({
      organizationId: orgId, loanId: String(note), loanType: "note", periodStart: "2026-10-01", periodEnd: "2026-10-31", feeAmountCents: 2_500, justification: "test",
    });
    await db.insert(schema.payments).values({
      organizationId: orgId, noteId: note, amount: "200.00", principalAmount: "120.00", interestAmount: "80.00",
      paymentDate: new Date("2026-10-20T18:00:00Z"), dueDate: new Date("2026-10-01T00:00:00Z"), status: "completed",
    });
    expect((await pastDue(note, "2027-01-01T09:00:00Z")).totalAmountDelinquentCents).toBe(150_000 + 2_500 - 20_000);
  });

  it("never more than is left on the loan", async () => {
    // $700 left at 1% a month: $500 (interest 7.00), then 207.00 + 2.07.
    const note = await missedSinceOctober({ currentBalance: "700.00" });
    expect((await pastDue(note, "2027-01-01T09:00:00Z")).totalAmountDelinquentCents).toBe(50_000 + 20_907);
  });
});
