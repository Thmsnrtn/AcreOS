/**
 * DEFECT-0185 residue — the ACH settlement posting (`postServicedNoteSettlement`)
 * inserted its payment row BEFORE locking the note and split against the
 * caller's snapshot balance. Two settlements on one note at once deadlocked
 * (each held the note's foreign-key share lock from its insert, then each
 * wanted FOR UPDATE: Postgres 40P01), and the later one split interest
 * against a balance the earlier one had already moved. A replay of a posted
 * settlement also reported a split recomputed at replay time, not the one
 * recorded.
 *
 * Real Postgres. A third connection holds the note's lock while both
 * settlements start, so the race is forced, not timed.
 *
 * Hand-computed: $120,000.00 at 6.00% → $600.00 interest. Two $800.00 debits:
 *  - first through the lock: $600.00 interest + $200.00 principal → $119,800.00;
 *  - second: $599.00 interest (on $119,800.00) + $201.00 principal → $119,599.00.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("achSettlementLockFirst");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("two ACH settlements on one note post in turn, against the moved balance (real DB)", () => {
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
    await import("../../server/services/borrower/portalPaymentPosting");
    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `ACH lock ${suffix}`, slug: `ach-lock-${suffix}`, ownerId: `ach-lock-owner-${suffix}` })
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
        startDate: new Date("2099-01-15T12:00:00Z"),
        firstPaymentDate: new Date("2099-02-15T12:00:00Z"),
        nextPaymentDate: new Date("2099-02-15T12:00:00Z"),
        status: "active",
        atrExemptionCode: "legacy",
      } as any)
      .returning();
    noteId = note.id;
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

  const readNote = async () => {
    const { and, eq } = drizzle;
    const [n] = await db
      .select()
      .from(schema.notes)
      .where(and(eq(schema.notes.id, noteId), eq(schema.notes.organizationId, orgId)));
    return n;
  };
  const cents = (v: string | null) => Math.round(Number(v ?? 0) * 100);

  it("both settle, in turn, each split against the balance the other left", async () => {
    const { and, eq } = drizzle;
    const { postServicedNoteSettlement } = await import("../../server/services/borrower/portalPaymentPosting");
    const snapshot = await readNote();
    const settle = (n: number) =>
      postServicedNoteSettlement({
        note: snapshot,
        attempt: { amountCents: 80000, dueDate: new Date(`2099-0${n + 1}-15T12:00:00Z`) },
        paymentIntentId: `pi_ach_lock_${n}_${suffix}`,
        settledAt: new Date(),
      });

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
    const pending = Promise.all([settle(1), settle(2)]);
    await new Promise((r) => setTimeout(r, 2000));
    release();
    await holder;
    const results = await pending;
    expect(results.map((r) => r.created)).toEqual([true, true]);

    const splits = results.map((r) => [r.interestCents, r.principalCents]).sort((a, b) => b[0] - a[0]);
    expect(splits).toEqual([
      [60000, 20000],
      [59900, 20100],
    ]);
    expect(cents((await readNote()).currentBalance)).toBe(11959900);
  }, 60_000);

  it("a replay reports the split its first posting recorded, and moves nothing", async () => {
    const { postServicedNoteSettlement } = await import("../../server/services/borrower/portalPaymentPosting");
    const before = await readNote();
    const replay = await postServicedNoteSettlement({
      note: before,
      attempt: { amountCents: 80000, dueDate: new Date("2099-02-15T12:00:00Z") },
      paymentIntentId: `pi_ach_lock_1_${suffix}`,
      settledAt: new Date(),
    });
    expect(replay.created).toBe(false);
    const { and, eq } = drizzle;
    const [row] = await db
      .select()
      .from(schema.payments)
      .where(and(eq(schema.payments.organizationId, orgId), eq(schema.payments.transactionId, `pi_ach_lock_1_${suffix}`)));
    expect([replay.interestCents, replay.principalCents]).toEqual([cents(row.interestAmount), cents(row.principalAmount)]);
    expect(replay.remainingBalanceCents).toBe(11959900);
    expect(cents((await readNote()).currentBalance)).toBe(11959900);
  }, 60_000);
});
