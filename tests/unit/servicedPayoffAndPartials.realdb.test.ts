/**
 * Note hunt 2026-12-21, findings 1, 2, 4 and 5 — against a real Postgres.
 *
 *  1. Paying exactly what the payoff quote says, on the day it says, pays the
 *     note off — recorded by the lender (the real POST /api/payments handler)
 *     and paid by card (the portal's posting), at any day count. The amount is
 *     always the REAL quote's (quoteServicedNotePayoff), never built here.
 *  2. Two part payments against one installment count together, once each,
 *     and take the month's interest once.
 *  4. The autopay debit is never more than what is owed, and money that could
 *     not be applied is reported to the lender and the borrower.
 *  5. The service fee and escrow in a debit are recorded as fee and escrow.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("servicedPayoffAndPartials");

const MAIL = vi.hoisted(() => ({ sent: [] as Array<{ to: string; text: string }> }));
vi.mock("../../server/services/emailService", () => ({
  emailService: {
    sendEmail: async (m: { to: string; text: string }) => {
      MAIL.sent.push(m);
      return { success: true, messageId: "m" };
    },
  },
}));

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const DAY = 24 * 60 * 60 * 1000;
const cents = (v: string | null | undefined) => Math.round(Number(v ?? 0) * 100);

describeReal("serviced-note payoff, part payments and autopay (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let regz: typeof import("../../shared/schema/reg-z");
  let ach: typeof import("../../shared/schema/ach-autopay");
  let d: typeof import("drizzle-orm");
  let kernel: typeof import("../../server/services/borrower/portalPaymentPosting");
  let autopay: typeof import("../../server/services/achAutopay");
  let payoff: typeof import("../../server/services/notes/servicedNotePayoff");
  let fees: typeof import("../../server/services/notes/servicedLateFees");
  let clock: typeof import("../../server/utils/clock").clock;
  let recordPayment: (req: unknown, res: unknown) => Promise<unknown>;
  let orgId = 0;
  let leadId = 0;
  let n = 0;
  const txn = () => `np_${suffix}_${++n}`;

  beforeAll(async () => {
    d = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    regz = await import("../../shared/schema/reg-z");
    ach = await import("../../shared/schema/ach-autopay");
    ({ db } = await import("../../server/db"));
    kernel = await import("../../server/services/borrower/portalPaymentPosting");
    autopay = await import("../../server/services/achAutopay");
    payoff = await import("../../server/services/notes/servicedNotePayoff");
    fees = await import("../../server/services/notes/servicedLateFees");
    ({ clock } = await import("../../server/utils/clock"));

    const { registerFinanceRoutes } = await import("../../server/routes-finance");
    const app: Record<string, unknown> = {};
    for (const m of ["get", "post", "patch", "put", "delete", "use"]) {
      app[m] = (path: string, ...args: unknown[]) => {
        if (m === "post" && path === "/api/payments") recordPayment = args.at(-1) as typeof recordPayment;
      };
    }
    registerFinanceRoutes(app as never);

    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Payoff ${suffix}`, slug: `payoff-${suffix}`, ownerId: `payoff-owner-${suffix}`, timezone: "America/Chicago" })
      .returning();
    orgId = org.id;
    // 2026-12-28: a debit needs the authorized account to be the one connected now.
    await db.insert(schema.organizationIntegrations).values({ organizationId: orgId, provider: "stripe_connect", credentials: { stripeConnectAccountId: "acct_t" } });
    const [lead] = await db
      .insert(schema.leads)
      .values({ organizationId: orgId, firstName: "Bo", lastName: "Rrower", email: "bo@example.test" })
      .returning();
    leadId = lead.id;
  });

  beforeEach(async () => {
    MAIL.sent.length = 0;
    // audit_log rows are chained and cannot be deleted, so a fixture must not
    // write one: it would keep this test's org in the database for good.
    const { storage } = await import("../../server/storage");
    vi.spyOn(storage, "createAuditLogEntry").mockResolvedValue(undefined as never);
  });
  afterEach(() => vi.restoreAllMocks());

  afterAll(async () => {
    if (!orgId) return;
    const { eq } = d;
    await db.delete(regz.paymentApplications).where(eq(regz.paymentApplications.organizationId, orgId));
    await db.delete(regz.lateFeeAssessments).where(eq(regz.lateFeeAssessments.organizationId, orgId));
    await db.delete(schema.notePayoffQuotes).where(eq(schema.notePayoffQuotes.organizationId, orgId));
    await db.delete(ach.achDebitAttempts).where(eq(ach.achDebitAttempts.organizationId, orgId));
    await db.delete(ach.achMandates).where(eq(ach.achMandates.organizationId, orgId));
    await db.delete(schema.activityLog).where(eq(schema.activityLog.organizationId, orgId));
    await db.delete(schema.payments).where(eq(schema.payments.organizationId, orgId));
    await db.delete(schema.notes).where(eq(schema.notes.organizationId, orgId));
    await db.delete(schema.leads).where(eq(schema.leads.organizationId, orgId));
    await db.delete(schema.organizationIntegrations).where(eq(schema.organizationIntegrations.organizationId, orgId));
    await db.delete(schema.organizations).where(eq(schema.organizations.id, orgId));
  });

  const START = new Date("2026-01-01T12:00:00Z");
  /** $10,000 at 12%, $500 a month: one month's interest is $100.00. */
  async function makeNote(over: Partial<typeof schema.notes.$inferInsert> = {}) {
    const due = over.nextPaymentDate ?? new Date("2026-06-01T12:00:00Z");
    const [note] = await db
      .insert(schema.notes)
      .values({
        organizationId: orgId,
        borrowerId: leadId,
        originalPrincipal: "10000.00",
        currentBalance: "10000.00",
        interestRate: "12",
        termMonths: 24,
        monthlyPayment: "500.00",
        lateFee: "0",
        gracePeriodDays: 10,
        startDate: START,
        firstPaymentDate: due,
        nextPaymentDate: due,
        status: "active",
        atrExemptionCode: "legacy",
        amortizationSchedule: [1, 2, 3].map((k) => ({
          paymentNumber: k, dueDate: `2026-0${5 + k}-01`, payment: 500, principal: 400, interest: 100, balance: 0, status: "pending",
        })),
        ...over,
      })
      .returning();
    return note;
  }
  type NoteRow = Awaited<ReturnType<typeof makeNote>>;
  const noteNow = async (id: number) => (await db.select().from(schema.notes).where(d.eq(schema.notes.id, id)))[0];
  const paymentsOf = (id: number) =>
    db.select().from(schema.payments).where(d.eq(schema.payments.noteId, id)).orderBy(schema.payments.id);
  const applicationOf = async (paymentId: number) =>
    (await db.select().from(regz.paymentApplications).where(
      d.and(d.eq(regz.paymentApplications.organizationId, orgId), d.eq(regz.paymentApplications.paymentId, String(paymentId))),
    ))[0];
  const noticesOf = (id: number) =>
    db.select().from(schema.activityLog).where(
      d.and(
        d.eq(schema.activityLog.organizationId, orgId),
        d.eq(schema.activityLog.entityId, id),
        d.eq(schema.activityLog.action, "borrower_payment_unapplied_overpayment"),
      ),
    );

  /** The application row describes the whole payment: its buckets sum to the amount. */
  async function expectConserved(noteId: number) {
    const rows = await paymentsOf(noteId);
    expect(rows.length).toBeGreaterThan(0);
    for (const p of rows) {
      const a = await applicationOf(p.id);
      expect(a, `payment ${p.id} has an application row`).toBeDefined();
      expect(
        a.appliedToPrincipalCents + a.appliedToInterestCents + a.appliedToEscrowCents + a.appliedToFeesCents + a.appliedToSuspenseCents,
      ).toBe(cents(p.amount));
      expect(a.appliedToPrincipalCents).toBe(cents(p.principalAmount));
      expect(a.appliedToInterestCents).toBe(cents(p.interestAmount));
      expect(a.appliedToFeesCents).toBe(cents(p.feeAmount) + cents(p.lateFeeAmount));
    }
  }

  const post = (note: NoteRow, amountCents: number, now: Date, transactionId = txn()) =>
    kernel.postServicedNotePayment({
      note, amountCents, transactionId, source: "operator_recorded", paymentMethod: "check", now, sendReceipt: false,
    });
  const payByCard = (note: NoteRow, amountCents: number, now: Date, id = txn()) =>
    kernel.postBorrowerPortalCheckoutPayment({
      note,
      stripeSession: { id, amount_total: amountCents, payment_status: "paid", metadata: { noteId: String(note.id) } },
      source: "stripe_webhook",
      now,
    });

  /** The lender's own form: the real route handler. */
  async function recordByHand(noteId: number, dollars: string, receivedDate?: string) {
    const out = { status: 200, body: {} as Record<string, any> };
    const res = {
      status: (c: number) => ((out.status = c), res),
      json: (b: Record<string, any>) => ((out.body = b), res),
    };
    await recordPayment(
      {
        body: { noteId, amount: dollars, paymentMethod: "check", ...(receivedDate ? { receivedDate } : {}) },
        headers: { "idempotency-key": `key-${suffix}-${++n}` },
        organization: { id: orgId },
        user: undefined,
      },
      res,
    );
    return out;
  }

  /** The borrower portal's quote made at `now`, good through a day, in the lender's own calendar. */
  async function quoteAt(noteId: number, now: Date, goodThrough = now) {
    vi.spyOn(clock, "now").mockReturnValue(now);
    const { dayInZone } = await import("../../server/services/form1098Batch");
    const { quote } = await payoff.quoteServicedNotePayoff({
      note: await noteNow(noteId),
      payoffDate: new Date(`${dayInZone(goodThrough, "America/Chicago")}T00:00:00Z`),
      lenderTimeZone: "America/Chicago",
      channel: "borrower_portal",
      payerName: null,
      quotedByUserId: null,
      provenance: "test",
    });
    return quote;
  }

  // ── 1 ────────────────────────────────────────────────────────────────
  describe("1. paying exactly the quoted payoff pays the note off", () => {
    /** One installment paid, so the ledger (not the start date) starts the clock. */
    async function noteWithOnePayment(over: Partial<typeof schema.notes.$inferInsert> = {}) {
      const paidAt = new Date("2026-06-01T15:00:00Z");
      const note = await makeNote({ currentBalance: "10400.00", ...over });
      await post(note, 50_000, paidAt);
      const after = await noteNow(note.id);
      // 10,400.00 − (500.00 − 104.00 interest) = 10,004.00
      expect(after.currentBalance).toBe("10004");
      return { id: note.id, paidAt };
    }

    // 04:30 UTC is still the previous day for this lender: the day count is
    // the quote's, not the server's.
    const CASES = [0, 1, 10, 30, 31, 45, 200].flatMap((days) =>
      [["midday", 15], ["the lender's late evening", 28.5]].map(([label, hour]) => ({ days, label, hour: Number(hour) })),
    );
    const at = (days: number, hour: number) => new Date(Date.UTC(2026, 5, 1) + days * DAY + hour * 60 * 60 * 1000);

    it.each(CASES)("recorded by the lender after $days days ($label)", async ({ days, hour }) => {
      const { id } = await noteWithOnePayment();
      const now = at(days, hour);
      const quote = await quoteAt(id, now);
      expect(quote.daysAccrued).toBe(days);
      const over = await recordByHand(id, ((quote.principalBalanceCents + Math.max(quote.accruedInterestCents, 10_004) + 1) / 100).toFixed(2));
      expect(over.status, "a cent above anything the note could take").toBe(400);
      expect(over.body.details).toMatchObject({ payoffCents: quote.totalPayoffCents });

      const out = await recordByHand(id, (quote.totalPayoffCents / 100).toFixed(2));
      expect(out.status, JSON.stringify(out.body)).toBe(201);
      const note = await noteNow(id);
      expect([note.status, note.currentBalance]).toEqual(["paid_off", "0"]);
      const last = (await paymentsOf(id)).at(-1)!;
      expect([cents(last.principalAmount), cents(last.interestAmount)]).toEqual([1_000_400, quote.accruedInterestCents]);
      expect(await noticesOf(id)).toHaveLength(0);
      await expectConserved(id);
    });

    it.each(CASES)("paid by card after $days days ($label)", async ({ days, hour }) => {
      const { id } = await noteWithOnePayment();
      const now = at(days, hour);
      const quote = await quoteAt(id, now);
      const out = await payByCard(await noteNow(id), quote.totalPayoffCents, now);
      expect(out).toMatchObject({ outcome: "posted", remainingBalanceCents: 0, unappliedCents: 0, interestCents: quote.accruedInterestCents, installment: "applied" });
      expect((await noteNow(id)).status).toBe("paid_off");
      await expectConserved(id);
    });

    it("with late fees owed, including one its grace had just run out on", async () => {
      const { id } = await noteWithOnePayment({ lateFee: "25.00" });
      const now = at(30 + 12, 15); // July 1 due, 10 days' grace, July 13.
      const quote = await quoteAt(id, now);
      expect(quote.lateFeesOutstandingCents).toBe(2_500);
      const out = await payByCard(await noteNow(id), quote.totalPayoffCents, now);
      expect(out).toMatchObject({ remainingBalanceCents: 0, unappliedCents: 0, lateFeeCents: 2_500 });
      expect(await fees.outstandingServicedLateFeesCents(orgId, id)).toBe(0);
      await expectConserved(id);
    });

    it("three installments behind: the later missed fees are in the quote and in the posting", async () => {
      const { id } = await noteWithOnePayment({ lateFee: "25.00" });
      const now = at(30 + 31 + 12, 15); // July 1 and August 1 both missed; August 13.
      // Quoted on August 5, good through the 13th: August's fee is in the
      // quote before anything has recorded it, so the posting must record it.
      const quote = await quoteAt(id, at(30 + 31 + 4, 15), now);
      expect(await fees.outstandingServicedLateFeesCents(orgId, id)).toBe(2_500);
      expect(quote.lateFeesOutstandingCents).toBe(5_000);
      const out = await payByCard(await noteNow(id), quote.totalPayoffCents, now);
      expect(out).toMatchObject({ remainingBalanceCents: 0, unappliedCents: 0, lateFeeCents: 5_000 });
      await expectConserved(id);
    });

    it("the payoff check recorded late still pays the note off, though a late fee was recorded in between", async () => {
      const { id } = await noteWithOnePayment({ lateFee: "25.00" });
      const quote = await quoteAt(id, at(34, 15)); // July 5: within grace, no fee.
      expect(quote.lateFeesOutstandingCents).toBe(0);
      const typedIn = at(50, 15); // July 21.
      vi.spyOn(clock, "now").mockReturnValue(typedIn);
      await fees.assessServicedNoteLateFee(await noteNow(id), typedIn);
      expect(await fees.outstandingServicedLateFeesCents(orgId, id)).toBe(2_500);

      const out = await recordByHand(id, (quote.totalPayoffCents / 100).toFixed(2), "2026-07-05");
      expect(out.status, JSON.stringify(out.body)).toBe(201);
      expect((await noteNow(id)).status).toBe("paid_off");
      // The recorded fee is the lender's to waive; it is not hidden.
      expect(await fees.outstandingServicedLateFeesCents(orgId, id)).toBe(2_500);
      await expectConserved(id);
    });

    it("between the two interest rules: never refused, always settled, every cent described", async () => {
      // Ten days: daily $32.89, monthly $100.04.
      const early = (await noteWithOnePayment()).id;
      const q = await quoteAt(early, at(10, 15));
      expect(q.accruedInterestCents).toBe(3_289);
      const between = await recordByHand(early, ((q.totalPayoffCents + 2_000) / 100).toFixed(2));
      expect(between.status).toBe(201);
      expect(between.body.unappliedCents).toBe(2_000);
      expect((await noteNow(early)).status).toBe("paid_off");
      expect(await noticesOf(early)).toHaveLength(1);
      await expectConserved(early);

      // Forty-five days: daily $148.00, monthly $100.04.
      const late = (await noteWithOnePayment()).id;
      const q2 = await quoteAt(late, at(45, 15));
      expect(q2.accruedInterestCents).toBe(14_800);
      const between2 = await recordByHand(late, ((q2.totalPayoffCents - 2_000) / 100).toFixed(2));
      expect(between2.status).toBe(201);
      expect(between2.body.unappliedCents).toBe(0);
      const last = (await paymentsOf(late)).at(-1)!;
      expect(cents(last.interestAmount)).toBe(12_800);
      expect((await noteNow(late)).status).toBe("paid_off");
      await expectConserved(late);
    });

    it("the same payoff recorded twice at once settles the note once; the second is refused, not banked against nothing", async () => {
      const { id } = await noteWithOnePayment();
      const quote = await quoteAt(id, at(10, 15));
      const dollars = (quote.totalPayoffCents / 100).toFixed(2);
      const both = await Promise.all([recordByHand(id, dollars), recordByHand(id, dollars)]);
      expect(both.map((r) => r.status).sort()).toEqual([201, 400]);
      expect(await paymentsOf(id)).toHaveLength(2); // the earlier installment and one payoff
      expect((await noteNow(id)).status).toBe("paid_off");
    });
  });

  // ── 2 ────────────────────────────────────────────────────────────────
  describe("2. part payments toward one installment count together", () => {
    /** $10,000 at 6%, $100 a month: one month's interest is $50.00. */
    const small = () => makeNote({ interestRate: "6", monthlyPayment: "100.00", lateFee: "25.00" });
    const NOW = new Date("2026-06-03T15:00:00Z");
    const facts = async (id: number) => {
      const note = await noteNow(id);
      const rows = await paymentsOf(id);
      return {
        balance: cents(note.currentBalance),
        next: note.nextPaymentDate!.toISOString().slice(0, 10),
        schedule: note.amortizationSchedule!.map((s) => s.status),
        interest: rows.reduce((s, p) => s + cents(p.interestAmount), 0),
      };
    };
    const PAID = { balance: 995_000, next: "2026-07-01", schedule: ["paid", "pending", "pending"], interest: 5_000 };

    it("two halves are one installment: the month's interest once, the due date moved once", async () => {
      const note = await small();
      const first = await post(note, 5_000, NOW);
      expect(first).toMatchObject({ installment: "partial" });
      expect(await facts(note.id)).toEqual({ balance: 1_000_000, next: "2026-06-01", schedule: ["pending", "pending", "pending"], interest: 5_000 });
      const second = await post(await noteNow(note.id), 5_000, NOW);
      expect(second).toMatchObject({ installment: "applied", interestCents: 0, principalCents: 5_000 });
      expect(await facts(note.id)).toEqual(PAID);
      // The late-fee rule reads the same installment as paid: no fee later.
      await fees.assessServicedNoteLateFee(note, new Date("2026-06-20T15:00:00Z"));
      expect(await fees.outstandingServicedLateFeesCents(orgId, note.id)).toBe(0);
      await expectConserved(note.id);
    });

    it("both halves arriving at once give the same result", async () => {
      for (let i = 0; i < 5; i++) {
        const note = await small();
        const out = await Promise.all([post(note, 5_000, NOW), payByCard(note, 5_000, NOW)]);
        expect(out.map((r) => (r.outcome === "posted" ? r.installment : r.outcome)).sort()).toEqual(["applied", "partial"]);
        expect(await facts(note.id)).toEqual(PAID);
        await expectConserved(note.id);
      }
    });

    it("a replayed half is not a second half", async () => {
      const note = await small();
      const id = txn();
      await payByCard(note, 5_000, NOW, id);
      const replay = await payByCard(await noteNow(note.id), 5_000, NOW, id);
      expect(replay.outcome).toBe("already_recorded");
      const [a, b] = await Promise.all([1, 2].map(async () => payByCard(await noteNow(note.id), 5_000, NOW, `${id}-b`)));
      expect([a.outcome, b.outcome].sort()).toEqual(["already_recorded", "posted"]);
      expect(await paymentsOf(note.id)).toHaveLength(2);
      expect(await facts(note.id)).toEqual(PAID);
    });

    it("two different full payments at once pay two installments, a month's interest each", async () => {
      const note = await makeNote({ interestRate: "6", monthlyPayment: "100.00" });
      const now = new Date("2026-07-03T15:00:00Z");
      await Promise.all([post(note, 10_000, now), post(note, 10_000, now)]);
      const f = await facts(note.id);
      expect([f.next, f.schedule]).toEqual(["2026-08-01", ["paid", "paid", "pending"]]);
      expect(f.interest).toBe(5_000 + 4_975);
      // Each is recorded against the installment it paid.
      expect((await paymentsOf(note.id)).map((p) => p.dueDate.toISOString().slice(0, 10)).sort()).toEqual(["2026-06-01", "2026-07-01"]);
    });

    it("the late fee is paid only from money above what is left of the installment", async () => {
      const note = await small();
      await post(note, 5_000, NOW);
      const late = new Date("2026-06-20T15:00:00Z");
      const second = await post(await noteNow(note.id), 7_500, late);
      expect(second).toMatchObject({ installment: "applied", lateFeeCents: 2_500, principalCents: 5_000, interestCents: 0 });
      expect(await fees.outstandingServicedLateFeesCents(orgId, note.id)).toBe(0);
      await expectConserved(note.id);
    });

    it("the next installment owes its own month's interest", async () => {
      const note = await small();
      await post(note, 5_000, NOW);
      await post(await noteNow(note.id), 5_000, NOW);
      const next = await post(await noteNow(note.id), 10_000, new Date("2026-07-01T15:00:00Z"));
      expect(next).toMatchObject({ installment: "applied", interestCents: 4_975, principalCents: 5_025 });
    });
  });

  // ── 4 and 5 ──────────────────────────────────────────────────────────
  describe("4 and 5. the autopay debit and what it is recorded as", () => {
    const NOW = new Date("2026-06-01T15:00:00Z");

    /** The real engine over the real store; only the bank is a stand-in. */
    async function runAutopay(note: NoteRow, settle = true) {
      const [mandate] = await db
        .insert(ach.achMandates)
        .values({
          organizationId: orgId, noteId: note.id, status: "active", confirmedAt: START, processorAccountId: "acct_t", processorCustomerId: "cus_t",
          processorPaymentMethodId: "pm_t", authorizationText: "t", authorizationTextVersion: "t", agreedAt: START, agreedByEmail: "bo@example.test",
          maxAmountCents: 100_000, scheduleDescription: "monthly",
        })
        .returning();
      await db.update(schema.notes).set({ autoPayEnabled: true }).where(d.eq(schema.notes.id, note.id));
      const debits: number[] = [];
      const pi = txn();
      const deps = {
        ...autopay.liveAchAutopayDeps(),
        isSimulated: () => false,
        now: () => NOW,
        emitPaymentReceived: async () => undefined,
        tellLender: async () => undefined,
        tellLenderNotRecorded: async () => undefined,
        processor: {
          submitDebit: async (i: { amountCents: number }) => {
            debits.push(i.amountCents);
            return { ok: true as const, paymentIntentId: pi, state: { state: "pending" as const } };
          },
          getDebitState: async () => ({ state: "succeeded" as const, chargeId: null }),
          findDebit: async () => null,
          getCardCheckoutState: async () => "absent" as const,
          closePaymentLink: async () => "off" as const,
        },
      } satisfies import("../../server/services/achAutopay").AchAutopayDeps;
      const live = (await autopay.dbAchAutopayStore.getNote(note.id))!;
      const outcome = await autopay.submitDebitForNote(deps, live, NOW);
      const [attempt] = await db.select().from(ach.achDebitAttempts).where(d.eq(ach.achDebitAttempts.noteId, note.id));
      if (settle && attempt) await autopay.applyProcessorState(deps, attempt, { state: "succeeded", chargeId: null }, NOW);
      return { debits, outcome, attempt, pi, mandate, deps };
    }

    it("the last debit is what is left plus a month's interest, and it pays the note off", async () => {
      const note = await makeNote({ currentBalance: "67.12" });
      const { debits } = await runAutopay(note);
      expect(debits).toEqual([6_779]);
      expect(await noteNow(note.id)).toMatchObject({ status: "paid_off", currentBalance: "0" });
      expect(await noticesOf(note.id)).toHaveLength(0);
      await expectConserved(note.id);
    });

    it("a note with nothing left is not debited, not even its service fee", async () => {
      const note = await makeNote({ currentBalance: "0", serviceFee: "15.00" });
      const { debits, outcome } = await runAutopay(note);
      expect(debits).toEqual([]);
      expect(outcome).toMatchObject({ status: "refused", reason: "amount_not_positive" });
    });

    it("the service fee and escrow in a debit are recorded as fee and escrow, not principal", async () => {
      const note = await makeNote({ serviceFee: "15.00", taxEscrowEnabled: true, monthlyTaxEscrow: "40.00", taxEscrowBalance: "120.00" });
      const { debits, pi, deps } = await runAutopay(note);
      expect(debits).toEqual([55_500]);
      const [p] = await paymentsOf(note.id);
      expect([p.amount, p.principalAmount, p.interestAmount, p.feeAmount].map(cents)).toEqual([55_500, 40_000, 10_000, 1_500]);
      expect(await applicationOf(p.id)).toMatchObject({ appliedToEscrowCents: 4_000, appliedToFeesCents: 1_500, appliedToSuspenseCents: 0 });
      let now = await noteNow(note.id);
      expect([cents(now.currentBalance), cents(now.taxEscrowBalance)]).toEqual([960_000, 16_000]);
      await expectConserved(note.id);

      // Settled again (a redelivery): nothing moves, and the answer is the same.
      const [attempt] = await db.select().from(ach.achDebitAttempts).where(d.eq(ach.achDebitAttempts.noteId, note.id));
      const replay = await deps.store.postSettlement({ note: (await deps.store.getNote(note.id))!, attempt, paymentIntentId: pi, settledAt: NOW });
      expect(replay).toMatchObject({ created: false, principalCents: 40_000, serviceFeeCents: 1_500, escrowCents: 4_000 });
      now = await noteNow(note.id);
      expect([cents(now.currentBalance), cents(now.taxEscrowBalance)]).toEqual([960_000, 16_000]);

      // Returned by the bank: every part comes back out.
      const { mapProcessorFailureToReturnCode } = await import("../../server/services/actumProcessing");
      await deps.store.postReversal({
        attempt, paymentIntentId: pi, returnCode: mapProcessorFailureToReturnCode("insufficient_funds")!, returnedAt: NOW,
      });
      now = await noteNow(note.id);
      expect([cents(now.currentBalance), cents(now.taxEscrowBalance)]).toEqual([1_000_000, 12_000]);
      const reversal = (await paymentsOf(note.id)).at(-1)!;
      expect([reversal.amount, reversal.principalAmount, reversal.interestAmount, reversal.feeAmount].map(cents)).toEqual([-55_500, -40_000, -10_000, -1_500]);
      await expectConserved(note.id);
    });

    it("a note paid down while the debit was in flight: the excess is unapplied, and lender and borrower are told once", async () => {
      const note = await makeNote({ serviceFee: "15.00" });
      const { attempt, pi, deps, debits } = await runAutopay(note, false);
      expect(debits).toEqual([51_500]);
      await db.update(schema.notes).set({ currentBalance: "67.12" }).where(d.eq(schema.notes.id, note.id));
      await autopay.applyProcessorState(deps, attempt, { state: "succeeded", chargeId: null }, NOW);
      const [p] = await paymentsOf(note.id);
      expect(p.transactionId).toBe(pi);
      expect(await applicationOf(p.id)).toMatchObject({
        appliedToPrincipalCents: 6_712, appliedToInterestCents: 67, appliedToFeesCents: 1_500, appliedToSuspenseCents: 43_221,
      });
      await autopay.applyProcessorState(deps, attempt, { state: "succeeded", chargeId: null }, NOW);
      const notices = await noticesOf(note.id);
      expect(notices).toHaveLength(1);
      expect(notices[0].description).toContain("exceeded the payoff by $432.21");
      expect(MAIL.sent.map((m) => m.to)).toEqual(["bo@example.test"]);
      expect(MAIL.sent[0].text).toContain("$432.21 more than the remaining payoff");
      await expectConserved(note.id);
    });

    it("half paid by card, then the debit: the month's interest is still taken once", async () => {
      const note = await makeNote();
      await payByCard(note, 25_000, NOW);
      await runAutopay(await noteNow(note.id));
      const rows = await paymentsOf(note.id);
      expect(rows.map((r) => cents(r.interestAmount))).toEqual([10_000, 0]);
      expect((await noteNow(note.id)).nextPaymentDate!.toISOString().slice(0, 10)).toBe("2026-07-01");
      await expectConserved(note.id);
    });

    it("a card payment and a settlement landing together both post, and the balance is exactly right", async () => {
      for (let i = 0; i < 5; i++) {
        const note = await makeNote({ serviceFee: "15.00", nextPaymentDate: new Date("2026-05-01T12:00:00Z") });
        const { attempt, deps } = await runAutopay(note, false);
        await Promise.all([
          autopay.applyProcessorState(deps, attempt, { state: "succeeded", chargeId: null }, NOW),
          payByCard(note, 50_000, NOW),
        ]);
        const rows = await paymentsOf(note.id);
        expect(rows).toHaveLength(2);
        const principal = rows.reduce((s, r) => s + cents(r.principalAmount), 0);
        const after = await noteNow(note.id);
        expect(cents(after.currentBalance)).toBe(1_000_000 - principal);
        // One month's interest each, on the balance each one found: two installments.
        expect(rows.reduce((s, r) => s + cents(r.interestAmount), 0)).toBe(10_000 + 9_600);
        expect(after.nextPaymentDate!.toISOString().slice(0, 10)).toBe("2026-07-01");
        await expectConserved(note.id);
      }
    });
  });
});
