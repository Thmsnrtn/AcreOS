/**
 * The bank takes an autopay payment back after it cleared, on a real database.
 *
 * Stripe reports it as a dispute, and a lender's own refund as a refund, both
 * by PaymentIntent. Both used to be dropped as "not a borrower payment",
 * because an autopay debit has no Checkout session: the book went on showing
 * the money, and a borrower who had told the bank the debits were not
 * authorized went on being debited.
 *
 * The events go through the real webhook handlers. Stripe is a stand-in that
 * has no Checkout session for any of them; no money moves. Skips without
 * ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import type { AchAutopayDeps, AutopayNote, SubmitDebitInput } from "../../server/services/achAutopay";

useRealDb("autopayTakenBack");

vi.mock("../../server/stripeClient", async (orig) => ({
  ...(await orig<typeof import("../../server/stripeClient")>()),
  getUncachableStripeClient: async () => ({ checkout: { sessions: { list: async () => ({ data: [] }) } } }),
}));

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const ACCT = `acct_${suffix}`;
const DUE = new Date("2099-02-15T12:00:00Z");
const CLEARED = new Date("2099-02-19T12:00:00Z");
const day = (d: Date | null | undefined) => d?.toISOString().slice(0, 10);
const SCHEDULE = [1, 2, 3].map((paymentNumber) => ({
  paymentNumber, payment: 1000, principal: 600, interest: 400, balance: 50_000 - 600 * paymentNumber, dueDate: `2099-0${paymentNumber + 1}-15`, status: "pending",
}));

describe.runIf(realDbAvailable)("a bank payment taken back after it cleared (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let ach: typeof import("../../shared/schema/ach-autopay");
  let d: typeof import("drizzle-orm");
  let autopay: typeof import("../../server/services/achAutopay");
  let posting: typeof import("../../server/services/borrower/portalPaymentPosting");
  let disputes: typeof import("../../server/services/connectDisputes");
  let webhooks: typeof import("../../server/webhookHandlers");
  let orgId = 0;
  let leadId = 0;
  let n = 0;

  const makeNote = async () => {
    const [note] = await db.insert(schema.notes).values({
      organizationId: orgId, borrowerId: leadId, originalPrincipal: "50000.00", currentBalance: "50000.00",
      interestRate: "9.6", termMonths: 72, monthlyPayment: "1000.00", status: "active", atrExemptionCode: "legacy", autoPayEnabled: true,
      startDate: new Date("2099-01-15T12:00:00Z"), firstPaymentDate: DUE, nextPaymentDate: DUE,
      amortizationSchedule: SCHEDULE,
    }).returning();
    await db.insert(ach.achMandates).values({
      organizationId: orgId, noteId: note.id, borrowerLeadId: leadId, status: "active", processorAccountId: ACCT,
      processorCustomerId: "cus_1", processorPaymentMethodId: "pm_1", processorMandateId: "mandate_1", accountLast4: "6789",
      authorizationText: "I authorize", authorizationTextVersion: "2026-07-29.v1", agreedAt: new Date("2099-01-16T00:00:00Z"),
      agreedByEmail: "bo@example.test", maxAmountCents: 150_000, scheduleDescription: "on the 15th of each month",
    });
    return note.id;
  };
  const noteRow = async (id: number) => (await db.select().from(schema.notes).where(d.eq(schema.notes.id, id)))[0];
  const mandate = async (id: number) => (await db.select().from(ach.achMandates).where(d.eq(ach.achMandates.noteId, id)))[0];
  const attempts = (id: number) =>
    db.select().from(ach.achDebitAttempts).where(d.eq(ach.achDebitAttempts.noteId, id)).orderBy(ach.achDebitAttempts.id);
  const rows = (id: number) => db.select().from(schema.payments).where(d.eq(schema.payments.noteId, id)).orderBy(schema.payments.id);
  /** What the lender was told about a note, oldest first. */
  const told = async (id: number) =>
    (await db.select().from(schema.notifications).where(d.eq(schema.notifications.organizationId, orgId)).orderBy(schema.notifications.id))
      .filter((r) => r.entityType === "note" && r.entityId === id)
      .map((r) => `${r.title}: ${r.message}`);
  const paidRows = async (id: number) =>
    ((await noteRow(id)).amortizationSchedule ?? []).filter((r) => r.status === "paid").length;

  const submitted: SubmitDebitInput[] = [];
  const depsAt = (now: Date): AchAutopayDeps => ({
    ...autopay.liveAchAutopayDeps(),
    processor: {
      submitDebit: async (input) => {
        submitted.push(input);
        return { ok: true, paymentIntentId: `pi_${input.idempotencyKey}_${suffix}`, state: { state: "pending" } };
      },
      getDebitState: async () => ({ state: "succeeded", chargeId: null }),
      findDebit: async () => null,
      getCardCheckoutState: async () => "absent",
      closePaymentLink: async () => "off",
    },
    emitPaymentReceived: () => undefined,
    isSimulated: () => false,
    now: () => now,
  });
  const debit = async (id: number, now: Date) => autopay.submitDebitForNote(depsAt(now), (await noteRow(id)) as AutopayNote, now);
  const clear = async (id: number, now: Date) => {
    const all = await attempts(id);
    return autopay.applyProcessorState(depsAt(now), all[all.length - 1], { state: "succeeded", chargeId: null }, now);
  };
  /** One autopay payment, cleared and on the books. */
  const paidNote = async () => {
    const id = await makeNote();
    expect(await debit(id, DUE)).toMatchObject({ status: "submitted" });
    expect(await clear(id, CLEARED)).toBe("settled");
    expect(day((await noteRow(id)).nextPaymentDate)).toBe("2099-03-15");
    expect(await paidRows(id)).toBe(1);
    return { id, pi: (await attempts(id))[0].processorPaymentIntentId! };
  };
  const dispute = (pi: string, over: Partial<Stripe.Dispute>, event: "created" | "closed" = "created", account = ACCT) =>
    disputes.processBorrowerChargeDispute(`charge.dispute.${event}`, {
      id: `dp_${pi}`, amount: 100_000, charge: "ch_1", payment_intent: pi, reason: "insufficient_funds", status: "lost",
      created: 1, evidence_details: { due_by: null }, ...over,
    } as Stripe.Dispute, account);
  const byHand = async (id: number, amountCents: number, now: Date) => {
    const done = await posting.postServicedNotePayment({
      note: await noteRow(id), amountCents, transactionId: `op:${orgId}:tb-${++n}-${suffix}`,
      source: "operator_recorded", paymentMethod: "check", now, sendReceipt: false,
    });
    if (done.outcome !== "posted") throw new Error(done.outcome);
  };

  beforeAll(async () => {
    d = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ach = await import("../../shared/schema/ach-autopay");
    ({ db } = await import("../../server/db"));
    autopay = await import("../../server/services/achAutopay");
    posting = await import("../../server/services/borrower/portalPaymentPosting");
    disputes = await import("../../server/services/connectDisputes");
    webhooks = await import("../../server/webhookHandlers");
    const ownerId = `takenback-${suffix}`;
    const [org] = await db.insert(schema.organizations).values({ name: `Taken back ${suffix}`, slug: `taken-back-${suffix}`, ownerId, timezone: "UTC" }).returning();
    orgId = org.id;
    // 2026-12-28: a debit needs the authorized account to be the one connected now.
    await db.insert(schema.organizationIntegrations).values({ organizationId: orgId, provider: "stripe_connect", credentials: { stripeConnectAccountId: ACCT } });
    await db.insert(schema.teamMembers).values({ organizationId: orgId, userId: ownerId, role: "owner", isActive: true });
    [{ id: leadId }] = await db.insert(schema.leads).values({ organizationId: orgId, firstName: "Bo", lastName: "Rrower" }).returning();
  }, 60_000);

  afterAll(async () => {
    if (!orgId) return;
    const { deleteOrgRows } = await import("../helpers/deleteOrgRows");
    await deleteOrgRows(db, [orgId]).catch(() => undefined);
  }, 60_000);

  it("not enough money in the account: the payment comes out, the month is due again, and autopay tries it once more", async () => {
    const { id, pi } = await paidNote();
    expect(await dispute(pi, {})).toMatchObject({ matched: true, noteId: id });

    const back = await noteRow(id);
    expect([Number(back.currentBalance), day(back.nextPaymentDate), await paidRows(id)]).toEqual([50_000, "2099-02-15", 0]);
    const [paid, reversal] = await rows(id);
    expect([paid.status, Number(paid.amount), reversal.status, Number(reversal.amount), reversal.paymentMethod]).toEqual(["failed", 1000, "completed", -1000, "ach_return"]);
    expect(paid.disputeClosedAt).not.toBeNull();
    const [attempt] = await attempts(id);
    expect(attempt).toMatchObject({ status: "returned", returnCode: "R01", reversalPaymentId: reversal.id });
    expect((await mandate(id)).status).toBe("active");

    const words = await told(id);
    expect(words).toHaveLength(1);
    expect(words[0]).toContain("A bank payment was returned: The borrower's bank took back an autopay payment");
    expect(words[0]).toContain("The note is due again for February 15, 2099. Autopay will try again on ");

    // Stripe sends the event again, and the closing one after it.
    await dispute(pi, {});
    await dispute(pi, {}, "closed");
    expect(await rows(id)).toHaveLength(2);
    expect(await told(id)).toHaveLength(1);
  });

  it("the second try pays the month, and the loan ends where one payment leaves it", async () => {
    const whole = await paidNote();
    const { id, pi } = await paidNote();
    await dispute(pi, {});
    await db.update(ach.achDebitAttempts).set({ nextRetryAt: new Date("2099-02-24T12:00:00Z") }).where(d.eq(ach.achDebitAttempts.noteId, id));
    expect(await debit(id, new Date("2099-02-23T12:00:00Z"))).toMatchObject({ status: "refused", reason: "retry_not_due" });
    expect(await debit(id, new Date("2099-02-24T13:00:00Z"))).toMatchObject({ status: "submitted", attemptNumber: 2 });
    await clear(id, new Date("2099-02-28T12:00:00Z"));
    const [a, b] = [await noteRow(id), await noteRow(whole.id)];
    expect([a.currentBalance, day(a.nextPaymentDate), await paidRows(id)]).toEqual([b.currentBalance, day(b.nextPaymentDate), 1]);
  });

  it("\"I never authorized this\": debits stop at once, and the payment stays until the bank decides", async () => {
    const { id, pi } = await paidNote();
    await dispute(pi, { reason: "debit_not_authorized", status: "needs_response" });
    expect((await mandate(id)).status).toBe("revoked");
    expect((await noteRow(id)).autoPayEnabled).toBe(false);
    expect((await rows(id)).map((r) => [r.status, r.disputeStatus])).toEqual([["completed", "needs_response"]]);

    await dispute(pi, { reason: "debit_not_authorized" }, "closed");
    expect((await rows(id)).map((r) => r.status)).toEqual(["failed", "completed"]);
    expect(day((await noteRow(id)).nextPaymentDate)).toBe("2099-02-15");
    expect((await told(id)).at(-1)).toContain("Autopay is off until the borrower authorizes it again.");
  });

  it("a later month was paid since: the money comes out, the date stays, and the lender is told one is owed", async () => {
    const { id, pi } = await paidNote();
    await byHand(id, 100_000, new Date("2099-03-15T12:00:00Z"));
    await dispute(pi, {});
    const back = await noteRow(id);
    expect([day(back.nextPaymentDate), await paidRows(id)]).toEqual(["2099-04-15", 2]);
    expect((await rows(id)).map((r) => Number(r.amount))).toEqual([1000, 1000, -1000]);
    expect((await told(id)).at(-1)).toContain("one installment is still owed. Autopay won't try this installment again.");
  });

  it("the next month's debit is on its way: the date stays, so that debit settles against its own month", async () => {
    const { id, pi } = await paidNote();
    await debit(id, new Date("2099-03-15T13:00:00Z"));
    await dispute(pi, {});
    expect(day((await noteRow(id)).nextPaymentDate)).toBe("2099-03-15");
    await clear(id, new Date("2099-03-19T12:00:00Z"));
    expect(day((await noteRow(id)).nextPaymentDate)).toBe("2099-04-15");
  });

  it("taken back before we ever posted it: nothing goes on the books, then or later", async () => {
    const id = await makeNote();
    await debit(id, DUE);
    const [{ processorPaymentIntentId: pi }] = await attempts(id);
    await dispute(pi!, {});
    await autopay.reconcileInFlightDebits(depsAt(CLEARED), 100_000);
    expect(await rows(id)).toHaveLength(0);
    expect((await attempts(id))[0].status).toBe("returned");
    expect((await told(id))[0]).toContain("An autopay payment didn't go through");
  });

  it("still open and not posted yet: the event is refused, so Stripe sends it again", async () => {
    const id = await makeNote();
    await debit(id, DUE);
    const [{ processorPaymentIntentId: pi }] = await attempts(id);
    await expect(dispute(pi!, { status: "needs_response" })).rejects.toThrow("not on the ledger yet");
    await expect(webhooks.WebhookHandlers.processBorrowerPaymentRefund({ id: "ch_1", amount_refunded: 1, payment_intent: pi, created: 1 } as Stripe.Charge, ACCT))
      .rejects.toThrow("not on the ledger yet");
  });

  it("an event from another account touches nothing", async () => {
    const { id, pi } = await paidNote();
    expect(await dispute(pi, {}, "created", "acct_someone_else")).toMatchObject({ matched: false, reason: "not_borrower_payment" });
    await webhooks.WebhookHandlers.processBorrowerPaymentRefund({ id: "ch_1", amount_refunded: 100_000, payment_intent: pi, created: 1 } as Stripe.Charge, "acct_someone_else");
    expect(await rows(id)).toHaveLength(1);
  });

  it("the lender refunds an autopay payment in Stripe: it comes out of the book once", async () => {
    const { id, pi } = await paidNote();
    const charge = {
      id: "ch_r", amount_refunded: 25_000, payment_intent: pi, created: 1,
      refunds: { data: [{ id: `re_${pi}`, amount: 25_000, status: "succeeded", created: 1 }] },
    } as unknown as Stripe.Charge;
    await webhooks.WebhookHandlers.processBorrowerPaymentRefund(charge, ACCT);
    await webhooks.WebhookHandlers.processBorrowerPaymentRefund(charge, ACCT);
    expect((await rows(id)).map((r) => [r.status, Number(r.amount)])).toEqual([["completed", 1000], ["completed", -250]]);
  });

  it("the bank declines a debit: the lender hears it, and hears when autopay is off", async () => {
    const id = await makeNote();
    await debit(id, DUE);
    await autopay.applyProcessorState(depsAt(CLEARED), (await attempts(id))[0], { state: "failed", failureCode: "account_closed", failureMessage: null }, CLEARED);
    const other = await makeNote();
    await debit(other, DUE);
    await autopay.applyProcessorState(depsAt(CLEARED), (await attempts(other))[0], { state: "canceled", failureMessage: null }, CLEARED);
    expect((await told(id))[0]).toContain("Nothing was received. Autopay is off until the borrower authorizes it again.");
    expect((await told(other))[0]).toContain("Autopay won't try this installment again.");
  });
});
