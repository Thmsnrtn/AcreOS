/**
 * Two corrections a lender can make on a note they carry, through the real
 * routes against a real Postgres (note hunt 3, findings N3 and N5):
 *
 *  - record a payment as extra principal (POST /api/payments, extraPrincipal);
 *  - take back a payment recorded by hand (POST /api/payments/:id/reverse), and,
 *    through the same route, a card payment whose dispute was lost.
 *
 * The audit entries are really written: the reversal reads what the note was
 * before the payment from them. SYNTHETIC data.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("carriedNoteCorrections");

const MAIL = vi.hoisted(() => ({ sent: 0 }));
vi.mock("../../server/services/emailService", () => ({
  emailService: { sendEmail: async () => (MAIL.sent++, { success: true, messageId: "m" }) },
}));

const stripe = vi.hoisted(() => ({ session: "" }));
vi.mock("../../server/stripeClient", () => ({
  getUncachableStripeClient: async () => ({
    checkout: { sessions: { list: async () => ({ data: [{ id: stripe.session, metadata: { type: "borrower_portal_payment" } }] }) } },
  }),
}));

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const NOW = new Date("2026-12-10T16:00:00Z");
const noon = (day: string) => new Date(`${day}T12:00:00Z`);
type Json = Record<string, any>;
type Handler = (req: unknown, res: unknown, next: () => void) => Promise<unknown>;

describe.runIf(realDbAvailable)("corrections on a carried note (real DB, real routes)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let regz: typeof import("../../shared/schema/reg-z");
  let d: typeof import("drizzle-orm");
  let kernel: typeof import("../../server/services/borrower/portalPaymentPosting");
  let fees: typeof import("../../server/services/notes/servicedLateFees");
  const routes = new Map<string, Handler[]>();
  let orgId = 0;
  let otherOrgId = 0;
  let leadId = 0;
  let n = 0;
  const OWNER = `cn-owner-${suffix}`;
  const MEMBER = `cn-member-${suffix}`;

  beforeAll(async () => {
    d = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    regz = await import("../../shared/schema/reg-z");
    ({ db } = await import("../../server/db"));
    kernel = await import("../../server/services/borrower/portalPaymentPosting");
    fees = await import("../../server/services/notes/servicedLateFees");
    const { registerFinanceRoutes } = await import("../../server/routes-finance");
    const app: Record<string, unknown> = {};
    for (const m of ["get", "post", "patch", "put", "delete", "use"]) {
      app[m] = (path: string, ...args: Handler[]) => void routes.set(`${m} ${path}`, args);
    }
    registerFinanceRoutes(app as never);

    const org = async (name: string) =>
      (await db.insert(schema.organizations).values({
        name, slug: `${name}-${suffix}`, ownerId: `${name}-${suffix}`, timezone: "America/Chicago",
      }).returning())[0].id;
    orgId = await org("cn-lender");
    otherOrgId = await org("cn-other");
    await db.insert(schema.teamMembers).values([
      { organizationId: orgId, userId: OWNER, displayName: "Owner", role: "owner", isActive: true },
      { organizationId: orgId, userId: MEMBER, displayName: "Member", role: "member", isActive: true },
      { organizationId: otherOrgId, userId: OWNER, displayName: "Owner", role: "owner", isActive: true },
    ]);
    [{ id: leadId }] = await db.insert(schema.leads)
      .values({ organizationId: orgId, firstName: "Bo", lastName: "Rrower", email: "bo@example.test" })
      .returning();
  });

  beforeEach(async () => {
    MAIL.sent = 0;
    const { clock } = await import("../../server/utils/clock");
    vi.spyOn(clock, "now").mockReturnValue(NOW);
  });
  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    if (!orgId) return;
    const mine = (t: { organizationId: AnyPgColumn }) => d.inArray(t.organizationId, [orgId, otherOrgId]);
    await db.transaction(async (tx) => {
      // audit_log refuses a DELETE; these rows belong to this test's own orgs.
      await tx.execute(d.sql`SET LOCAL session_replication_role = replica`);
      await tx.delete(schema.auditLog).where(mine(schema.auditLog));
    });
    for (const t of [
      regz.periodicStatements, regz.paymentApplications, regz.lateFeeAssessments, schema.activityLog,
      schema.payments, schema.notes, schema.leads, schema.teamMembers, schema.notifications,
    ]) await db.delete(t).where(mine(t));
    await db.delete(schema.organizations).where(d.inArray(schema.organizations.id, [orgId, otherOrgId]));
  });

  /** The route as Express runs it from the role guard on. */
  async function call(path: string, req: Json) {
    const [guard, handler] = routes.get(path)!.slice(-2);
    const out = { status: 200, body: {} as Json };
    const res = { status: (c: number) => ((out.status = c), res), json: (b: Json) => ((out.body = b), res) };
    const full = { params: {}, headers: {}, organization: { id: orgId }, user: { id: OWNER }, ...req };
    let passed = false;
    await guard(full, res, () => { passed = true; });
    if (passed) await handler(full, res, () => undefined);
    return out;
  }
  const record = (noteId: number, amount: string, receivedDate: string, more: Json = {}, key = `key-${suffix}-${++n}`) =>
    call("post /api/payments", {
      body: { noteId, amount, paymentMethod: "check", receivedDate, ...more },
      headers: { "idempotency-key": key },
    });
  const reverse = (id: number, reason = "bounced", more: Json = {}) =>
    call("post /api/payments/:id/reverse", { params: { id: String(id) }, body: { reason }, ...more });

  /** $20,000 at 10%, $500 a month, next due November 1. */
  async function makeNote(over: Partial<typeof schema.notes.$inferInsert> = {}) {
    const [note] = await db.insert(schema.notes).values({
      organizationId: orgId,
      borrowerId: leadId,
      originalPrincipal: "22000.00",
      currentBalance: "20000.00",
      interestRate: "10",
      termMonths: 60,
      monthlyPayment: "500.00",
      lateFee: "0",
      gracePeriodDays: 10,
      startDate: noon("2026-05-01"),
      firstPaymentDate: noon("2026-06-01"),
      nextPaymentDate: noon("2026-11-01"),
      status: "active",
      atrExemptionCode: "legacy",
      amortizationSchedule: ["2026-10-01", "2026-11-01", "2026-12-01", "2027-01-01"].map((dueDate, i) => ({
        paymentNumber: i + 5, dueDate, payment: 500, principal: 333, interest: 167, balance: 0,
        status: i === 0 ? "paid" : "pending",
      })),
      ...over,
    }).returning();
    return note;
  }
  const noteNow = async (id: number) => (await db.select().from(schema.notes).where(d.eq(schema.notes.id, id)))[0];
  const ledger = (id: number) =>
    db.select().from(schema.payments).where(d.eq(schema.payments.noteId, id)).orderBy(schema.payments.id);
  const cents = (v: string | null) => Math.round(Number(v ?? 0) * 100);
  /** Everything a payment may move on the note. */
  async function state(id: number) {
    const note = await noteNow(id);
    const live = (await ledger(id)).filter((p) => p.status === "completed");
    return {
      balance: cents(note.currentBalance),
      status: note.status,
      due: note.nextPaymentDate?.toISOString() ?? null,
      schedule: (note.amortizationSchedule ?? []).map((s) => s.status),
      escrow: cents(note.taxEscrowBalance),
      lateFeesOwed: await fees.outstandingServicedLateFeesCents(orgId, id),
      completed: live.map((p) => p.id),
    };
  }
  const interestOf = async (id: number) =>
    (await ledger(id)).filter((p) => p.status === "completed").reduce((s, p) => s + cents(p.interestAmount), 0);

  describe("a card payment whose dispute was lost", () => {
    let k = 0;
    /** November and December paid by card; the bank then took November back. */
    async function disputed(over: Partial<typeof schema.payments.$inferInsert> = {}, note: Parameters<typeof makeNote>[0] = {}) {
      const { id } = await makeNote(note);
      const before = await state(id);
      const nov = await record(id, "500", "2026-11-01");
      const dec = await record(id, "500", "2026-12-01");
      const session = `cs_${suffix}_${++k}`;
      await db.update(schema.payments).set({
        transactionId: session, paymentMethod: "card", disputeId: `dp_${suffix}_${k}`, disputeStatus: "lost",
        disputeAmountCents: 50_000, disputeClosedAt: noon("2026-12-08"), ...over,
      }).where(d.eq(schema.payments.id, nov.body.id));
      return { id, before, session, payment: nov.body.id as number, later: dec.body.id as number, dispute: `dp_${suffix}_${k}` };
    }
    const lost = (id: number, more: Json = {}) => reverse(id, "dispute_lost", more);
    /** A refund the lender made at Stripe, as the webhook reports it: the total so far, no list. */
    const refund = async (session: string, totalCents: number) => {
      stripe.session = session;
      const { WebhookHandlers } = await import("../../server/webhookHandlers");
      await WebhookHandlers.processBorrowerPaymentRefund(
        { id: `ch_${session}`, amount_refunded: totalCents, payment_intent: `pi_${session}`, created: noon("2026-12-09").getTime() / 1000 } as never,
        "acct_lender",
      );
    };

    it("comes off the day the dispute closed, with a later payment on top of it: principal back, interest off, due date kept", async () => {
      const x = await disputed();
      const paid = await state(x.id);
      const [nov] = await ledger(x.id);
      const out = await lost(x.payment);
      expect(out.status, JSON.stringify(out.body)).toBe(200);

      const rows = await ledger(x.id);
      expect(rows).toHaveLength(3);
      const taken = rows[2];
      expect([taken.amount, taken.principalAmount, taken.interestAmount].map(cents)).toEqual([-50_000, -cents(nov.principalAmount), -cents(nov.interestAmount)]);
      expect(taken).toMatchObject({ status: "completed", paymentDate: noon("2026-12-08"), dueDate: nov.dueDate });
      expect(taken.failureReason).toBe(`The borrower's bank took this payment back (dispute ${x.dispute})`);
      expect(rows[0], "history is kept").toMatchObject({ status: "completed", amount: nov.amount });
      expect(await state(x.id)).toEqual({ ...paid, balance: paid.balance + cents(nov.principalAmount), completed: rows.map((r) => r.id) });
      const [note] = await db.select().from(schema.notes).where(d.eq(schema.notes.id, x.id));
      expect(out.body).toMatchObject({ remainingBalanceCents: cents(note.currentBalance), nextPaymentDate: note.nextPaymentDate, noteStatus: note.status });
      const [app] = await db.select().from(regz.paymentApplications).where(d.eq(regz.paymentApplications.paymentId, String(taken.id)));
      expect(app).toMatchObject({ appliedToPrincipalCents: -cents(nov.principalAmount), appliedToInterestCents: -cents(nov.interestAmount), organizationId: orgId });

      const { lostDisputeIsBooked, disputeWasLost } = await import("../../shared/notes/lostDispute");
      expect([disputeWasLost(rows[0]), lostDisputeIsBooked(rows[0], rows), lostDisputeIsBooked(rows[0], rows.slice(0, 2))]).toEqual([true, true, false]);
    });

    it("a second click, or two at once, takes it off once", async () => {
      const x = await disputed();
      const paid = await state(x.id);
      const principal = cents((await ledger(x.id))[0].principalAmount);
      const both = await Promise.all([lost(x.payment), lost(x.payment)]);
      expect(both.map((o) => o.status)).toEqual([200, 200]);
      expect((await lost(x.payment)).body.replayed).toBe(true);
      expect(await ledger(x.id)).toHaveLength(3);
      expect((await state(x.id)).balance).toBe(paid.balance + principal);
    });

    it("reopens a note the payment had paid off", async () => {
      const x = await disputed();
      await db.update(schema.notes).set({ currentBalance: "0", status: "paid_off" }).where(d.eq(schema.notes.id, x.id));
      const principal = cents((await ledger(x.id))[0].principalAmount);
      const out = await lost(x.payment);
      expect(out.body.noteStatus).toBe("active");
      expect(await state(x.id)).toMatchObject({ status: "active", balance: principal });
    });

    it("only what the bank took comes off, and never more than refunds left", async () => {
      const part = await disputed({ disputeAmountCents: 20_000 });
      expect((await lost(part.payment)).status).toBe(200);
      expect(cents((await ledger(part.id))[2].amount)).toBe(-20_000);

      const refunded = await disputed();
      await refund(refunded.session, 20_000);
      expect((await lost(refunded.payment)).status).toBe(200);
      const rows = await ledger(refunded.id);
      expect(rows.slice(2).map((r) => cents(r.amount))).toEqual([-20_000, -30_000]);
      expect(rows.filter((r) => r.id !== refunded.later).reduce((sum, r) => sum + cents(r.interestAmount), 0)).toBe(0);

      const all = await disputed();
      await refund(all.session, 50_000);
      const out = await lost(all.payment);
      expect([out.status, out.body.error]).toEqual([409, "NOTHING_LEFT_TO_TAKE_OFF"]);
    });

    it("refunds booked while it runs took the rest: the lender is told so, and sees no error", async () => {
      const x = await disputed();
      const post = kernel.postServicedNoteCardRefundReversals;
      vi.spyOn(kernel, "postServicedNoteCardRefundReversals").mockImplementationOnce(async (input) => {
        await refund(x.session, 50_000);
        return post(input);
      });
      const out = await lost(x.payment);
      expect([out.status, out.body.error]).toEqual([409, "NOTHING_LEFT_TO_TAKE_OFF"]);
      expect((await ledger(x.id)).slice(2).map((r) => cents(r.amount))).toEqual([-50_000]);
    });

    it("a refund that arrives after it is still booked in full", async () => {
      const x = await disputed({ disputeAmountCents: 20_000 });
      await lost(x.payment);
      await refund(x.session, 30_000);
      await refund(x.session, 30_000);
      const rows = await ledger(x.id);
      expect(rows.slice(2).map((r) => cents(r.amount))).toEqual([-20_000, -30_000]);
    });

    it("a refund heard of late, or at the same moment, never takes the book past the payment", async () => {
      const x = await disputed();
      const [nov] = await ledger(x.id);
      const paid = await state(x.id);
      await lost(x.payment);
      await refund(x.session, 20_000);
      expect((await ledger(x.id)).slice(2).map((r) => cents(r.amount))).toEqual([-50_000]);
      expect((await state(x.id)).balance).toBe(paid.balance + cents(nov.principalAmount));

      for (let i = 0; i < 8; i++) {
        const y = await disputed();
        const [first] = await ledger(y.id);
        const before = await state(y.id);
        const [out] = await Promise.all([lost(y.payment), refund(y.session, 20_000)]);
        expect(out.status, JSON.stringify(out.body)).toBe(200);
        const back = (await ledger(y.id)).slice(2);
        const total = (part: "amount" | "principalAmount" | "interestAmount") => back.reduce((sum, r) => sum + cents(r[part]), 0);
        expect([total("amount"), total("principalAmount"), total("interestAmount")]).toEqual([-50_000, -cents(first.principalAmount), -cents(first.interestAmount)]);
        expect((await state(y.id)).balance).toBe(before.balance + cents(first.principalAmount));
      }
    });

    it.each([
      ["open", { disputeStatus: "needs_response", disputeClosedAt: null }],
      ["won", { disputeStatus: "won" }],
      ["never disputed", { disputeId: null, disputeStatus: null }],
      ["returned and already off the book", { status: "failed" }],
    ])("is refused when the dispute is %s", async (_name, over) => {
      const x = await disputed(over);
      const before = await state(x.id);
      const out = await lost(x.payment);
      expect([out.status, out.body.error]).toEqual([409, "DISPUTE_NOT_LOST"]);
      expect(await state(x.id)).toEqual(before);
      expect(await ledger(x.id)).toHaveLength(2);
    });

    it("is the owner's or an admin's to do, in their own organization, on a note that still exists", async () => {
      const x = await disputed();
      expect((await lost(x.payment, { user: { id: MEMBER } })).status).toBe(403);
      expect((await lost(x.payment, { organization: { id: otherOrgId } })).status).toBe(404);
      await db.update(schema.notes).set({ deletedAt: NOW }).where(d.eq(schema.notes.id, x.id));
      expect((await lost(x.payment)).status).toBe(404);
      expect(await ledger(x.id)).toHaveLength(2);
    });
  });

  describe("extra principal", () => {
    it("$1,000 on Oct 15, then two regular payments: interest $313.82, balance $18,313.82", async () => {
      const { id } = await makeNote();
      const before = await state(id);
      const extra = await record(id, "1000", "2026-10-15", { extraPrincipal: true });
      expect(extra.status, JSON.stringify(extra.body)).toBe(201);
      expect(await state(id)).toEqual({ ...before, balance: 1_900_000, completed: [extra.body.id] });
      const [row] = await ledger(id);
      expect([row.principalAmount, row.interestAmount, row.lateFeeAmount, row.feeAmount].map(cents)).toEqual([100_000, 0, 0, 0]);

      expect((await record(id, "500", "2026-11-01")).status).toBe(201);
      expect((await record(id, "500", "2026-12-01")).status).toBe(201);
      expect(await interestOf(id)).toBe(31_382);
      expect(await state(id)).toMatchObject({
        balance: 1_831_382, due: "2027-01-01T12:00:00.000Z", schedule: ["paid", "paid", "paid", "pending"],
      });
    });

    it("left off, the same money is applied as it always was", async () => {
      const { id } = await makeNote();
      await record(id, "1000", "2026-10-15");
      const [row] = await ledger(id);
      expect([row.principalAmount, row.interestAmount].map(cents)).toEqual([83_333, 16_667]);
      expect((await noteNow(id)).nextPaymentDate?.toISOString()).toBe("2026-12-01T12:00:00.000Z");
    });

    it("is no part of the installment it was received beside, for the split, the fee or the status", async () => {
      const { id } = await makeNote({ lateFee: "25.00", status: "late" });
      // Received ON the due date, and as much as the installment.
      expect((await record(id, "500", "2026-11-01", { extraPrincipal: true })).status).toBe(201);
      expect(await state(id)).toMatchObject({ balance: 1_950_000, status: "late", lateFeesOwed: 0 });
      // The November installment is still unpaid: ten days' grace, then the fee.
      const typed = noon("2026-11-15");
      await fees.assessServicedNoteLateFee(await noteNow(id), typed);
      expect(await fees.outstandingServicedLateFeesCents(orgId, id)).toBe(2_500);
      // And it still owes the month's interest, on the lower balance: 19,500 × 10% / 12.
      const nov = await record(id, "500", "2026-11-15");
      expect(nov.status, JSON.stringify(nov.body)).toBe(201);
      const row = (await ledger(id)).at(-1)!;
      expect(cents(row.interestAmount)).toBe(16_250);
      expect((await noteNow(id)).nextPaymentDate?.toISOString()).toBe("2026-12-01T12:00:00.000Z");
    });

    it("does not lengthen the on-time run printed on the borrower's receipt", async () => {
      const { countConsecutiveOnTimePayments } = await import("../../server/services/noteEvents");
      const { id } = await makeNote();
      expect((await record(id, "300", "2026-10-15", { extraPrincipal: true })).status).toBe(201);
      expect(await countConsecutiveOnTimePayments(orgId, id, 10)).toBe(0);
      expect((await record(id, "500", "2026-11-01")).status).toBe(201);
      expect((await record(id, "300", "2026-11-15", { extraPrincipal: true })).status).toBe(201);
      expect(await countConsecutiveOnTimePayments(orgId, id, 10)).toBe(1);
    });

    it("a part payment after it is still a part payment: the installment is not covered twice", async () => {
      const { id } = await makeNote();
      await record(id, "400", "2026-11-01", { extraPrincipal: true });
      const part = await record(id, "200", "2026-11-02");
      expect(part.body.installment).toBe("partial");
      expect((await noteNow(id)).nextPaymentDate?.toISOString()).toBe("2026-11-01T12:00:00.000Z");
    });

    it("is refused over the principal owed, and when it is the whole balance", async () => {
      const { id } = await makeNote();
      const over = await record(id, "20000.01", "2026-10-15", { extraPrincipal: true });
      expect([over.status, over.body.message]).toEqual([400, "Extra principal cannot be more than the $20000.00 of principal owed."]);
      const whole = await record(id, "20000", "2026-10-15", { extraPrincipal: true });
      expect(whole.status).toBe(400);
      expect(whole.body.message).toMatch(/pay off the whole balance.*regular payment/);
      expect(await ledger(id)).toEqual([]);
    });

    it("a retry records it once, and one key cannot be both kinds", async () => {
      const { id } = await makeNote();
      const key = `key-${suffix}-same`;
      const [a, b] = [
        await record(id, "1000", "2026-10-15", { extraPrincipal: true }, key),
        await record(id, "1000", "2026-10-15", { extraPrincipal: true }, key),
      ];
      expect([a.status, b.status, b.body.replayed, b.body.id]).toEqual([201, 200, true, a.body.id]);
      expect((await record(id, "1000", "2026-10-15", {}, key)).status).toBe(409);
      expect(await ledger(id)).toHaveLength(1);
      expect((await noteNow(id)).currentBalance).toBe("19000");
    });
  });

  describe("taking a hand-recorded payment back", () => {
    const CASES: Array<[string, Partial<typeof schema.notes.$inferInsert>, string, Json]> = [
      ["a regular installment", {}, "500", {}],
      ["a part payment", {}, "200", {}],
      ["three installments at once", {}, "1500", {}],
      ["extra principal", {}, "1000", { extraPrincipal: true }],
      ["a payment that also paid a late fee", { lateFee: "25.00" }, "525", {}],
      ["a payment on a late note", { status: "late" }, "500", {}],
      ["a payment on a defaulted note", { status: "defaulted" }, "500", {}],
      ["a payment on a note with no due date", { nextPaymentDate: null }, "500", {}],
    ];
    it.each(CASES)("%s: the note goes back exactly", async (_label, over, amount, more) => {
      const { id } = await makeNote(over);
      if (over.lateFee) await fees.assessServicedNoteLateFee(await noteNow(id), noon("2026-11-20"));
      const before = await state(id);
      const paid = await record(id, amount, "2026-11-20", more);
      expect(paid.status, JSON.stringify(paid.body)).toBe(201);
      const after = await state(id);
      expect(after.balance).toBeLessThan(before.balance);

      const out = await reverse(paid.body.id);
      expect(out.status, JSON.stringify(out.body)).toBe(200);
      expect(await state(id)).toEqual(before);

      const [original, reversal] = await ledger(id);
      expect(original).toMatchObject({ status: "reversed", failureReason: "Bounced", amount: expect.any(String) });
      expect(reversal).toMatchObject({
        status: "reversed", failureReason: `Bounced: reverses payment #${original.id}`,
        transactionId: `${original.transactionId}:reversed`, paymentDate: original.paymentDate,
      });
      for (const col of ["amount", "principalAmount", "interestAmount", "feeAmount", "lateFeeAmount"] as const) {
        expect(cents(original[col]) + cents(reversal[col]), col).toBe(0);
      }
      // The same payment recorded again lands exactly as it did the first time.
      expect((await record(id, amount, "2026-11-20", more)).status).toBe(201);
      expect({ ...(await state(id)), completed: null }).toEqual({ ...after, completed: null });
    });

    it("an earlier part payment still counts toward the month after the second one is taken back", async () => {
      const { id } = await makeNote();
      await record(id, "200", "2026-10-28");
      const before = await state(id);
      const second = await record(id, "300", "2026-11-01");
      expect((await noteNow(id)).nextPaymentDate?.toISOString()).toBe("2026-12-01T12:00:00.000Z");
      expect((await reverse(second.body.id, "entered_by_mistake")).status).toBe(200);
      expect(await state(id)).toEqual(before);
      const again = await record(id, "300", "2026-11-01");
      expect([cents((await ledger(id)).at(-1)!.interestAmount), again.body.installment]).toEqual([0, "applied"]);
    });

    it.each(["active", "defaulted"])("the payoff that closed an %s note: open again, as it was", async (status) => {
      const { id } = await makeNote({ status });
      const before = await state(id);
      const payoff = await record(id, "20166.67", "2026-11-01");
      expect(payoff.status, JSON.stringify(payoff.body)).toBe(201);
      expect(await state(id)).toMatchObject({ balance: 0, status: "paid_off" });
      expect((await reverse(payoff.body.id)).status).toBe(200);
      expect(await state(id)).toEqual(before);
    });

    it("a payoff recorded before the note's status was kept is refused, with the reason", async () => {
      const { id } = await makeNote();
      const result = await kernel.postServicedNotePayment({
        note: await noteNow(id), amountCents: 2_016_667, transactionId: `op:${orgId}:oldkey-${++n}`,
        source: "operator_recorded", paymentMethod: "check", now: noon("2026-11-01"), sendReceipt: false,
      });
      if (result.outcome !== "posted") throw new Error(result.outcome);
      const out = await reverse(result.payment.id);
      expect([out.status, out.body.error]).toEqual([409, "STATUS_BEFORE_UNKNOWN"]);
      expect((await noteNow(id)).status).toBe("paid_off");
    });

    it("an ordinary payment recorded before then is taken back from the payment row itself", async () => {
      const { id } = await makeNote();
      const before = await state(id);
      const result = await kernel.postServicedNotePayment({
        note: await noteNow(id), amountCents: 50_000, transactionId: `op:${orgId}:oldkey-${++n}`,
        source: "operator_recorded", paymentMethod: "check", now: noon("2026-11-01"), sendReceipt: false,
      });
      if (result.outcome !== "posted") throw new Error(result.outcome);
      expect((await reverse(result.payment.id)).status).toBe(200);
      expect(await state(id)).toEqual(before);
    });

    it("once: a double click and a later retry change nothing more", async () => {
      const { id } = await makeNote();
      const before = await state(id);
      const paid = await record(id, "500", "2026-11-01");
      const both = await Promise.all([reverse(paid.body.id), reverse(paid.body.id)]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 200]);
      expect(both[0].body.id).toBe(both[1].body.id);
      expect((await reverse(paid.body.id, "entered_by_mistake")).body).toMatchObject({ id: both[0].body.id, replayed: true });
      expect(await state(id)).toEqual(before);
      expect(await ledger(id)).toHaveLength(2);
      // The row that takes it back is not itself a payment to take back.
      expect((await reverse(both[0].body.id)).body.error).toBe("PAYMENT_NOT_RECORDED_BY_HAND");
    });

    it("a card payment is refused: the refund happens at the processor", async () => {
      const { id } = await makeNote();
      const card = await kernel.postBorrowerPortalCheckoutPayment({
        note: await noteNow(id),
        stripeSession: { id: `cs_${suffix}_${++n}`, amount_total: 50_000, payment_status: "paid", metadata: { noteId: String(id) } },
        source: "stripe_webhook",
        now: noon("2026-11-01"),
      });
      if (card.outcome !== "posted") throw new Error(card.outcome);
      const before = await state(id);
      const out = await reverse(card.payment.id);
      expect([out.status, out.body.error]).toEqual([409, "PAYMENT_NOT_RECORDED_BY_HAND"]);
      expect(out.body.message).toMatch(/refunded at the payment processor/);
      expect(await state(id)).toEqual(before);
    });

    it("one with a later payment on top is refused until the later one is taken back", async () => {
      const { id } = await makeNote();
      const before = await state(id);
      const first = await record(id, "500", "2026-11-01");
      const second = await record(id, "500", "2026-12-01");
      const middle = await state(id);
      const out = await reverse(first.body.id);
      expect([out.status, out.body.error]).toEqual([409, "LATER_PAYMENT_RECORDED"]);
      expect(out.body.message).toMatch(/Reverse the later payment first/);
      expect(await state(id)).toEqual(middle);
      expect((await reverse(second.body.id)).status).toBe(200);
      expect((await reverse(first.body.id)).status).toBe(200);
      expect(await state(id)).toEqual(before);
    });

    it("a later payment dated earlier is still on top of it", async () => {
      const { id } = await makeNote();
      const first = await record(id, "500", "2026-11-20");
      expect((await record(id, "500", "2026-11-05")).status).toBe(201);
      const before = await state(id);
      const out = await reverse(first.body.id);
      expect([out.status, out.body.error]).toEqual([409, "LATER_PAYMENT_RECORDED"]);
      expect(await state(id)).toEqual(before);
    });

    // A whole month's deferral lands on a date a payment could have left.
    it("a month's deferral granted since is not taken for an installment this payment paid", async () => {
      const { id } = await makeNote();
      const paid = await record(id, "500", "2026-11-01");
      await db.update(schema.notes).set({ nextPaymentDate: noon("2027-01-01") }).where(d.eq(schema.notes.id, id));
      const before = await state(id);
      const out = await reverse(paid.body.id);
      expect([out.status, out.body.error]).toEqual([409, "DUE_DATE_CHANGED"]);
      expect(await state(id)).toEqual(before);
      // Extra principal never moved the date, so it can still be taken back.
      const other = await makeNote();
      const was = await state(other.id);
      const extra = await record(other.id, "1000", "2026-11-01", { extraPrincipal: true });
      await db.update(schema.notes).set({ nextPaymentDate: noon("2026-12-01") }).where(d.eq(schema.notes.id, other.id));
      expect((await reverse(extra.body.id)).status).toBe(200);
      expect(await state(other.id)).toEqual({ ...was, due: "2026-12-01T12:00:00.000Z" });
    });

    it("a due date set by hand since is not guessed over; a default declared since stands", async () => {
      const moved = await makeNote();
      const paid = await record(moved.id, "500", "2026-11-01");
      await db.update(schema.notes).set({ nextPaymentDate: noon("2026-12-15") }).where(d.eq(schema.notes.id, moved.id));
      const before = await state(moved.id);
      const out = await reverse(paid.body.id);
      expect([out.status, out.body.error]).toEqual([409, "DUE_DATE_CHANGED"]);
      expect(await state(moved.id)).toEqual(before);

      const called = await makeNote();
      const second = await record(called.id, "500", "2026-11-01");
      await db.update(schema.notes).set({ status: "defaulted" }).where(d.eq(schema.notes.id, called.id));
      expect((await reverse(second.body.id)).status).toBe(200);
      expect(await state(called.id)).toMatchObject({ status: "defaulted", balance: 2_000_000, due: "2026-11-01T12:00:00.000Z" });
    });

    it("takes the same role as recording one, stays inside the org, wants a reason, sends nothing, and is audited", async () => {
      const { id } = await makeNote();
      const paid = await record(id, "500", "2026-11-01");
      const before = await state(id);
      const member = { user: { id: MEMBER } };
      expect((await reverse(paid.body.id, "bounced", member)).status).toBe(403);
      expect((await call("post /api/payments", { ...member, body: {} })).status).toBe(403);
      expect((await reverse(paid.body.id, "bounced", { organization: { id: otherOrgId } })).status).toBe(404);
      expect((await reverse(paid.body.id, "because")).status).toBe(400);
      expect(await state(id)).toEqual(before);
      MAIL.sent = 0;
      expect((await reverse(paid.body.id)).status).toBe(200);
      expect(MAIL.sent).toBe(0);
      const trail = await db.select().from(schema.auditLog)
        .where(d.and(d.eq(schema.auditLog.organizationId, orgId), d.eq(schema.auditLog.entityType, "payment"), d.eq(schema.auditLog.entityId, paid.body.id)))
        .orderBy(schema.auditLog.id);
      expect(trail.map((e) => [e.action, e.userId])).toEqual([["create", OWNER], ["update", OWNER]]);
      expect(trail[1].changes).toMatchObject({ before: { status: "completed" }, after: { status: "reversed", reason: "bounced", noteId: id } });
    });
  });

  it("no yearly total or report counts either row, in the payment's year or the year it was taken back", async () => {
    const { generateAnnualInterestReport } = await import("../../server/services/bookkeeping");
    const { collectOriginatedCandidates } = await import("../../server/services/form1098Batch");
    const { getCollectionRate, getNoteSeasoning } = await import("../../server/services/financeEnhancements");
    const { weeklyDigestFigures } = await import("../../server/storage/weeklyDigestFigures");
    const { readFinanceSummaryForPax } = await import("../../server/services/paxAccountReads");
    const { getPortfolioPnl } = await import("../../server/services/portfolioPnl");
    const { storage } = await import("../../server/storage");
    const { clock } = await import("../../server/utils/clock");
    const { id } = await makeNote({ nextPaymentDate: noon("2026-12-01") });
    const year = { startDate: new Date("2026-01-01T00:00:00Z"), endDate: new Date("2027-12-31T00:00:00Z") };

    // Most of these reads have no row order of their own, and an updated row moves.
    const inOrder = (v: unknown): unknown =>
      Array.isArray(v) ? v.map(inOrder).sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)) : v;
    const sorted = <T extends object>(o: T): T => JSON.parse(JSON.stringify(o), (_k, v) => inOrder(v));
    const figures = async () => sorted({
      interest2026: { ...(await generateAnnualInterestReport(orgId, 2026)), generatedAt: null },
      interest2027: { ...(await generateAnnualInterestReport(orgId, 2027)), generatedAt: null },
      form1098: (await collectOriginatedCandidates(orgId, [id])).map((c) => c.ledger),
      collection: await getCollectionRate(orgId),
      seasoning: await getNoteSeasoning(orgId),
      digest: await weeklyDigestFigures(orgId, new Date("2026-01-01T00:00:00Z")),
      pax: await readFinanceSummaryForPax(orgId),
      pnl: await getPortfolioPnl(orgId, "2026-01-01", "2027-12-31"),
      executive: await storage.getExecutiveMetrics(orgId, year),
      revenue: await revenue(),
    });
    // Its chart lists a day that nets to $0.00; the money is what is compared.
    const revenue = async () => {
      const { revenueOverTime, ...rest } = await storage.getRevenueMetrics(orgId, year);
      return { ...rest, revenueOverTime: revenueOverTime.filter((day) => day.revenue !== 0) };
    };

    vi.spyOn(clock, "now").mockReturnValue(new Date("2027-01-08T16:00:00Z"));
    const before = await figures();
    const paid = await record(id, "500", "2026-12-28");
    expect(paid.status, JSON.stringify(paid.body)).toBe(201);
    const during = await figures();
    expect(during.interest2026.totalInterestIncome).toBeCloseTo(before.interest2026.totalInterestIncome + 166.67, 2);
    expect(during.digest.paymentsReceived).toBe(before.digest.paymentsReceived + 1);
    for (const k of ["interest2026", "form1098", "collection", "digest", "pnl", "revenue"] as const) {
      expect(during[k], `${k} reads the payment`).not.toEqual(before[k]);
    }
    expect((await reverse(paid.body.id)).status).toBe(200);
    expect(await figures()).toEqual(before);
  });

  it("the borrower's next statement says the payment was reversed, and the year to date nets to zero", async () => {
    const { clock } = await import("../../server/utils/clock");
    const { generateStatementsForCycle } = await import("../../server/services/periodicStatements");
    const { id } = await makeNote({ createdAt: noon("2026-05-01"), nextPaymentDate: noon("2026-11-01") });
    const issue = async (asOf: string, at: string) => {
      vi.spyOn(clock, "now").mockReturnValue(new Date(at));
      expect((await generateStatementsForCycle(orgId, new Date(`${asOf}T00:00:00Z`))).errors).toEqual([]);
      await db.update(regz.periodicStatements).set({ generatedAt: new Date(at) })
        .where(d.and(d.eq(regz.periodicStatements.organizationId, orgId), d.eq(regz.periodicStatements.cycleEnd, asOf)));
      return (await db.select().from(regz.periodicStatements).where(d.and(
        d.eq(regz.periodicStatements.organizationId, orgId), d.eq(regz.periodicStatements.loanId, String(id)),
        d.eq(regz.periodicStatements.cycleEnd, asOf),
      )))[0];
    };
    const createdAt = (paymentId: number, at: string) =>
      db.update(regz.paymentApplications).set({ createdAt: new Date(at) }).where(d.and(
        d.eq(regz.paymentApplications.organizationId, orgId), d.eq(regz.paymentApplications.paymentId, String(paymentId))));

    const paid = await record(id, "500", "2026-11-10");
    await createdAt(paid.body.id, "2026-11-10T12:00:00Z");
    const november = await issue("2026-11-30", "2026-12-01T09:00:00Z");
    expect(november.transactions).toEqual([expect.objectContaining({ label: "Payment received", amountCents: 50_000 })]);
    expect(november.ytdInterestCents).toBe(16_667);

    const taken = await reverse(paid.body.id);
    expect(taken.status).toBe(200);
    await createdAt(taken.body.id, "2026-12-05T12:00:00Z");
    const december = await issue("2026-12-31", "2027-01-01T09:00:00Z");
    expect(december.transactions).toEqual([
      expect.objectContaining({ date: "2026-11-10", label: "Payment reversed, recorded after your last statement", amountCents: -50_000 }),
    ]);
    expect(december.pastPaymentBreakdown).toMatchObject({ interestCents: -16_667, totalReceivedCents: -50_000 });
    expect([december.ytdPrincipalCents, december.ytdInterestCents]).toEqual([0, 0]);
  });
});
