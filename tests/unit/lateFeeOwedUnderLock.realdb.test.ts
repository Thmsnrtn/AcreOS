/**
 * DEFECT-0185 (concurrency) — two different payments posting at once on one
 * serviced note could each collect the SAME late fee.
 *
 * `postServicedNotePayment` read the fee owed (assessed minus collected) and
 * the note's balance BEFORE its transaction, and only then locked the note.
 * Two postings racing each read "$50.00 owed" and "$120,000.00 balance", so
 * each carved $50.00 out of its payment as a collected fee — $100.00 collected
 * against a $50.00 fee, the floor at zero hiding the over-collection — and
 * each split against the pre-payment balance.
 *
 * The cure reads both under the note's row lock, inside the transaction: the
 * second posting waits for the first, then sees its committed payment row and
 * balance. This drives the REAL posting rule against a REAL Postgres, twice at
 * once, and reads back the ledger.
 *
 * Hand-computed (never derived from the code under test): $120,000.00 at 6.00%
 * → one month's interest $600.00; the $50.00 fee is owed once.
 *  - The posting that takes the lock first: $850.00 = $50.00 fee + $800.00,
 *    which is $600.00 interest + $200.00 principal → $119,800.00.
 *  - The second: nothing owed, so $850.00 = $599.00 interest (on $119,800.00)
 *    + $251.00 principal → $119,549.00.
 * The two payments are equal, so whichever wins the lock, the ledger reads the
 * same: $50.00 collected in total, balance $119,549.00, nothing owed.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("lateFeeOwedUnderLock");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("a late fee owed once is collected once, however many payments post at once (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let regz: typeof import("../../shared/schema/reg-z");
  let drizzle: typeof import("drizzle-orm");
  let orgId = 0;
  let noteId = 0;

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    regz = await import("../../shared/schema/reg-z");
    ({ db } = await import("../../server/db"));
    // Warm the posting module so both postings start from a loaded graph.
    await import("../../server/services/borrower/portalPaymentPosting");

    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Fee lock ${suffix}`, slug: `fee-lock-${suffix}`, ownerId: `fee-lock-owner-${suffix}` })
      .returning();
    orgId = org.id;
    const [lead] = await db
      .insert(schema.leads)
      .values({ organizationId: orgId, firstName: "Bo", lastName: "Rrower" })
      .returning();
    const [note] = await db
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
        // The current installment is far in the future, so neither posting
        // assesses a fee of its own: the one fee owed is the row seeded below.
        startDate: new Date("2099-01-15T12:00:00Z"),
        firstPaymentDate: new Date("2099-02-15T12:00:00Z"),
        nextPaymentDate: new Date("2099-02-15T12:00:00Z"),
        status: "active",
        atrExemptionCode: "legacy",
      } as any)
      .returning();
    noteId = note.id;
    // One missed earlier installment's fee, assessed and unpaid: $50.00 owed.
    await db.insert(regz.lateFeeAssessments).values({
      organizationId: orgId,
      loanId: String(noteId),
      loanType: "note",
      periodStart: "2099-01-15",
      periodEnd: "2099-02-14",
      feeAmountCents: 5000,
      justification: "test fixture: one missed installment past grace",
      status: "assessed",
    });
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

  it("two $850.00 payments at once collect the $50.00 fee once and split against the moved balance", async () => {
    const { and, eq } = drizzle;
    const { postServicedNotePayment } = await import("../../server/services/borrower/portalPaymentPosting");
    const { outstandingServicedLateFeesCents } = await import("../../server/services/notes/servicedLateFees");
    expect(await outstandingServicedLateFeesCents(orgId, noteId)).toBe(5000);

    // Both postings start from the SAME pre-payment snapshot, as two webhook
    // deliveries or a webhook and an operator entry would.
    const [snapshot] = await db
      .select()
      .from(schema.notes)
      .where(and(eq(schema.notes.id, noteId), eq(schema.notes.organizationId, orgId)));
    const post = (n: number) =>
      postServicedNotePayment({
        note: snapshot,
        amountCents: 85000,
        transactionId: `fee_lock_${n}_${suffix}`,
        source: "operator_recorded",
        paymentMethod: "check",
        sendReceipt: false,
      });
    // Hold the note's row lock from a third connection while both postings
    // start, so the race is not left to timing: each posting does all it does
    // before its lock, then waits here. Reads made before the lock (the old
    // order) both see "$50.00 owed"; reads made under it see the truth.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let held!: () => void;
    const holding = new Promise<void>((r) => (held = r));
    const holder = db.transaction(async (tx: any) => {
      await tx
        .select({ id: schema.notes.id })
        .from(schema.notes)
        .where(and(eq(schema.notes.id, noteId), eq(schema.notes.organizationId, orgId)))
        .for("update");
      held();
      await gate;
    });
    await holding;
    const pending = Promise.all([post(1), post(2)]);
    // Both postings are now queued on the lock (or still before it).
    await new Promise((r) => setTimeout(r, 2000));
    release();
    await holder;
    const results = await pending;
    expect(results.map((r) => r.outcome)).toEqual(["posted", "posted"]);

    const rows = await db
      .select()
      .from(schema.payments)
      .where(and(eq(schema.payments.organizationId, orgId), eq(schema.payments.noteId, noteId)));
    expect(rows).toHaveLength(2);
    const cents = (v: string | null) => Math.round(Number(v ?? 0) * 100);
    const byFee = [...rows].sort((a, b) => cents(b.lateFeeAmount) - cents(a.lateFeeAmount));
    // The first through the lock collects the fee; the second collects nothing.
    expect(byFee.map((r) => cents(r.lateFeeAmount))).toEqual([5000, 0]);
    expect([cents(byFee[0].interestAmount), cents(byFee[0].principalAmount)]).toEqual([60000, 20000]);
    expect([cents(byFee[1].interestAmount), cents(byFee[1].principalAmount)]).toEqual([59900, 25100]);

    const [after] = await db
      .select()
      .from(schema.notes)
      .where(and(eq(schema.notes.id, noteId), eq(schema.notes.organizationId, orgId)));
    expect(cents(after.currentBalance)).toBe(11954900);
    expect(await outstandingServicedLateFeesCents(orgId, noteId)).toBe(0);

    // The Reg-Z mirror agrees: fees applied once across both payments.
    const apps = await db
      .select()
      .from(regz.paymentApplications)
      .where(and(eq(regz.paymentApplications.organizationId, orgId), eq(regz.paymentApplications.loanId, String(noteId))));
    expect(apps.reduce((s: number, a: any) => s + Number(a.appliedToFeesCents), 0)).toBe(5000);
  }, 60_000);
});
