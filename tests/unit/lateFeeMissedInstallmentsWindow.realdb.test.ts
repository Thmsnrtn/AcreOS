/**
 * DEFECT-0185 (remaining half), founder ruling 2026-12-12 — Option A:
 * forward-only, a 7-day assessment window, never back-billed.
 *
 * Before: only a serviced note's CURRENT installment (its next payment date)
 * was ever assessed. A borrower three installments behind carried one fee,
 * because `next_payment_date` only moves when a payment posts.
 *
 * Now each installment AFTER the current one is assessed in the days after its
 * own grace ends, and never later: a borrower three behind carries three fees,
 * each recorded as its grace passes; a note whose date went stale long ago is
 * not walked back through the months it skipped.
 *
 * And one refusal plain Option A did not have: a later installment carries no
 * fee when an installment's worth of money ARRIVED during its period (or an
 * autopay debit was initiated then and is settling). A stale-date note can be
 * paid every month with each payment credited to an old date; nothing
 * credited to the later installment is then not evidence of a miss.
 *
 * Hand-computed (never derived from the code under test): grace 10 days, fee
 * $50.00, installment $800.00. An installment due on the 15th at 12:00 UTC is
 * fee-eligible from the 26th at 12:00 (floor(days past due) > 10), and the
 * walk takes it until 7 days after the 26th's UTC midnight.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("lateFeeMissedInstallmentsWindow");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const at = (iso: string) => new Date(`${iso}T12:00:00Z`);

describeReal("missed installments after the current one carry a fee each, forward-only (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let regz: typeof import("../../shared/schema/reg-z");
  let ach: typeof import("../../shared/schema/ach-autopay");
  let drizzle: typeof import("drizzle-orm");
  let fees: typeof import("../../server/services/notes/servicedLateFees");
  let orgId = 0;
  let leadId = 0;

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

  /** One day of the daily sweep, for one note: what runServicedLateFeeAssessmentPass does per note. */
  const sweepDay = async (note: any, day: string) => {
    const now = at(day);
    const current = await fees.assessServicedNoteLateFee(note, now, null, true);
    const later = await fees.assessRecentlyMissedInstallments(note, now, true);
    return { current, later };
  };

  const periods = async (noteId: number): Promise<string[]> => {
    const { and, eq } = drizzle;
    const rows = await db
      .select({ p: regz.lateFeeAssessments.periodStart, c: regz.lateFeeAssessments.feeAmountCents })
      .from(regz.lateFeeAssessments)
      .where(
        and(
          eq(regz.lateFeeAssessments.organizationId, orgId),
          eq(regz.lateFeeAssessments.loanType, "note"),
          eq(regz.lateFeeAssessments.loanId, String(noteId)),
        ),
      );
    for (const r of rows) expect(r.c).toBe(5000);
    return rows.map((r: { p: string }) => String(r.p)).sort();
  };

  const pay = async (noteId: number, amount: string, paymentDate: string, dueDate: string) => {
    await db.insert(schema.payments).values({
      organizationId: orgId,
      noteId,
      amount,
      principalAmount: amount,
      interestAmount: "0.00",
      paymentDate: at(paymentDate),
      dueDate: at(dueDate),
      status: "completed",
    } as any);
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    regz = await import("../../shared/schema/reg-z");
    ach = await import("../../shared/schema/ach-autopay");
    ({ db } = await import("../../server/db"));
    fees = await import("../../server/services/notes/servicedLateFees");
    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Missed window ${suffix}`, slug: `missed-window-${suffix}`, ownerId: `missed-window-owner-${suffix}` })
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
    await db.delete(ach.achDebitAttempts).where(eq(ach.achDebitAttempts.organizationId, orgId));
    await db.delete(ach.achMandates).where(eq(ach.achMandates.organizationId, orgId));
    await db.delete(regz.lateFeeAssessments).where(eq(regz.lateFeeAssessments.organizationId, orgId));
    await db.delete(schema.payments).where(eq(schema.payments.organizationId, orgId));
    await db.delete(schema.notes).where(eq(schema.notes.organizationId, orgId));
    await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
  }, 60_000);

  it("three missed installments carry three fees, each recorded as its own grace passes", async () => {
    const note = await makeNote("2099-01-15");
    // Jan 26: the current installment (Jan 15) passes grace.
    expect((await sweepDay(note, "2099-01-26")).current.assessed).toBe(true);
    expect(await periods(note.id)).toEqual(["2099-01-15"]);
    // Feb 25: Feb 15 is still within grace (10 days past due).
    expect((await sweepDay(note, "2099-02-25")).later).toEqual({ assessed: 0, alreadyAssessed: 0 });
    // Feb 26: it passes; the current installment is not billed twice.
    const feb26 = await sweepDay(note, "2099-02-26");
    expect(feb26.current.alreadyExisted).toBe(true);
    expect(feb26.later).toEqual({ assessed: 1, alreadyAssessed: 0 });
    // Mar 26: the third.
    expect((await sweepDay(note, "2099-03-26")).later).toEqual({ assessed: 1, alreadyAssessed: 0 });
    expect(await periods(note.id)).toEqual(["2099-01-15", "2099-02-15", "2099-03-15"]);
    // Re-running a day is a no-op.
    expect((await sweepDay(note, "2099-03-26")).later).toEqual({ assessed: 0, alreadyAssessed: 1 });
    expect(await periods(note.id)).toHaveLength(3);
  });

  it("a missed sweep day is caught up within the window, and an installment older than the window is never billed", async () => {
    const caughtUp = await makeNote("2099-01-15");
    // Feb 15 is first eligible Feb 26; the window runs to Mar 5 00:00 UTC.
    expect((await fees.assessRecentlyMissedInstallments(caughtUp, at("2099-03-04"), true)).assessed).toBe(1);
    expect(await periods(caughtUp.id)).toEqual(["2099-02-15"]);

    const tooLate = await makeNote("2099-01-15");
    expect((await fees.assessRecentlyMissedInstallments(tooLate, at("2099-03-05"), true)).assessed).toBe(0);
    expect(await periods(tooLate.id)).toEqual([]);
  });

  it("a stale next-payment date is not walked back: only the installment whose grace just ended is assessed", async () => {
    // A date that went stale a year before (pre-DEFECT-0253 hand payments).
    const note = await makeNote("2098-03-15");
    const r = await fees.assessRecentlyMissedInstallments(note, at("2099-03-26"), true);
    expect(r).toEqual({ assessed: 1, alreadyAssessed: 0 });
    // Not 2098-04-15 … 2099-02-15 — eleven months that are never billed.
    expect(await periods(note.id)).toEqual(["2099-03-15"]);
  });

  it("a stale-date note paid this period carries no fee for it — the money arrived, credited to an old date", async () => {
    const paid = await makeNote("2098-03-15");
    // An installment's worth received Mar 10, posted against the stale due date.
    await pay(paid.id, "800.00", "2099-03-10", "2098-03-15");
    expect(await fees.assessRecentlyMissedInstallments(paid, at("2099-03-26"), true)).toEqual({
      assessed: 0,
      alreadyAssessed: 0,
    });
    expect(await periods(paid.id)).toEqual([]);

    // A payment received before the period opened (Feb 14) does not count for it.
    const early = await makeNote("2098-03-15");
    await pay(early.id, "800.00", "2099-02-14", "2098-03-15");
    expect((await fees.assessRecentlyMissedInstallments(early, at("2099-03-26"), true)).assessed).toBe(1);

    // Nor does a short one: $400.00 of an $800.00 installment is still a miss.
    const short = await makeNote("2098-03-15");
    await pay(short.id, "400.00", "2099-03-10", "2098-03-15");
    expect((await fees.assessRecentlyMissedInstallments(short, at("2099-03-26"), true)).assessed).toBe(1);
  });

  it("an autopay debit initiated during the period and still settling refuses the fee; a failed one does not", async () => {
    const debit = async (noteId: number, status: string) => {
      const [mandate] = await db
        .insert(ach.achMandates)
        .values({
          organizationId: orgId,
          noteId,
          borrowerLeadId: leadId,
          authorizationText: "test fixture",
          authorizationTextVersion: "test",
          agreedAt: at("2098-01-01"),
          agreedByEmail: "borrower@example.invalid",
          maxAmountCents: 80000,
          scheduleDescription: "monthly",
          status: "active",
        } as any)
        .returning();
      await db.insert(ach.achDebitAttempts).values({
        organizationId: orgId,
        noteId,
        mandateId: mandate.id,
        periodKey: "2098-03-15",
        idempotencyKey: `ach:note:${noteId}:2098-03-15:a1:${suffix}`,
        amountCents: 80000,
        // Debiting the stale installment: its due date is not the later one's.
        dueDate: at("2098-03-15"),
        status,
        createdAt: at("2099-03-12"),
      } as any);
    };
    const settling = await makeNote("2098-03-15");
    await debit(settling.id, "submitted");
    expect((await fees.assessRecentlyMissedInstallments(settling, at("2099-03-26"), true)).assessed).toBe(0);

    const failed = await makeNote("2098-03-15");
    await debit(failed.id, "failed");
    expect((await fees.assessRecentlyMissedInstallments(failed, at("2099-03-26"), true)).assessed).toBe(1);
  });

  it("a payoff good through a later date quotes the window installments the sweep will assess by then — and not older ones", async () => {
    const note = await makeNote("2099-01-15");
    // Feb 20: the current installment (Jan 15) is unassessed and owed; Feb 15
    // passes grace Feb 26.
    expect(await fees.lateFeeDueByCents(note, at("2099-02-25"), at("2099-02-20"))).toBe(5000);
    expect(await fees.lateFeeDueByCents(note, at("2099-03-01"), at("2099-02-20"))).toBe(10000);

    // A stale note: the year of skipped months is never quoted, only the
    // current installment and the one passing grace by the quote's date.
    const stale = await makeNote("2098-03-15");
    expect(await fees.lateFeeDueByCents(stale, at("2099-03-27"), at("2099-03-25"))).toBe(10000);
    // Once both are recorded they are in what is owed, not quoted again.
    await sweepDay(stale, "2099-03-26");
    expect(await periods(stale.id)).toEqual(["2098-03-15", "2099-03-15"]);
    expect(await fees.lateFeeDueByCents(stale, at("2099-03-27"), at("2099-03-26"))).toBe(0);
  });

  it("nothing is walked on a defaulted note", async () => {
    const note = await makeNote("2099-01-15");
    expect(
      await fees.assessRecentlyMissedInstallments({ ...note, status: "defaulted" }, at("2099-02-26"), true),
    ).toEqual({ assessed: 0, alreadyAssessed: 0 });
    expect(await periods(note.id)).toEqual([]);
  });
});
