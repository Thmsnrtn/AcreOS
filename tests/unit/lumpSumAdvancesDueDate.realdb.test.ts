/**
 * DEFECT-0185, founder clarification 2026-12-12: a lump-sum payment advances
 * notes.next_payment_date by the whole installments it funds, so the
 * installments it paid stop reading as unpaid.
 *
 * Before, every posting advanced the date one month. A borrower three behind
 * who caught up in one payment still read two behind: reminders, the
 * delinquency ladder and the late-fee rule all treated installments the money
 * had paid as missed.
 *
 * Drives the REAL posting rule (`postServicedNotePayment`) against a REAL
 * Postgres, then the late-fee rule after it. Hand-computed: installment
 * $800.00, fee $50.00, grace 10 days.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("lumpSumAdvancesDueDate");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const at = (iso: string) => new Date(`${iso}T12:00:00Z`);
const day = (x: Date | string | null) => (x ? new Date(x).toISOString().slice(0, 10) : null);

describeReal("a lump-sum payment moves the note past every installment it funds (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let regz: typeof import("../../shared/schema/reg-z");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  let leadId = 0;
  let n = 0;

  const makeNote = async (nextPaymentDate: string) => {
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
        lateFee: "50.00",
        gracePeriodDays: 10,
        startDate: at("2097-01-15"),
        firstPaymentDate: at("2097-02-15"),
        nextPaymentDate: at(nextPaymentDate),
        status: "active",
        atrExemptionCode: "legacy",
      } as any)
      .returning();
    return note;
  };
  const reload = async (id: number) => {
    const { and, eq } = drizzle;
    const [row] = await db
      .select()
      .from(schema.notes)
      .where(and(eq(schema.notes.id, id), eq(schema.notes.organizationId, orgId)));
    return row;
  };
  const post = async (noteId: number, amountCents: number, when: string) => {
    const { postServicedNotePayment } = await import("../../server/services/borrower/portalPaymentPosting");
    const result = await postServicedNotePayment({
      note: await reload(noteId),
      amountCents,
      transactionId: `lump_${++n}_${suffix}`,
      source: "operator_recorded",
      paymentMethod: "check",
      sendReceipt: false,
      now: at(when),
    } as any);
    expect(result.outcome).toBe("posted");
    return reload(noteId);
  };
  const periods = async (noteId: number): Promise<string[]> => {
    const { and, eq } = drizzle;
    const rows = await db
      .select({ p: regz.lateFeeAssessments.periodStart })
      .from(regz.lateFeeAssessments)
      .where(and(eq(regz.lateFeeAssessments.organizationId, orgId), eq(regz.lateFeeAssessments.loanId, String(noteId))));
    return rows.map((r: { p: string }) => String(r.p)).sort();
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    regz = await import("../../shared/schema/reg-z");
    ({ db } = await import("../../server/db"));
    await import("../../server/services/borrower/portalPaymentPosting");
    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Lump sum ${suffix}`, slug: `lump-sum-${suffix}`, ownerId: `lump-sum-owner-${suffix}` })
      .returning();
    orgId = org.id;
    const [lead] = await db
      .insert(schema.leads)
      .values({ organizationId: orgId, firstName: "Bo", lastName: "Rrower" })
      .returning();
    leadId = lead.id;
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

  it("three behind, caught up in one payment: the note's next installment is the fourth, and the late-fee rule agrees", async () => {
    const fees = await import("../../server/services/notes/servicedLateFees");
    const note = await makeNote("2099-01-15");
    // Each missed installment carried its fee as its grace passed.
    for (const d of ["2099-01-26", "2099-02-26", "2099-03-26"]) {
      await fees.assessServicedNoteLateFee(note, at(d), null, true);
      await fees.assessRecentlyMissedInstallments(note, at(d), true);
    }
    expect(await periods(note.id)).toEqual(["2099-01-15", "2099-02-15", "2099-03-15"]);

    // Mar 28: three installments ($2,400.00) plus the three fees ($150.00).
    const after = await post(note.id, 255000, "2099-03-28");
    expect(day(after.nextPaymentDate)).toBe("2099-04-15");
    expect(await fees.outstandingServicedLateFeesCents(orgId, note.id)).toBe(0);

    // Nothing funded reads as missed: the next fee is April's, when its
    // grace passes — and only April's.
    for (const d of ["2099-04-20", "2099-04-27"]) {
      await fees.assessServicedNoteLateFee(after, at(d), null, true);
      await fees.assessRecentlyMissedInstallments(after, at(d), true);
    }
    expect(await periods(note.id)).toEqual(["2099-01-15", "2099-02-15", "2099-03-15", "2099-04-15"]);
  }, 60_000);

  it("a payment a year ahead of schedule moves the note one installment, exactly as before", async () => {
    const note = await makeNote("2099-03-15");
    const after = await post(note.id, 80000 * 12, "2099-03-10");
    expect(day(after.nextPaymentDate)).toBe("2099-04-15");
  }, 60_000);

  it("a payment short of one installment moves nothing", async () => {
    const note = await makeNote("2099-01-15");
    const after = await post(note.id, 40000, "2099-03-20");
    expect(day(after.nextPaymentDate)).toBe("2099-01-15");
  }, 60_000);

  it("the portal's catch-up amount, paid, leaves nothing due — part payment and fees included (2026-12-22)", async () => {
    const fees = await import("../../server/services/notes/servicedLateFees");
    const { buildBorrowerPortalLoan } = await import("../../server/services/borrower/portalView");
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    const portal = async (id: number, when: string) => {
      setSimulatedClockOffset(at(when).getTime() - Date.now());
      try {
        return await buildBorrowerPortalLoan(await reload(id), "b@example.test", { phase: "full" });
      } finally {
        setSimulatedClockOffset(0);
      }
    };
    const note = await makeNote("2099-01-15");
    await post(note.id, 30000, "2099-01-20");
    // No daily pass has run. The page records the fees whose grace has passed,
    // so the posting finds none it did not name.
    const before = await portal(note.id, "2099-03-28");
    const owed = before.lateFeesOwedCents;
    expect(owed).toBeGreaterThan(0);
    expect(await fees.outstandingServicedLateFeesCents(orgId, note.id)).toBe(owed);
    expect(before.amountDue).toEqual({
      paymentCents: 80000 - 30000 + owed,
      alreadyPaidCents: 30000,
      catchUp: { installments: 3, amountCents: 240000 - 30000 + owed },
    });

    await post(note.id, before.amountDue.catchUp!.amountCents, "2099-03-28");
    const after = await portal(note.id, "2099-03-28");
    expect(day(after.note.nextPaymentDate)).toBe("2099-04-15");
    expect(after.lateFeesOwedCents).toBe(0);
    expect(after.amountDue).toEqual({ paymentCents: 80000, alreadyPaidCents: 0, catchUp: null });
  }, 60_000);
});
