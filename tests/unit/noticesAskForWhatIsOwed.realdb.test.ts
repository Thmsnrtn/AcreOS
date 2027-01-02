/**
 * One loan, one amount (2027-01-02), on a real database through the real routes.
 *
 * Before: a reminder, a late notice and a demand letter asked for one monthly
 * payment, whatever was owed, in words fixed the day the notice was prepared.
 * The monthly statement ignored a part payment and printed a payoff of the
 * balance plus one month's interest, which the payoff quote for the same day
 * did not give.
 *
 * Each case below puts the notice, the borrower portal, the payment link, the
 * statement and the payoff quote for one note side by side. The amounts are
 * worked out by hand. Nothing is sent: the rail is a stand-in.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("noticesAskForWhatIsOwed");

const H = vi.hoisted(() => ({ sent: [] as Array<{ channel: string; message: string }> }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/eventMeshPublisher", () => ({ eventMeshPublisher: { publish: async () => undefined } }));
vi.mock("../../server/services/communications", () => ({
  communicationsService: {
    sendToLead: async (m: { channel: string; message: string }) => (H.sent.push(m), { success: true, channel: m.channel }),
  },
}));
vi.mock("../../server/services/periodicStatements/delivery", () => ({ notifyStatementGenerated: async () => ({ sent: false }) }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Request & { user?: unknown }, _res: Response, next: NextFunction) => {
    const id = req.header("x-test-user");
    (req as unknown as { user: unknown }).user = { id, email: `${id}@owed.test` };
    next();
  },
}));

/** The day everything below happens on, whatever today is. */
const TODAY = "2027-03-10";
const on = (day: string) => new Date(`${day}T12:00:00Z`);

