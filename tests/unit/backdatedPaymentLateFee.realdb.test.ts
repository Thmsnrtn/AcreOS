/**
 * DEFECT-0265 (3) — a payment recorded by hand is dated the day the money
 * was RECEIVED, and the late-fee rule measures from that day.
 *
 * A check that arrived inside grace and was typed in after grace used to be
 * assessed a late fee: the posting measured from the moment of entry. The
 * finance route now turns the lender's "date received" into the instant the
 * posting rule measures from (`receivedAtFor`); this drives that instant
 * through the REAL posting rule against a REAL Postgres, beside a control
 * note recorded without a date, and reads the ledger back.
 *
 * Hand-computed: both notes have an $800.00 installment due 2026-03-01, a
 * 10-day grace and a $50.00 late fee, so a payment after 2026-03-11 is late.
 * Both are recorded on 2026-03-20.
 *  - Note A, received 2026-03-05 (inside grace): no fee assessed; the payment
 *    row is dated 2026-03-05 (noon UTC); the full installment moves the due
 *    date to 2026-04-01.
 *  - Note B, no date (the control): dated 2026-03-20, and the $50.00 fee for
 *    the 2026-03-01 installment IS assessed — proving the fixture is one the
 *    rule would charge, so A's missing fee is the date's doing.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("backdatedPaymentLateFee");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const ENTERED = new Date("2026-03-20T15:00:00.000Z");

describeReal("a backdated recorded payment is measured from the day received (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let regz: typeof import("../../shared/schema/reg-z");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  const noteIds: { a: number; b: number } = { a: 0, b: 0 };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    regz = await import("../../shared/schema/reg-z");
    ({ db } = await import("../../server/db"));

    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Backdate ${suffix}`, slug: `backdate-${suffix}`, ownerId: `backdate-owner-${suffix}` })
      .returning();
    orgId = org.id;
    const [lead] = await db
      .insert(schema.leads)
      .values({ organizationId: orgId, firstName: "Bo", lastName: "Rrower" })
      .returning();
    const note = async () => {
      const [row] = await db
        .insert(schema.notes)
        .values({
          organizationId: orgId,
          borrowerId: lead.id,
          originalPrincipal: "120000.00",
          currentBalance: "120000.00",
          interestRate: "6.00",
          termMonths: 360,
          monthlyPayment: "800.00",
          lateFee: "50.00",
          gracePeriodDays: 10,
          startDate: new Date("2026-02-01T12:00:00Z"),
          firstPaymentDate: new Date("2026-03-01T00:00:00Z"),
          nextPaymentDate: new Date("2026-03-01T00:00:00Z"),
          status: "active",
          atrExemptionCode: "legacy",
        } as any)
        .returning();
      return row.id as number;
    };
    noteIds.a = await note();
    noteIds.b = await note();
  }, 60_000);

  afterAll(async () => {
    if (!db || !orgId) return;
    const { eq } = drizzle;
    await db.delete(regz.paymentApplications).where(eq(regz.paymentApplications.organizationId, orgId));
    await db.delete(regz.lateFeeAssessments).where(eq(regz.lateFeeAssessments.organizationId, orgId));
    await db.delete(schema.payments).where(eq(schema.payments.organizationId, orgId));
    await db.delete(schema.notes).where(eq(schema.notes.organizationId, orgId));
    await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
  }, 60_000);

  async function record(noteId: number, receivedDate: string | undefined) {
    const { and, eq } = drizzle;
    const { postServicedNotePayment } = await import("../../server/services/borrower/portalPaymentPosting");
    const { receivedAtFor } = await import("../../server/services/notes/paymentReceivedDate");
    const [note] = await db
      .select()
      .from(schema.notes)
      .where(and(eq(schema.notes.id, noteId), eq(schema.notes.organizationId, orgId)));
    const received = receivedAtFor(receivedDate, ENTERED, note.startDate);
    if (!received.ok) throw new Error(received.message);
    return postServicedNotePayment({
      note,
      amountCents: 80000,
      transactionId: `backdate_${noteId}_${suffix}`,
      source: "operator_recorded",
      paymentMethod: "check",
      now: received.at,
      sendReceipt: false,
    });
  }
  async function feesFor(noteId: number) {
    const { and, eq } = drizzle;
    return db
      .select({ periodStart: regz.lateFeeAssessments.periodStart, cents: regz.lateFeeAssessments.feeAmountCents })
      .from(regz.lateFeeAssessments)
      .where(and(eq(regz.lateFeeAssessments.organizationId, orgId), eq(regz.lateFeeAssessments.loanId, String(noteId))));
  }

  it("received inside grace, entered after it: no fee; the row is dated the day received; the due date moves", async () => {
    const result = await record(noteIds.a, "2026-03-05");
    expect(result.outcome).toBe("posted");
    if (result.outcome !== "posted") return;
    // A full installment: the due date moves (the fixture has no schedule
    // rows, so the outcome is `no_schedule_row`, not `partial`).
    expect(result.installment).toBe("no_schedule_row");
    expect(result.lateFeeCents).toBe(0);
    expect(new Date(result.payment.paymentDate as unknown as string).toISOString()).toBe("2026-03-05T12:00:00.000Z");
    expect(result.nextPaymentDate && new Date(result.nextPaymentDate).toISOString().slice(0, 10)).toBe("2026-04-01");
    expect(await feesFor(noteIds.a)).toEqual([]);
  });

  it("the control — the same note recorded without a date — is assessed the $50.00 fee", async () => {
    const result = await record(noteIds.b, undefined);
    expect(result.outcome).toBe("posted");
    if (result.outcome !== "posted") return;
    expect(new Date(result.payment.paymentDate as unknown as string).toISOString()).toBe(ENTERED.toISOString());
    expect(await feesFor(noteIds.b)).toEqual([{ periodStart: "2026-03-01", cents: 5000 }]);
  });
});
