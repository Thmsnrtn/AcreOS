/**
 * Q8 Money Ledger P1 — the serviced-note kernel is the one writer (real DB).
 *
 * Drives the REAL kernel entry points in
 * server/services/borrower/portalPaymentPosting.ts against a real Postgres
 * built from this repository:
 *
 *   - ACH settlement posts through postServicedNoteSettlement: payments row,
 *     payment_applications mirror, balance move — and a replay creates
 *     nothing (org-scoped conflict read-back).
 *   - ACH reversal posts through postServicedNoteAchReversal: negative row,
 *     original flipped to failed, principal restored, negative mirror.
 *   - THE P1 BEHAVIOUR CHANGE, proven: an ACH reversal whose payment id
 *     belongs to ANOTHER org posts nothing — the org predicates the old
 *     achAutopay copy was missing (design §1.4 item 2) refuse it. Before P1
 *     this call would have reversed the other tenant's payment.
 *   - Card refund posts through postServicedNoteCardRefundReversals:
 *     negative card_refund row + restored principal.
 *   - The dispute flagger touches ONLY dispute_* columns, org-scoped: a
 *     cross-org flag changes nothing, and amounts never move.
 *
 * Hand-computed expectations: $800.00 on a $120,000.00 balance at 6.00% →
 * interest $600.00, principal $200.00 (the split the shared splitPaymentCents
 * produces, as pinned by paymentApplicationsPosting.realdb.test.ts).
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("servicedNoteKernelConsolidation.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("serviced-note kernel consolidation (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  let db: any;
  let schema: typeof import("../../shared/schema");
  let regz: typeof import("../../shared/schema/reg-z");
  let drizzle: typeof import("drizzle-orm");
  let kernel: typeof import("../../server/services/borrower/portalPaymentPosting");
  let orgA = 0;
  let orgB = 0;
  let leadA = 0;
  let leadB = 0;

  async function insertNote(orgId: number, leadId: number): Promise<number> {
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
    return note.id as number;
  }

  async function makeOrg(tag: string): Promise<{ orgId: number; leadId: number }> {
    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `P1 Kernel ${tag} ${suffix}`, slug: `p1-kernel-${tag}-${suffix}`, ownerId: `p1-owner-${tag}-${suffix}` })
      .returning();
    const [lead] = await db
      .insert(schema.leads)
      .values({ organizationId: org.id, firstName: "Bo", lastName: "Rrower" })
      .returning();
    return { orgId: org.id, leadId: lead.id };
  }

  async function paymentByTxn(txn: string) {
    const { eq } = drizzle;
    const [row] = await db.select().from(schema.payments).where(eq(schema.payments.transactionId, txn));
    return row;
  }

  async function noteBalance(noteId: number): Promise<string> {
    const { eq } = drizzle;
    const [row] = await db.select().from(schema.notes).where(eq(schema.notes.id, noteId));
    return row.currentBalance;
  }

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    regz = await import("../../shared/schema/reg-z");
    ({ db } = await import("../../server/db"));
    kernel = await import("../../server/services/borrower/portalPaymentPosting");
    ({ orgId: orgA, leadId: leadA } = await makeOrg("a"));
    ({ orgId: orgB, leadId: leadB } = await makeOrg("b"));
  });

  afterAll(async () => {
    if (!db) return;
    const { eq, inArray } = drizzle;
    for (const orgId of [orgA, orgB]) {
      if (!orgId) continue;
      await db.delete(regz.paymentApplications).where(eq(regz.paymentApplications.organizationId, orgId));
      await db.delete(schema.payments).where(eq(schema.payments.organizationId, orgId));
      await db.delete(schema.notes).where(eq(schema.notes.organizationId, orgId));
      await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
      await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
    }
    void inArray;
  });

  it("ACH settlement posts row + mirror + balance move, and a replay creates nothing", async () => {
    const noteId = await insertNote(orgA, leadA);
    const [note] = await db.select().from(schema.notes).where(drizzle.eq(schema.notes.id, noteId));
    const settledAt = new Date("2099-02-15T12:00:00Z");
    const input = {
      note,
      attempt: { amountCents: 80000, dueDate: new Date("2099-02-15T12:00:00Z") },
      paymentIntentId: `pi_p1_settle_${suffix}`,
      settledAt,
    };
    const first = await kernel.postServicedNoteSettlement(input as any);
    expect(first.created).toBe(true);
    expect(first.principalCents).toBe(20000);
    expect(first.interestCents).toBe(60000);
    expect(first.lateFeeCents).toBe(0);
    expect(Number(await noteBalance(noteId))).toBe(119800);

    const row = await paymentByTxn(input.paymentIntentId);
    expect(row).toMatchObject({ organizationId: orgA, noteId, status: "completed", paymentMethod: "ach" });
    const apps = await db
      .select()
      .from(regz.paymentApplications)
      .where(drizzle.eq(regz.paymentApplications.paymentId, String(row.id)));
    expect(apps).toHaveLength(1);
    expect(apps[0]).toMatchObject({ appliedToPrincipalCents: 20000, appliedToInterestCents: 60000 });

    const replay = await kernel.postServicedNoteSettlement(input as any);
    expect(replay.created).toBe(false);
    expect(replay.paymentId).toBe(row.id);
    expect(Number(await noteBalance(noteId))).toBe(119800);
  });

  it("ACH reversal restores principal and flips the original — and a cross-org reversal posts NOTHING", async () => {
    const noteId = await insertNote(orgA, leadA);
    const [note] = await db.select().from(schema.notes).where(drizzle.eq(schema.notes.id, noteId));
    const settledAt = new Date("2099-02-15T12:00:00Z");
    const pi = `pi_p1_reverse_${suffix}`;
    const settled = await kernel.postServicedNoteSettlement({
      note,
      attempt: { amountCents: 80000, dueDate: settledAt },
      paymentIntentId: pi,
      settledAt,
    } as any);
    expect(settled.created).toBe(true);
    expect(Number(await noteBalance(noteId))).toBe(119800);

    // Cross-org attempt: org B tries to reverse org A's payment by id.
    const cross = await kernel.postServicedNoteAchReversal({
      organizationId: orgB,
      paymentId: settled.paymentId,
      reversalTransactionId: `${pi}:return`,
      returnCode: { code: "R01", description: "Insufficient funds" },
      returnedAt: new Date("2099-02-18T12:00:00Z"),
    });
    expect(cross).toEqual({ reversalPaymentId: null, created: false, dueAgainOn: null });
    const untouched = await paymentByTxn(pi);
    expect(untouched.status).toBe("completed");
    expect(await paymentByTxn(`${pi}:return`)).toBeUndefined();
    expect(Number(await noteBalance(noteId))).toBe(119800);

    // Same-org reversal: the real thing.
    const reversal = await kernel.postServicedNoteAchReversal({
      organizationId: orgA,
      paymentId: settled.paymentId,
      reversalTransactionId: `${pi}:return`,
      returnCode: { code: "R01", description: "Insufficient funds" },
      returnedAt: new Date("2099-02-18T12:00:00Z"),
    });
    expect(reversal.created).toBe(true);
    // 2026-12-29: the reversal also says which installment is due again.
    expect(reversal.dueAgainOn?.toISOString()).toBe(settledAt.toISOString());
    const flipped = await paymentByTxn(pi);
    expect(flipped.status).toBe("failed");
    const reversalRow = await paymentByTxn(`${pi}:return`);
    expect(reversalRow).toMatchObject({ organizationId: orgA, paymentMethod: "ach_return", status: "completed" });
    expect(Number(reversalRow.amount)).toBe(-800);
    expect(Number(await noteBalance(noteId))).toBe(120000);

    // Replay: exactly-once holds.
    const replay = await kernel.postServicedNoteAchReversal({
      organizationId: orgA,
      paymentId: settled.paymentId,
      reversalTransactionId: `${pi}:return`,
      returnCode: { code: "R01", description: "Insufficient funds" },
      returnedAt: new Date("2099-02-18T12:00:00Z"),
    });
    expect(replay.created).toBe(false);
    expect(replay.reversalPaymentId).toBe(reversalRow.id);
  });

  it("card refund reversals post through the kernel and restore principal", async () => {
    const noteId = await insertNote(orgA, leadA);
    const [original] = await db
      .insert(schema.payments)
      .values({
        organizationId: orgA,
        noteId,
        amount: "800.00",
        principalAmount: "200.00",
        interestAmount: "600.00",
        feeAmount: "0",
        lateFeeAmount: "0",
        paymentDate: new Date("2099-02-15T12:00:00Z"),
        dueDate: new Date("2099-02-15T12:00:00Z"),
        paymentMethod: "card",
        transactionId: `cs_p1_refund_${suffix}`,
        status: "completed",
      } as any)
      .returning();
    // The balance after that payment, as the poster would have left it.
    await db
      .update(schema.notes)
      .set({ currentBalance: "119800.00" })
      .where(drizzle.eq(schema.notes.id, noteId));

    const { restoredPrincipalCents } = await kernel.postServicedNoteCardRefundReversals({
      original,
      chargeId: `ch_p1_${suffix}`,
      reversals: [
        {
          refundId: `re_p1_${suffix}`,
          postedAt: new Date("2099-02-20T12:00:00Z"),
          amountCents: -80000,
          principalCents: -20000,
          interestCents: -60000,
          feeCents: 0,
          lateFeeCents: 0,
        },
      ],
      reversalTransactionIdFor: (refundId) => `cs_p1_refund_${suffix}::refund::${refundId}`,
    });
    expect(restoredPrincipalCents).toBe(20000);
    const reversalRow = await paymentByTxn(`cs_p1_refund_${suffix}::refund::re_p1_${suffix}`);
    expect(reversalRow).toMatchObject({ paymentMethod: "card_refund", status: "completed" });
    expect(Number(reversalRow.amount)).toBe(-800);
    expect(Number(await noteBalance(noteId))).toBe(120000);
  });

  it("two refunds posted together take off no more than the payment", async () => {
    const noteId = await insertNote(orgA, leadA);
    const session = `cs_p1_two_${suffix}`;
    const [original] = await db
      .insert(schema.payments)
      .values({
        organizationId: orgA,
        noteId,
        amount: "800.00",
        principalAmount: "200.00",
        interestAmount: "600.00",
        feeAmount: "0",
        lateFeeAmount: "0",
        paymentDate: new Date("2099-02-15T12:00:00Z"),
        dueDate: new Date("2099-02-15T12:00:00Z"),
        paymentMethod: "card",
        transactionId: session,
        status: "completed",
      } as any)
      .returning();
    await db.update(schema.notes).set({ currentBalance: "119800.00" }).where(drizzle.eq(schema.notes.id, noteId));

    // Each fits the payment by itself; together they are $1,000 of an $800 payment.
    const refund = (refundId: string) => ({
      refundId, postedAt: new Date("2099-02-20T12:00:00Z"),
      amountCents: -50000, principalCents: -12500, interestCents: -37500, feeCents: 0, lateFeeCents: 0,
    });
    const { restoredPrincipalCents } = await kernel.postServicedNoteCardRefundReversals({
      original,
      chargeId: `ch_p1_two_${suffix}`,
      reversals: [refund("re_1"), refund("re_2")],
      reversalTransactionIdFor: (refundId) => `${session}::refund::${refundId}`,
    });
    expect(restoredPrincipalCents).toBe(20000);
    const booked = [await paymentByTxn(`${session}::refund::re_1`), await paymentByTxn(`${session}::refund::re_2`)];
    expect(booked.map((r) => Number(r.amount))).toEqual([-500, -300]);
    expect(Number(await noteBalance(noteId))).toBe(120000);
  });

  it("the dispute flagger touches only dispute_* columns, org-scoped", async () => {
    const noteId = await insertNote(orgA, leadA);
    const [row] = await db
      .insert(schema.payments)
      .values({
        organizationId: orgA,
        noteId,
        amount: "800.00",
        principalAmount: "200.00",
        interestAmount: "600.00",
        feeAmount: "0",
        lateFeeAmount: "0",
        paymentDate: new Date("2099-02-15T12:00:00Z"),
        dueDate: new Date("2099-02-15T12:00:00Z"),
        paymentMethod: "card",
        transactionId: `cs_p1_dispute_${suffix}`,
        status: "completed",
      } as any)
      .returning();

    // Cross-org flag: changes nothing.
    await kernel.flagServicedNotePaymentDispute(row.id, orgB, {
      disputeId: "dp_evil",
      disputeStatus: "needs_response",
    });
    let after = (await db.select().from(schema.payments).where(drizzle.eq(schema.payments.id, row.id)))[0];
    expect(after.disputeId).toBeNull();

    // Same-org flag: dispute columns set, money untouched.
    await kernel.flagServicedNotePaymentDispute(row.id, orgA, {
      disputeId: "dp_p1",
      disputeStatus: "needs_response",
      disputeAmountCents: 80000,
    });
    after = (await db.select().from(schema.payments).where(drizzle.eq(schema.payments.id, row.id)))[0];
    expect(after.disputeId).toBe("dp_p1");
    expect(after.disputeStatus).toBe("needs_response");
    expect(after.amount).toBe("800.00");
    expect(after.status).toBe("completed");
  });
});