describe.runIf(realDbAvailable)("what a borrower is asked for is what they owe", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
  const tag = `owed${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const ownerId = `${tag}-owner`;
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let regz: typeof import("../../shared/schema/reg-z");
  let nv: typeof import("../../shared/schema/notes-vertical");
  let d: typeof import("drizzle-orm");
  let agent: typeof import("../../server/services/financeAgent").financeAgentService;
  let orgId = 0;
  const lead: Record<"email" | "sms", number> = { email: 0, sms: 0 };
  let n = 0;

  const as = (r: request.Test) => r.set("x-test-user", ownerId);
  /** $500.00 a month at 12% with $8,000.00 left: a month's interest is $80.00. */
  const makeNote = async (over: Partial<typeof s.notes.$inferInsert> = {}) =>
    (await db.insert(s.notes).values({
      organizationId: orgId, borrowerId: lead.email, originalPrincipal: "10000.00", currentBalance: "8000.00", interestRate: "12",
      termMonths: 24, monthlyPayment: "500.00", status: "active", atrExemptionCode: "legacy", gracePeriodDays: 10,
      startDate: on("2026-05-01"), firstPaymentDate: on("2026-06-01"), nextPaymentDate: on("2027-03-01"), ...over,
    }).returning())[0].id;
  const noteRow = async (id: number) => (await db.select().from(s.notes).where(d.eq(s.notes.id, id)))[0];
  const reminders = (id: number) => db.select().from(s.paymentReminders).where(d.eq(s.paymentReminders.noteId, id)).orderBy(s.paymentReminders.id);
  const record = async (noteId: number, amount: string) => {
    const res = await as(request(app).post("/api/payments").set("Idempotency-Key", `${tag}-${++n}`).send({ noteId, amount, paymentMethod: "check" }));
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
  };
  const letter = async (id: number) => {
    const out = await agent.sendManualReminder(id, orgId, "demand_letter");
    expect(out.success, JSON.stringify(out)).toBe(true);
    return out.document!.text;
  };
  const makeStatements = async () => {
    const { generateStatementsForCycle } = await import("../../server/services/periodicStatements");
    return generateStatementsForCycle(orgId, new Date("2027-02-28T00:00:00Z"));
  };
  const statementOf = async (loanId: string) =>
    (await db.select().from(regz.periodicStatements).where(d.and(d.eq(regz.periodicStatements.organizationId, orgId), d.eq(regz.periodicStatements.loanId, loanId))))[0];
  const explained = (row: Awaited<ReturnType<typeof statementOf>>) =>
    Object.values(row.paymentApplicationExplanation).reduce((sum, cents) => sum + cents, 0);
  const quoted = async (id: number | string) => {
    const res = await as(request(app).get(`/api/notes/${id}/payoff?date=${TODAY}`));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.totalPayoffCents as number;
  };
  const portal = async (id: number) => {
    const { buildBorrowerPortalLoan } = await import("../../server/services/borrower/portalView");
    return (await buildBorrowerPortalLoan(await noteRow(id), "bo@example.test", {} as never)).amountDue;
  };
  const linkAsks = async (id: number) => (await as(request(app).get(`/api/stripe/connect/payment-link/${id}/amount`))).body.amountCents as number;

  beforeAll(async () => {
    d = await import("drizzle-orm");
    s = await import("../../shared/schema");
    regz = await import("../../shared/schema/reg-z");
    nv = await import("../../shared/schema/notes-vertical");
    ({ db } = await import("../../server/db"));
    ({ financeAgentService: agent } = await import("../../server/services/financeAgent"));
    vi.spyOn(agent, "hasConnectedSendingIdentity").mockResolvedValue(true);
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(Date.parse(`${TODAY}T15:00:00Z`) - Date.now());
    const express = (await import("express")).default;
    app = express();
    app.use(express.json());
    (await import("../../server/routes-billing")).registerBillingRoutes(app);
    (await import("../../server/routes-finance")).registerFinanceRoutes(app);
    (await import("../../server/routes-notes")).registerNoteRoutes(app);
    const [org] = await db.insert(s.organizations).values({ name: `${tag} Land`, slug: tag, ownerId, timezone: "UTC", subscriptionTier: "scale" }).returning();
    orgId = org.id;
    await db.insert(s.teamMembers).values({ organizationId: orgId, userId: ownerId, role: "owner", isActive: true });
    await db.insert(s.organizationIntegrations).values({ organizationId: orgId, provider: "stripe_connect", isEnabled: true, credentials: { stripeConnectAccountId: `acct_${tag}` } });
    const leads = await db.insert(s.leads).values([
      { organizationId: orgId, firstName: "Bo", lastName: "Rrower", email: "bo@example.test" },
      { organizationId: orgId, firstName: "Sam", lastName: "Texts", phone: "+13035550142" },
    ]).returning();
    [lead.email, lead.sms] = leads.map((l) => l.id);
  });
  afterEach(() => { H.sent.length = 0; });
  afterAll(async () => {
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(0);
    // audit_log is hash-chained and stays; its organization then stays as an empty shell.
    if (orgId) await deleteOrgRows(db, [orgId]).catch(() => undefined);
  });

  describe("a loan the lender wrote: every place names the same money", () => {
    /** `behind` is what the notices ask for; `next` what the link and the statement ask for. */
    const cases = [
      {
        name: "one payment due, nothing paid toward it",
        note: {}, paid: null, behind: 50_000, next: 50_000,
        says: "Your payment of $500.00, due March 1, 2027, has not been received.",
        split: { principalCents: 42_000, interestCents: 8_000, feesCents: 0 },
      },
      {
        name: "part paid",
        note: {}, paid: "200", behind: 30_000, next: 30_000,
        says: "The remaining $300.00 of your payment, due March 1, 2027, has not been received.",
        // The $200.00 paid the month's interest already.
        split: { principalCents: 30_000, interestCents: 0, feesCents: 0 },
      },
      {
        name: "four behind",
        note: { nextPaymentDate: on("2026-12-01") }, paid: null, behind: 200_000, next: 50_000,
        says: "Your payments totaling $2000.00, the first due December 1, 2026, have not been received.",
        split: { principalCents: 42_000, interestCents: 8_000, feesCents: 0 },
      },
      {
        name: "four behind, part paid",
        note: { nextPaymentDate: on("2026-12-01") }, paid: "200", behind: 180_000, next: 30_000,
        says: "The remaining $1800.00 of your payments, the first due December 1, 2026, has not been received.",
        split: { principalCents: 30_000, interestCents: 0, feesCents: 0 },
      },
      {
        name: "late, with a late fee the daily run hasn't charged yet",
        note: { nextPaymentDate: on("2027-02-20"), lateFee: "25.00" }, paid: null, behind: 52_500, next: 52_500,
        says: "Amount due: $525.00 ($500.00 in payments and $25.00 in late fees).",
        split: { principalCents: 42_000, interestCents: 8_000, feesCents: 2_500 },
      },
      {
        name: "no interest",
        note: { interestRate: "0", nextPaymentDate: on("2027-02-01") }, paid: "200", behind: 80_000, next: 30_000,
        says: "The remaining $800.00 of your payments, the first due February 1, 2027, has not been received.",
        split: { principalCents: 30_000, interestCents: 0, feesCents: 0 },
      },
      {
        name: "less than one payment left",
        note: { currentBalance: "120.00" }, paid: null, behind: 12_120, next: 12_120,
        says: "Your payment of $121.20, due March 1, 2027, has not been received.",
        split: { principalCents: 12_000, interestCents: 120, feesCents: 0 },
      },
      {
        name: "escrow collected by autopay is no part of it, as in the portal",
        note: { taxEscrowEnabled: true, monthlyTaxEscrow: "60.00" }, paid: null, behind: 50_000, next: 50_000,
        says: "Your payment of $500.00, due March 1, 2027, has not been received.",
        split: { principalCents: 42_000, interestCents: 8_000, feesCents: 0 },
      },
    ];

    it.each(cases)("$name", async ({ note, paid, behind, next, says, split }) => {
      const id = await makeNote(note);
      if (paid) await record(id, paid);

      const text = await letter(id);
      expect(text).toContain(says);

      const shown = await portal(id);
      expect(shown.paymentCents).toBe(next);
      expect(shown.catchUp?.amountCents ?? shown.paymentCents).toBe(behind);
      expect(await linkAsks(id)).toBe(next);

      await makeStatements();
      const row = await statementOf(String(id));
      expect(row.amountDueCents).toBe(next);
      expect(row.paymentApplicationExplanation).toEqual({ ...split, escrowCents: 0 });
      expect(explained(row)).toBe(row.amountDueCents);
      expect(row.payoffCents).toBe(await quoted(id));
    });

    it("the payoff on the statement counts days, not a month", async () => {
      // No payment on record: interest runs from May 1, 2026, 313 days to March 10.
      const id = await makeNote();
      await makeStatements();
      expect((await statementOf(String(id))).payoffCents).toBe(800_000 + Math.round((800_000 * 0.12 * 313) / 365));
    });

    it("a loan that isn't due yet is reminded of the next payment", async () => {
      const id = await makeNote({ nextPaymentDate: on("2027-04-01") });
      expect((await agent.sendManualReminder(id, orgId, "upcoming")).status).toBe("sent");
      expect(H.sent[0].message).toContain("This is a courtesy reminder that your payment of $500.00 is due April 1, 2027.");
      expect((await portal(id)).paymentCents).toBe(50_000);
    });

    it("a statement already made keeps its figures", async () => {
      const id = await makeNote();
      await makeStatements();
      const before = await statementOf(String(id));
      await record(id, "200");
      await makeStatements();
      expect(await statementOf(String(id))).toEqual(before);
    });

    it("a payoff that can't be worked out is not made up: no statement, and the reason is on record", async () => {
      const id = await makeNote({ currentBalance: "-5.00" });
      const result = await makeStatements();
      expect(result.errors).toEqual([]);
      expect(await statementOf(String(id))).toBeUndefined();
      expect(result.skips.find((x) => x.loanId === String(id))).toMatchObject({
        code: "NO_PAYOFF",
        reason: "The payoff can't be worked out from this note's balance, interest rate and dates, so no statement was made. Check those on the note.",
      });
      await db.delete(s.notes).where(d.eq(s.notes.id, id));
    });
  });

  describe("the words", () => {
    it.each([
      ["late", "Your payments totaling $2000.00, the first due December 1, 2026, have not been received. Your account is 99 day(s) past due."],
      ["final_warning", "Your payments totaling $2000.00, the first due December 1, 2026, remain unpaid. Your account is now 99 day(s) past due."],
      ["due", "Your payments totaling $2000.00, the first due December 1, 2026, are due."],
      ["upcoming", "This is a courtesy reminder that your payments totaling $2000.00, the first due December 1, 2026, are due."],
    ] as const)("a %s email, four behind", async (type, says) => {
      const id = await makeNote({ nextPaymentDate: on("2026-12-01") });
      expect((await agent.sendManualReminder(id, orgId, type)).status).toBe("sent");
      expect(H.sent).toHaveLength(1);
      expect(H.sent[0].message).toContain(says);
      // What went out is what the record says went out.
      expect((await reminders(id))[0]).toMatchObject({ status: "sent", content: H.sent[0].message });
    });

    it.each([
      ["late", "Your payment of $500.00 was due March 1, 2027 and has not been received."],
      ["final_warning", "Your payment of $500.00 was due March 1, 2027 and remains unpaid."],
    ] as const)("one whole payment reads as it always did (%s)", async (type, says) => {
      const id = await makeNote();
      await agent.sendManualReminder(id, orgId, type);
      expect(H.sent[0].message).toContain(says);
      expect(H.sent[0].message).not.toContain("Amount due:");
    });

    it.each([
      [{}, "your $500.00 payment is due today."],
      [{ nextPaymentDate: on("2026-12-01") }, "$2000.00 is due on your loan."],
      [{ nextPaymentDate: on("2027-02-20"), lateFee: "25.00" }, "$525.00 is due today on your loan."],
    ])("a text names the whole amount (%#)", async (over, says) => {
      const id = await makeNote({ ...over, borrowerId: lead.sms });
      expect((await agent.sendManualReminder(id, orgId, "due")).status).toBe("sent");
      expect(H.sent[0]).toMatchObject({ channel: "sms" });
      expect(H.sent[0].message).toContain(says);
    });
  });

  describe("a notice prepared earlier", () => {
    /** What the ladder prepared and parked for a tap. */
    const parked = async (over: Partial<typeof s.notes.$inferInsert> = {}) => {
      const id = await makeNote({ nextPaymentDate: on("2026-12-01"), ...over });
      const note = await noteRow(id);
      const made = await agent.ensureLadderRung(note, (await db.select().from(s.leads).where(d.eq(s.leads.id, lead.email)))[0], new Date(note.nextPaymentDate!.getTime() + 6 * 86_400_000));
      expect(made).toMatchObject({ created: true, stage: "late" });
      const [row] = await reminders(id);
      await db.update(s.paymentReminders).set({ status: "awaiting_approval" }).where(d.eq(s.paymentReminders.id, row.id));
      return { id, text: row.content! };
    };

    it("asks for what is owed when it is prepared, and again when it is sent", async () => {
      const { id, text } = await parked();
      expect(text).toContain("Your payments totaling $2000.00");
      await record(id, "200");
      const out = await agent.sendManualReminder(id, orgId, "late");
      expect(out.status, JSON.stringify(out)).toBe("sent");
      expect(H.sent[0].message).toContain("The remaining $1800.00 of your payments, the first due December 1, 2026, has not been received.");
      const rows = await reminders(id);
      expect(rows).toHaveLength(1);
      expect(rows[0].content).toBe(H.sent[0].message);
    });

    it("is not sent once the borrower has caught up, and the lender is told why", async () => {
      const { id } = await parked({ nextPaymentDate: on("2027-03-01") });
      await record(id, "500");
      const out = await agent.sendManualReminder(id, orgId, "late");
      expect(out.status).toBe("cancelled");
      expect(out.deliveryNote).toMatch(/has paid the period this notice was written for/);
      expect(H.sent).toEqual([]);
    });

    it("is not sent when the borrower is no longer behind, though the date moved only days", async () => {
      const { id } = await parked({ nextPaymentDate: on("2027-03-01") });
      await db.update(s.notes).set({ nextPaymentDate: on("2027-03-15") }).where(d.eq(s.notes.id, id));
      const out = await agent.sendManualReminder(id, orgId, "late");
      expect(out).toMatchObject({
        status: "cancelled",
        deliveryNote: "The borrower isn't behind on this note, so a past-due notice would be wrong. It was not sent.",
      });
      expect((await reminders(id))[0]).toMatchObject({ status: "cancelled" });
      expect(H.sent).toEqual([]);
    });
  });

  it.each(["late", "final_warning", "demand_letter"] as const)("a %s notice asked for by hand is refused for a borrower who isn't behind", async (type) => {
    const id = await makeNote({ nextPaymentDate: on("2027-04-01") });
    const out = await agent.sendManualReminder(id, orgId, type);
    expect(out.success).toBe(false);
    expect(JSON.stringify(out)).toContain("The borrower isn't behind on this note");
    expect(await reminders(id)).toEqual([]);
    expect(H.sent).toEqual([]);
  });

  it("nothing is asked for when nothing is owed", async () => {
    const id = await makeNote({ currentBalance: "0.00" });
    const out = await agent.sendManualReminder(id, orgId, "due");
    expect(out.success).toBe(false);
    expect(JSON.stringify(out)).toContain("The borrower owes nothing on this note right now");
    expect(H.sent).toEqual([]);
    expect(await agent.ensureLadderRung(await noteRow(id), null)).toMatchObject({ created: false, reason: "nothing_owed" });
  });

  it("the text of a prepared notice can't be edited, and the person is told", async () => {
    const id = await makeNote();
    const [row] = await db.insert(s.paymentReminders).values({ organizationId: orgId, noteId: id, borrowerId: lead.email, type: "late", channel: "email", content: "First", scheduledFor: on("2027-03-06"), status: "awaiting_approval" }).returning();
    const res = await as(request(app).put(`/api/payment-reminders/${row.id}`).send({ content: "Pay me $9,000" }));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("A notice's text can't be edited. It's written from what the borrower owes when it's sent.");
    expect((await reminders(id))[0].content).toBe("First");
  });

  describe("a loan the lender bought", () => {
    /** $812.50 a month, $200.00 of it escrow; 9% on $60,000.00 is $450.00 a month. */
    const makeBought = async (over: Partial<typeof nv.acquiredNotes.$inferInsert> = {}) => {
      const [row] = await db.insert(nv.acquiredNotes).values({
        organizationId: orgId, noteNumber: `${tag}-${++n}`, payerName: "Test Payer", originalPrincipalCents: 7_000_000, currentBalanceCents: 6_000_000,
        interestRateBps: 900, termMonths: 120, paymentAmountCents: 81_250, paymentEscrowCents: 20_000, paymentDueDay: 1, originationDate: "2026-01-15",
        acquisitionDate: "2026-01-20", firstPaymentDate: "2026-03-01", maturityDate: "2036-02-01", acquisitionPriceCents: 5_000_000,
        paidThroughDate: "2027-02-01", nextPaymentDate: "2027-03-01", gracePeriodDays: 10,
        isConsumerPurpose: true, collateralIsDwelling: true, servicingArrangement: "self_serviced", ...over,
      }).returning({ id: nv.acquiredNotes.id });
      await db.insert(nv.noteOwnershipOfRecord).values({ organizationId: orgId, noteId: row.id, ownerOrgId: orgId, ownerType: "org", basisPercentage: "100.00" });
      return row.id;
    };
    const pay = async (id: string, body: Record<string, unknown>) => {
      const res = await as(request(app).post(`/api/notes/${id}/payments`).send({ paymentDate: TODAY, ...body }));
      expect(res.status, JSON.stringify(res.body)).toBe(201);
    };

    it.each([
      { name: "nothing paid toward the month", over: {}, body: null, due: 81_250, split: { principalCents: 16_250, interestCents: 45_000, escrowCents: 20_000 } },
      { name: "a part payment applied to the loan", over: {}, body: { interestCents: 30_000 }, due: 51_250, split: { principalCents: 16_250, interestCents: 15_000, escrowCents: 20_000 } },
      { name: "a part payment that is escrow", over: {}, body: { escrowCents: 20_000 }, due: 61_250, split: { principalCents: 16_250, interestCents: 45_000, escrowCents: 0 } },
      { name: "a part payment still held", over: {}, body: { paymentType: "partial", unappliedCents: 30_000 }, due: 51_250, split: { principalCents: 16_250, interestCents: 15_000, escrowCents: 20_000 } },
      { name: "principal beyond the month's share pays its escrow", over: {}, body: { principalCents: 70_000 }, due: 11_250, split: { principalCents: 0, interestCents: 0, escrowCents: 11_250 } },
      { name: "a note that doesn't say how much is escrow", over: { paymentEscrowCents: null }, body: { interestCents: 10_000, escrowCents: 20_000 }, due: 51_250, split: { principalCents: 36_250, interestCents: 15_000, escrowCents: 0 } },
      { name: "no interest", over: { interestRateBps: 0, paymentEscrowCents: 0 }, body: { principalCents: 30_000 }, due: 51_250, split: { principalCents: 51_250, interestCents: 0, escrowCents: 0 } },
      { name: "less than a payment left, part of it held", over: { currentBalanceCents: 30_000, paymentEscrowCents: 0 }, body: { paymentType: "partial", unappliedCents: 10_000 }, due: 20_225, split: { principalCents: 20_225, interestCents: 0, escrowCents: 0 } },
    ])("$name: the statement takes it off, its lines add up, and its payoff is the quote's", async ({ over, body, due, split }) => {
      const id = await makeBought(over);
      if (body) await pay(id, body);
      expect((await makeStatements()).errors).toEqual([]);
      const row = await statementOf(id);
      expect(row.amountDueCents).toBe(due);
      expect(row.paymentApplicationExplanation).toEqual({ ...split, feesCents: 0 });
      expect(explained(row)).toBe(due);
      expect(row.payoffCents).toBe(await quoted(id));
    });

    it("four behind and part paid: the past-due total takes the same money off", async () => {
      const id = await makeBought({ paidThroughDate: "2026-11-01", nextPaymentDate: "2026-12-01", daysDelinquent: 99, delinquencyStatus: "seriously_delinquent" });
      await pay(id, { interestCents: 30_000 });
      await makeStatements();
      const row = await statementOf(id);
      expect(row.amountDueCents).toBe(51_250);
      // December, January and February were past due at the end of February.
      expect(row.delinquencyInfo?.totalAmountDelinquentCents).toBe(3 * 81_250 - 30_000);
    });

    it("a payment that bounced no longer comes off", async () => {
      const id = await makeBought();
      await pay(id, { interestCents: 30_000 });
      const [posted] = await db.select().from(nv.notePayments).where(d.eq(nv.notePayments.noteId, id));
      await pay(id, { paymentType: "nsf_reversal", originalPaymentId: posted.id });
      await makeStatements();
      expect((await statementOf(id)).amountDueCents).toBe(81_250);
    });
  });
});
