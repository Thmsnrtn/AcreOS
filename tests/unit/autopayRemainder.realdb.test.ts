/**
 * Paying part of an installment before autopay runs, on a real database.
 *
 * Before, autopay took a whole installment whatever had been paid toward it,
 * and the extra went to principal without anyone asking for that. It now takes
 * the rest of the installment, once, and the loan ends up exactly where one
 * full payment would have left it. The portal's card payment is here too: a
 * late fee recorded while the page was open used to leave a payment meant to
 * bring the loan up to date one installment short.
 *
 * The processor is a stand-in; no money moves and nothing is sent. Skips
 * without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import type { AchAutopayDeps, AutopayNote, SubmitDebitInput } from "../../server/services/achAutopay";

useRealDb("autopayRemainder");

const h = vi.hoisted(() => ({ cardPages: [] as Array<{ amountCents: number; account: string | undefined }> }));
vi.mock("../../server/stripeClient", async (orig) => ({
  ...(await orig<typeof import("../../server/stripeClient")>()),
  getUncachableStripeClient: async () => ({
    checkout: {
      sessions: {
        create: async (p: { line_items: Array<{ price_data: { unit_amount: number } }> }, o?: { stripeAccount?: string }) => {
          h.cardPages.push({ amountCents: p.line_items[0].price_data.unit_amount, account: o?.stripeAccount });
          return { id: `cs_${h.cardPages.length}_${Date.now()}`, url: "https://pay.example.test/card" };
        },
        expire: async () => ({}),
        retrieve: async () => ({ status: "expired", payment_status: "unpaid" }),
      },
    },
  }),
}));
vi.mock("../../server/services/customerMoneyRouting", async (orig) => ({
  ...(await orig<typeof import("../../server/services/customerMoneyRouting")>()),
  resolveOrgCardProcessor: async () => ({ ok: true, processor: { accountId: "acct_lender", stripeAccount: "acct_lender" } }),
}));

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const DUE = new Date("2099-02-15T12:00:00Z");
const NEXT_DUE = "2099-03-15";
const LATER = new Date("2099-02-15T18:00:00Z");
const day = (d: Date | null) => d?.toISOString().slice(0, 10);

describeReal("the rest of an installment, and no more (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let ach: typeof import("../../shared/schema/ach-autopay");
  let regz: typeof import("../../shared/schema/reg-z");
  let d: typeof import("drizzle-orm");
  let autopay: typeof import("../../server/services/achAutopay");
  let posting: typeof import("../../server/services/borrower/portalPaymentPosting");
  let app: express.Express;
  let orgId = 0;
  let leadId = 0;
  let n = 0;

  /** $1,000.00 a month, $100.00 tax escrow and a $25.00 service fee on $50,000.00 at 9.6%. */
  const makeNote = async (over: Partial<typeof schema.notes.$inferInsert> = {}) =>
    (await db.insert(schema.notes).values({
      organizationId: orgId, borrowerId: leadId, originalPrincipal: "50000.00", currentBalance: "50000.00",
      interestRate: "9.6", termMonths: 72, monthlyPayment: "1000.00", serviceFee: "25.00", taxEscrowEnabled: true, monthlyTaxEscrow: "100.00",
      status: "active", atrExemptionCode: "legacy", autoPayEnabled: true, startDate: new Date("2099-01-15T12:00:00Z"),
      firstPaymentDate: DUE, nextPaymentDate: DUE, ...over,
    }).returning())[0];
  const arm = async (noteId: number) => {
    await db.insert(ach.achMandates).values({
      organizationId: orgId, noteId, borrowerLeadId: leadId, status: "active", processorAccountId: "acct_lender",
      processorCustomerId: "cus_1", processorPaymentMethodId: "pm_1", processorMandateId: "mandate_1", accountLast4: "6789",
      authorizationText: "I authorize", authorizationTextVersion: "2026-07-29.v1", agreedAt: new Date("2099-01-16T00:00:00Z"),
      agreedByEmail: "bo@example.test", maxAmountCents: 150_000, scheduleDescription: "on the 15th of each month",
    });
  };
  const noteRow = async (id: number) => (await db.select().from(schema.notes).where(d.eq(schema.notes.id, id)))[0];
  const attempts = (noteId: number) =>
    db.select().from(ach.achDebitAttempts).where(d.eq(ach.achDebitAttempts.noteId, noteId)).orderBy(ach.achDebitAttempts.id);
  const rows = (noteId: number) =>
    db.select().from(schema.payments).where(d.eq(schema.payments.noteId, noteId)).orderBy(schema.payments.id);

  /** The lender records money by hand. */
  const record = async (noteId: number, amountCents: number, over: { extraPrincipal?: boolean } = {}) => {
    const done = await posting.postServicedNotePayment({
      note: await noteRow(noteId), amountCents, transactionId: `op:${orgId}:${over.extraPrincipal ? "extra-principal:" : ""}rem-${++n}-${suffix}`,
      source: "operator_recorded", paymentMethod: "check", now: DUE, sendReceipt: false, ...over,
    });
    if (done.outcome !== "posted") throw new Error(`not posted: ${done.outcome}`);
    return done.payment;
  };

  const run = () => {
    const submitted: SubmitDebitInput[] = [];
    const events: Array<Parameters<AchAutopayDeps["emitPaymentReceived"]>[0]> = [];
    const deps: AchAutopayDeps = {
      store: autopay.dbAchAutopayStore,
      processor: {
        submitDebit: async (input) => {
          submitted.push(input);
          return { ok: true, paymentIntentId: `pi_${input.idempotencyKey}_${suffix}`, state: { state: "pending" } };
        },
        getDebitState: async () => ({ state: "pending" }),
        findDebit: async () => null,
        getCardCheckoutState: async () => "absent",
        closePaymentLink: async () => "off",
      },
      emitPaymentReceived: (e) => { events.push(e); },
      tellLender: async () => undefined,
      tellLenderNotRecorded: async () => undefined,
      tellLenderAutopayStopped: async () => undefined,
      isSimulated: () => false,
      now: () => LATER,
    };
    const debit = async (noteId: number) => autopay.submitDebitForNote(deps, (await noteRow(noteId)) as AutopayNote, LATER);
    const settle = async (noteId: number) => {
      const all = await attempts(noteId);
      return autopay.applyProcessorState(deps, all[all.length - 1], { state: "succeeded", chargeId: null }, LATER);
    };
    return { submitted, events, deps, debit, settle };
  };

  beforeAll(async () => {
    d = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ach = await import("../../shared/schema/ach-autopay");
    regz = await import("../../shared/schema/reg-z");
    ({ db } = await import("../../server/db"));
    autopay = await import("../../server/services/achAutopay");
    posting = await import("../../server/services/borrower/portalPaymentPosting");
    const [org] = await db.insert(schema.organizations).values({
      name: `Remainder ${suffix}`, slug: `remainder-${suffix}`, ownerId: `remainder-${suffix}`, timezone: "UTC",
    }).returning();
    orgId = org.id;
    // 2026-12-28: a debit needs the authorized account to be the one connected now.
    await db.insert(schema.organizationIntegrations).values({ organizationId: orgId, provider: "stripe_connect", credentials: { stripeConnectAccountId: "acct_lender" } });
    [{ id: leadId }] = await db.insert(schema.leads).values({ organizationId: orgId, firstName: "Bo", lastName: "Rrower" }).returning();
    const { registerBorrowerRoutes } = await import("../../server/routes-borrower");
    app = express();
    app.use(express.json());
    registerBorrowerRoutes(app);
  }, 60_000);

  afterAll(async () => {
    if (!orgId) return;
    const { deleteOrgRows } = await import("../helpers/deleteOrgRows");
    await deleteOrgRows(db, [orgId]).catch(() => undefined);
  }, 60_000);

  it("$400.00 was paid by hand: the debit is $600.00, the escrow and the fee, and the loan ends where one full payment leaves it", async () => {
    const split = await makeNote();
    const whole = await makeNote();
    await arm(split.id);
    await arm(whole.id);
    await record(split.id, 40_000);

    const a = run();
    expect((await a.debit(split.id)).status).toBe("submitted");
    expect((await a.debit(whole.id)).status).toBe("submitted");
    expect(a.submitted.map((s) => s.amountCents)).toEqual([72_500, 112_500]);
    expect(await a.settle(split.id)).toBe("settled");
    expect(await a.settle(whole.id)).toBe("settled");

    const [one, two] = [await noteRow(split.id), await noteRow(whole.id)];
    expect(one.currentBalance).toBe(two.currentBalance);
    expect(day(one.nextPaymentDate)).toBe(NEXT_DUE);
    expect(day(two.nextPaymentDate)).toBe(NEXT_DUE);
    const total = (list: Array<typeof schema.payments.$inferSelect>, k: "principalAmount" | "interestAmount" | "feeAmount" | "lateFeeAmount") =>
      Math.round(list.reduce((s, p) => s + Number(p[k] ?? 0), 0) * 100);
    const [x, y] = [await rows(split.id), await rows(whole.id)];
    for (const k of ["principalAmount", "interestAmount", "feeAmount", "lateFeeAmount"] as const) expect(total(x, k)).toBe(total(y, k));
    expect(total(x, "feeAmount")).toBe(2_500);
    // The rest of an installment finishes it: workflows hear a full payment.
    expect(a.events.map((e) => e.installmentSettled)).toEqual([true, true]);
  });

  it("the installment is already paid: nothing is claimed and nothing is debited", async () => {
    // A lender can move the due date back by hand; the ledger still knows.
    const note = await makeNote();
    await arm(note.id);
    await record(note.id, 100_000);
    await db.update(schema.notes).set({ nextPaymentDate: DUE }).where(d.eq(schema.notes.id, note.id));
    const a = run();
    expect(await a.debit(note.id)).toMatchObject({ status: "refused", reason: "installment_already_paid" });
    expect(a.submitted).toHaveLength(0);
    expect(await attempts(note.id)).toHaveLength(0);
  });

  it("extra principal is not part of the installment: the whole installment is debited", async () => {
    const note = await makeNote();
    await arm(note.id);
    await record(note.id, 40_000, { extraPrincipal: true });
    const a = run();
    await a.debit(note.id);
    expect(a.submitted.map((s) => s.amountCents)).toEqual([112_500]);
  });

  it("a payment that lands between the read and the claim: the claim is given back, and the next run asks for the rest under a new key", async () => {
    const note = await makeNote();
    await arm(note.id);
    const a = run();
    const claim = a.deps.store.claimAttempt.bind(a.deps.store);
    let landed = false;
    a.deps.store = {
      ...a.deps.store,
      claimAttempt: async (input) => {
        if (!landed) { landed = true; await record(note.id, 40_000); }
        return claim(input);
      },
    };
    expect(await a.debit(note.id)).toMatchObject({ status: "refused", reason: "amount_changed_meanwhile" });
    expect(a.submitted).toHaveLength(0);
    expect(await attempts(note.id)).toHaveLength(0);
    expect((await a.debit(note.id)).status).toBe("submitted");
    expect(a.submitted).toMatchObject([{ amountCents: 72_500, idempotencyKey: `ach:note:${note.id}:2099-02-15:a1:72500` }]);
  });

  it("while the debit is on its way, the payment it counted on cannot be taken back; afterwards it can", async () => {
    const note = await makeNote();
    await arm(note.id);
    const byHand = await record(note.id, 40_000);
    const a = run();
    await a.debit(note.id);
    const takeBack = () => posting.reverseHandRecordedPayment({ organizationId: orgId, paymentId: byHand.id, reason: "bounced", around: null, now: LATER });
    expect(await takeBack()).toMatchObject({ outcome: "refused", code: "ACH_DEBIT_IN_FLIGHT" });
    expect((await rows(note.id)).map((p) => p.status)).toEqual(["completed"]);
    await a.settle(note.id);
    expect(await takeBack()).not.toMatchObject({ code: "ACH_DEBIT_IN_FLIGHT" });
  });

  // ── The portal's card payment ───────────────────────────────────────────
  const portal = async () => {
    const monthsAgo = (m: number) => { const t = new Date(); return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - m, 1, 12)); };
    const note = await makeNote({
      serviceFee: "0", taxEscrowEnabled: false, startDate: monthsAgo(4), firstPaymentDate: monthsAgo(2), nextPaymentDate: monthsAgo(2),
      lateFee: "0", gracePeriodDays: 10,
    });
    const token = `sess-${++n}-${suffix}`;
    // A sign-in counts only while its email is the borrower's.
    await db.update(schema.leads).set({ email: "bo@example.test" }).where(d.eq(schema.leads.id, leadId));
    await db.insert(schema.borrowerSessions).values({
      noteId: note.id, organizationId: orgId, sessionToken: token, email: "bo@example.test", expiresAt: new Date(Date.now() + 3_600_000),
    });
    const loan = async () => (await request(app).get("/api/borrower/session").set("x-borrower-session", token)).body;
    const pay = (body: object) => request(app).post("/api/borrower/payment").set("x-borrower-session", token).send(body);
    return { note, loan, pay };
  };
  const lateFee = (noteId: number) =>
    db.insert(regz.lateFeeAssessments).values({
      organizationId: orgId, loanId: String(noteId), loanType: "note", periodStart: "2020-01-01", periodEnd: "2020-01-31",
      feeAmountCents: 2_500, justification: "agreed late charge",
    });

  it("a late fee recorded while the page was open: no card page until the borrower has seen the new amount", async () => {
    const p = await portal();
    const before = await p.loan();
    expect(before.amountDue.catchUp.amountCents).toBeGreaterThan(before.amountDue.paymentCents);
    await lateFee(p.note.id);
    h.cardPages.length = 0;
    const stale = await p.pay({ amount: before.amountDue.catchUp.amountCents / 100, paying: "catch_up" });
    expect([stale.status, stale.body.error]).toEqual([409, "AMOUNT_DUE_CHANGED"]);
    const staleOne = await p.pay({ amount: before.amountDue.paymentCents / 100, paying: "payment" });
    expect(staleOne.status).toBe(409);
    expect(h.cardPages).toEqual([]);

    const now = await p.loan();
    expect(now.amountDue.catchUp.amountCents).toBe(before.amountDue.catchUp.amountCents + 2_500);
    const ok = await p.pay({ amount: now.amountDue.catchUp.amountCents / 100, paying: "catch_up" });
    expect(ok.status).toBe(200);
    // On the lender's own account, for the amount the page now shows.
    expect(h.cardPages).toEqual([{ amountCents: now.amountDue.catchUp.amountCents, account: "acct_lender" }]);
  });
});
