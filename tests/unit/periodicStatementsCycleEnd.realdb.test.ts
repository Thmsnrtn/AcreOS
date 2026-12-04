/**
 * Cycle-end anchor — a payment applied ON the last day of a month is IN
 * that month's cycle (real DB).
 *
 * THE DEFECT (hunt record: hidden_files/hunt-cycleend-ytd-2026-11.md):
 * generateStatementsForCycle computed cycleEnd as
 * Date.UTC(year, month + 1, 0) — midnight at the START of the last day —
 * and every figure query bounds `<= cycleEnd`. A payment applied later
 * on the last day therefore fell outside its own cycle and out of the
 * statement's YTD totals. The D4 / settlement-proof realdb legs caught
 * it only when their shards happened to execute on a month's last day
 * (2026-11-30: ytdPrincipalCents expected 20000, got 0); on every other
 * day the same suites passed on the defective code.
 *
 * THIS LEG is date-independent by construction: it pins the payment's
 * appliedAt to 15:30 UTC on the last day of the run's month and the
 * statement's asOf to 16:00 UTC the same day, so it fails on the old
 * anchor on ANY run date and passes on the cured one.
 *
 * Hand-computed expectations (never derived from the code under test):
 * $800.00 applied on a $120,000.00 balance → principal $200.00,
 * interest $600.00 in the cycle's YTD totals.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

// Module scope, BEFORE anything imports server/db.
useRealDb("periodicStatementsCycleEnd");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("periodic statement cycle end includes the last day (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let regz: typeof import("../../shared/schema/reg-z");
  let drizzle: typeof import("drizzle-orm");
  let orgId: number;
  let userId: any;
  let leadId: number;
  let noteId: number;

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    regz = await import("../../shared/schema/reg-z");
    ({ db } = await import("../../server/db"));

    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `CycleEnd ${suffix}`, slug: `cycleend-${suffix}`, ownerId: `cycleend-owner-${suffix}` })
      .returning();
    orgId = org.id;

    const [user] = await db
      .insert(schema.users)
      .values({
        email: `cycleend-${suffix}@example.test`,
        password: "synthetic-test-hash-not-a-credential",
        firstName: "Cy",
        lastName: "Cle",
      })
      .returning();
    userId = user.id;

    const [lead] = await db
      .insert(schema.leads)
      .values({ organizationId: orgId, firstName: "Bo", lastName: "Rrower" })
      .returning();
    leadId = lead.id;

    const [note] = await db
      .insert(schema.notes)
      .values({
        organizationId: orgId,
        borrowerId: leadId,
        originalPrincipal: "120000.00",
        currentBalance: "120000.00",
        interestRate: "6.00",
        termMonths: 360,
        monthlyPayment: "800.00",
        startDate: new Date("2099-01-15T12:00:00Z"),
        firstPaymentDate: new Date("2099-02-15T12:00:00Z"),
        nextPaymentDate: new Date("2099-02-15T12:00:00Z"),
        status: "active",
        atrExemptionCode: "legacy",
        amortizationSchedule: [
          { paymentNumber: 1, dueDate: "2099-02-15", payment: 800, principal: 200, interest: 600, balance: 119800, status: "pending" },
          { paymentNumber: 2, dueDate: "2099-03-15", payment: 800, principal: 201, interest: 599, balance: 119599, status: "pending" },
        ],
      } as any)
      .returning();
    noteId = note.id as number;

    // The pinned instant: 15:30 UTC on the last day of the current month.
    // Under the old start-of-day anchor this is AFTER cycleEnd; under the
    // cured end-of-day anchor it is inside the cycle.
    const now = new Date();
    const lastDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0));
    const appliedAt = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), lastDay.getUTCDate(), 15, 30, 0),
    );

    const [payment] = await db
      .insert(schema.payments)
      .values({
        organizationId: orgId,
        noteId,
        amount: "800.00",
        principalAmount: "200.00",
        interestAmount: "600.00",
        paymentDate: appliedAt,
        dueDate: appliedAt,
        paymentMethod: "ach",
        status: "completed",
        transactionId: `cycleend_${suffix}`,
      })
      .returning();

    await db.insert(regz.paymentApplications).values({
      organizationId: orgId,
      loanId: String(noteId),
      loanType: "note",
      paymentId: String(payment.id),
      receivedAt: appliedAt,
      appliedAt,
      appliedToPrincipalCents: 20000,
      appliedToInterestCents: 60000,
      appliedToEscrowCents: 0,
      appliedToFeesCents: 0,
      appliedToSuspenseCents: 0,
    });
  }, 60_000);

  afterAll(async () => {
    if (!db) return;
    const { eq } = drizzle;
    if (orgId) {
      await db.delete(schema.periodicStatements).where(eq(schema.periodicStatements.organizationId, orgId));
      await db.delete(regz.paymentApplications).where(eq(regz.paymentApplications.organizationId, orgId));
      await db.delete(schema.payments).where(eq(schema.payments.organizationId, orgId));
      await db.delete(schema.notes).where(eq(schema.notes.organizationId, orgId));
      await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
      await db.delete(schema.users).where(eq(schema.users.id, userId));
      await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
    }
  }, 60_000);

  it("the statement for the cycle includes the last-day payment in its YTD totals", async () => {
    const { eq, and } = drizzle;
    const { generateStatementsForCycle } = await import("../../server/services/periodicStatements/index");
    const now = new Date();
    const asOf = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0, 16, 0, 0));
    await generateStatementsForCycle(orgId, asOf);

    const cycleStart = `${asOf.getUTCFullYear()}-${String(asOf.getUTCMonth() + 1).padStart(2, "0")}-01`;
    const stmts = await db
      .select()
      .from(schema.periodicStatements)
      .where(
        and(
          eq(schema.periodicStatements.organizationId, orgId),
          eq(schema.periodicStatements.loanId, String(noteId)),
          eq(schema.periodicStatements.loanType, "note"),
        ),
      );
    const s = stmts.find((r: any) => r.cycleStart === cycleStart);
    expect(s).toBeDefined();
    expect(s.ytdPrincipalCents).toBe(20000); // $200.00
    expect(s.ytdInterestCents).toBe(60000); // $600.00
  }, 60_000);
});
