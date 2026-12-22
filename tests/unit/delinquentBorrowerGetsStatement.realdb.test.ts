/**
 * Founder ruling 2026-12-20 (#1043, comment 7898071254), on a real database:
 * periodic statements DO go to stored-delinquent borrowers. "Statement duties
 * do not pause when a borrower falls behind."
 *
 * Before, generateStatementsForCycle read its loans with
 * `status = 'active'`, so the moment a servicer marked a note delinquent its
 * borrower silently stopped receiving statements. The book below is one
 * borrower with three notes, identical but for stored status:
 *
 *   ACTIVE      status "active"      gets a statement (always did)
 *   DELINQUENT  status "delinquent"  gets a statement (the ruling)
 *   PAID        status "paid_off"    gets none — nothing is owed
 *
 * The expectations are the ruling's population, counted by hand, never
 * derived from the code under test.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

// Module scope, BEFORE anything imports server/db.
useRealDb("delinquentBorrowerGetsStatement");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("a stored-delinquent borrower still gets a periodic statement (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  let leadId = 0;
  const ids: Record<"ACTIVE" | "DELINQUENT" | "PAID", number> = { ACTIVE: 0, DELINQUENT: 0, PAID: 0 };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));

    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Delinquent stmt ${suffix}`, slug: `delinquent-stmt-${suffix}`, ownerId: `delinquent-stmt-owner-${suffix}` })
      .returning();
    orgId = org.id;

    const [lead] = await db
      .insert(schema.leads)
      .values({ organizationId: orgId, firstName: "Del", lastName: "Inquent" })
      .returning();
    leadId = lead.id;

    // The same loan shape the cycle-end leg proves generates a statement;
    // only the stored status differs between the three rows.
    const base = {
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
      atrExemptionCode: "legacy",
      amortizationSchedule: [
        { paymentNumber: 1, dueDate: "2099-02-15", payment: 800, principal: 200, interest: 600, balance: 119800, status: "pending" },
        { paymentNumber: 2, dueDate: "2099-03-15", payment: 800, principal: 201, interest: 599, balance: 119599, status: "pending" },
      ],
    };
    const rows: Array<[keyof typeof ids, string]> = [
      ["ACTIVE", "active"],
      ["DELINQUENT", "delinquent"],
      ["PAID", "paid_off"],
    ];
    for (const [key, status] of rows) {
      const [n] = await db
        .insert(schema.notes)
        .values({ ...base, status } as any)
        .returning();
      ids[key] = n.id as number;
    }
  }, 60_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { eq } = drizzle;
    await db.delete(schema.periodicStatements).where(eq(schema.periodicStatements.organizationId, orgId));
    await db.delete(schema.notes).where(eq(schema.notes.organizationId, orgId));
    await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
  }, 60_000);

  it("the cycle's statements cover the active AND the delinquent note, and not the paid-off one", async () => {
    const { eq, and } = drizzle;
    const { generateStatementsForCycle } = await import("../../server/services/periodicStatements/index");
    const now = new Date();
    const asOf = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 15, 12, 0, 0));
    await generateStatementsForCycle(orgId, asOf);

    const stmts = await db
      .select()
      .from(schema.periodicStatements)
      .where(and(eq(schema.periodicStatements.organizationId, orgId), eq(schema.periodicStatements.loanType, "note")));
    const loans = new Set(stmts.map((r: any) => String(r.loanId)));
    expect(loans.has(String(ids.ACTIVE)), "the active note's statement (the control)").toBe(true);
    expect(loans.has(String(ids.DELINQUENT)), "the delinquent note's statement — the ruling").toBe(true);
    expect(loans.has(String(ids.PAID)), "a paid-off note owes no statement").toBe(false);
  }, 60_000);
});
