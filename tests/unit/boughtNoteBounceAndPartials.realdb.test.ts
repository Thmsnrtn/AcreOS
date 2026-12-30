/**
 * A bought note's clock after a bounced payment, and after part payments
 * (hunt 3, N1 and N2). Real route, real database.
 *
 * Before: a bounced payment put the balance back but left the month reading as
 * paid (a bounced payoff left the note "paid off" with its whole balance owed),
 * a part payment plus its top-up never counted as a month, and "Apply held
 * funds" took principal that had nothing to do with the amount drawn.
 *
 * The note in every case: $812.50 due the 1st, 10 days' grace, paid through
 * Oct 1 2026, three on-time payments in a row. The day is set per case.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("boughtNoteBounceAndPartials.realdb.test.ts");

const emitted = vi.hoisted(() => [] as Array<{ event: string; data: Record<string, unknown> }>);
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/workflow-engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/workflow-engine")>()),
  emitPaymentEvent: (event: string, _org: number, _id: number, data: Record<string, unknown>) => void emitted.push({ event, data }),
}));
const paidOff = vi.hoisted(() => [] as unknown[]);
vi.mock("../../server/services/teamNotices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/teamNotices")>()),
  tellTeamNotePaidOff: async (n: { noteId: unknown }) => void paidOff.push(n.noteId),
}));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: any, _res: any, next: any) => {
    if (!req.header("x-test-no-user")) req.user = { id: "test-operator" };
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>()),
  getOrCreateOrg: (req: any, _res: any, next: any) => {
    req.organization = { id: Number(req.header("x-test-org-id")) };
    next();
  },
}));
vi.mock("../../server/middleware/roleGuard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/roleGuard")>()),
  requireRole: () => (_req: any, _res: any, next: any) => next(),
}));

import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { acquiredNotes, noteFieldObservations, noteOwnershipOfRecord, notePayments, organizations } from "@shared/schema";
import { paymentApplications, periodicStatements } from "@shared/schema/reg-z";
import { clock, setSimulatedClockOffset } from "../../server/utils/clock";

const tag = `bounce-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const MONTH = 81_250;
const BALANCE = 6_000_000;
let orgId = 0;
let app: express.Express;
let db: typeof import("../../server/db").db;
let seq = 0;

const setDay = (day: string) => setSimulatedClockOffset(Date.parse(`${day}T15:00:00Z`) - Date.now());

const NOTE = {
  originalPrincipalCents: 7_000_000,
  currentBalanceCents: BALANCE,
  interestRateBps: 900,
  termMonths: 120,
  paymentAmountCents: MONTH,
  paymentDueDay: 1,
  originationDate: "2026-01-15",
  acquisitionDate: "2026-01-20",
  firstPaymentDate: "2026-03-01",
  maturityDate: "2036-02-01",
  acquisitionPriceCents: 5_000_000,
  payerName: "Test Payer",
  paidThroughDate: "2026-10-01" as string | null,
  nextPaymentDate: "2026-11-01" as string | null,
  gracePeriodDays: 10,
  consecutiveOnTimePayments: 3,
};

/** `imported` records the paid-through the way the tape import does: in the note's own transaction. */
async function makeNote(over: Partial<typeof acquiredNotes.$inferInsert> = {}, imported?: { paidThroughDate: string }): Promise<string> {
  return db.transaction(async (tx) => {
    const [n] = await tx
      .insert(acquiredNotes)
      .values({ ...NOTE, ...over, organizationId: orgId, noteNumber: `${tag}-${++seq}` })
      .returning({ id: acquiredNotes.id });
    if (imported) await tx.insert(noteFieldObservations).values(observation(n.id, "paidThroughDate", imported.paidThroughDate, "note_tape"));
    return n.id;
  });
}
const observation = (noteId: string, field: string, value: unknown, source: "note_tape" | "edit") => ({
  organizationId: orgId,
  noteId,
  field,
  kind: "value" as const,
  value,
  source,
  sourceRef: {},
  confidence: "high" as const,
  confidenceBasis: "test",
  decayClass: "months",
  recordedBy: "test",
});

/** A row from before postings were recorded: the ledger entry and nothing beside it. */
async function oldPayment(noteId: string, paymentDate: string, principalCents: number, paymentType = "regular"): Promise<string> {
  const [p] = await db.insert(notePayments).values({ noteId, organizationId: orgId, paymentDate, principalCents, paymentType }).returning();
  return p.id;
}

const post = (noteId: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  request(app)
    .post(`/api/notes/${noteId}/payments`)
    .set({ "x-test-org-id": String(orgId), ...headers })
    .send({ paymentDate: clock.now().toISOString().slice(0, 10), ...body });
async function pay(noteId: string, body: Record<string, unknown>): Promise<string> {
  const res = await post(noteId, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.payment.id;
}
const bounce = (noteId: string, originalPaymentId: string, more: Record<string, unknown> = {}, headers: Record<string, string> = {}) =>
  post(noteId, { paymentType: "nsf_reversal", originalPaymentId, ...more }, headers);

async function state(noteId: string) {
  const [n] = await db.select().from(acquiredNotes).where(and(eq(acquiredNotes.id, noteId), eq(acquiredNotes.organizationId, orgId)));
  return {
    paidThrough: n.paidThroughDate,
    nextDue: n.nextPaymentDate,
    daysLate: n.daysDelinquent,
    status: n.status,
    streak: n.consecutiveOnTimePayments,
    balance: n.currentBalanceCents,
    held: n.unappliedBalanceCents,
  };
}
const START = { paidThrough: "2026-10-01", nextDue: "2026-11-01", daysLate: 0, status: "performing", streak: 3, balance: BALANCE, held: 0 };
const ledgerRows = async (noteId: string) => (await db.select().from(notePayments).where(eq(notePayments.noteId, noteId))).length;

describe.runIf(realDbAvailable)("a bought note after bounced and part payments — real database", () => {
  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    const [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` }).returning();
    orgId = org.id;
    const { registerNoteRoutes } = await import("../../server/routes-notes");
    app = express();
    app.use(express.json());
    registerNoteRoutes(app);
  }, 120_000);
  afterEach(() => {
    setSimulatedClockOffset(0);
    emitted.length = 0;
    paidOff.length = 0;
  });
  afterAll(async () => {
    if (!orgId) return;
    await db.delete(periodicStatements).where(eq(periodicStatements.organizationId, orgId));
    await db.delete(noteOwnershipOfRecord).where(eq(noteOwnershipOfRecord.organizationId, orgId));
    await db.delete(paymentApplications).where(eq(paymentApplications.organizationId, orgId));
    await db.delete(acquiredNotes).where(eq(acquiredNotes.organizationId, orgId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
  }, 60_000);

  describe("one payment", () => {
    it("November is paid, bounces on the 20th, and is due again; the replacement pays it once", async () => {
      const id = await makeNote();
      setDay("2026-11-01");
      const nov = await pay(id, { principalCents: 36_250, interestCents: 45_000 });
      expect(await state(id)).toEqual({ ...START, paidThrough: "2026-11-01", nextDue: "2026-12-01", streak: 4, balance: BALANCE - 36_250 });

      setDay("2026-11-20");
      emitted.length = 0;
      const res = await bounce(id, nov);
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ paidThroughDate: "2026-10-01", nextPaymentDate: "2026-11-01", daysDelinquent: 19, status: "late" });
      expect(await state(id)).toEqual({ ...START, daysLate: 19, status: "late", streak: 0 });
      // The team's notice names the month that is unpaid, not the next one.
      expect(emitted).toHaveLength(1);
      expect(emitted[0]).toMatchObject({ event: "payment.missed", data: { daysLate: 19, periodLabel: expect.stringMatching(/Nov/) } });

      await pay(id, { principalCents: 36_250, interestCents: 45_000 });
      expect(await state(id)).toEqual({ ...START, paidThrough: "2026-11-01", nextDue: "2026-12-01", streak: 0, balance: BALANCE - 36_250 });
    });

    it("bounced and replaced inside the grace days: the on-time run is kept", async () => {
      const id = await makeNote();
      setDay("2026-11-01");
      const nov = await pay(id, { principalCents: MONTH });
      setDay("2026-11-05");
      await bounce(id, nov);
      expect(await state(id)).toMatchObject({ streak: 3, nextDue: "2026-11-01", daysLate: 4 });
      setDay("2026-11-08");
      await pay(id, { principalCents: MONTH });
      expect(await state(id)).toMatchObject({ streak: 4, nextDue: "2026-12-01", daysLate: 0, status: "performing" });
    });

    it("a payment for two months takes both back", async () => {
      const id = await makeNote();
      setDay("2026-11-01");
      const two = await pay(id, { principalCents: 2 * MONTH });
      expect((await state(id)).paidThrough).toBe("2026-12-01");
      setDay("2026-11-20");
      await bounce(id, two);
      expect(await state(id)).toEqual({ ...START, daysLate: 19, status: "late", streak: 0 });
    });

    it("the older of two payments bounces: the later one now pays the earlier month, late", async () => {
      const id = await makeNote();
      setDay("2026-11-01");
      const nov = await pay(id, { principalCents: MONTH });
      setDay("2026-12-01");
      await pay(id, { principalCents: MONTH });
      expect(await state(id)).toMatchObject({ paidThrough: "2026-12-01", streak: 5 });
      setDay("2026-12-03");
      await bounce(id, nov);
      expect(await state(id)).toMatchObject({ paidThrough: "2026-11-01", nextDue: "2026-12-01", daysLate: 2, streak: 0 });
    });

    it("the note's very first payment bounces: nothing is paid, and the first payment is due", async () => {
      const id = await makeNote({ paidThroughDate: null, nextPaymentDate: "2026-03-01", consecutiveOnTimePayments: 0 });
      setDay("2026-03-01");
      const first = await pay(id, { principalCents: MONTH });
      expect((await state(id)).paidThrough).toBe("2026-03-01");
      await bounce(id, first);
      expect(await state(id)).toMatchObject({ paidThrough: null, nextDue: "2026-03-01", daysLate: 0, status: "performing" });
    });

    it("extra principal bounces: the balance comes back and the schedule stays", async () => {
      const id = await makeNote();
      setDay("2026-11-01");
      await pay(id, { principalCents: MONTH });
      const extra = await pay(id, { paymentType: "extra_principal", principalCents: 500_000 });
      const res = await bounce(id, extra);
      expect(res.status).toBe(201);
      expect(await state(id)).toMatchObject({ paidThrough: "2026-11-01", nextDue: "2026-12-01", streak: 4, balance: BALANCE - MONTH });
    });

    it("after a bounce the payoff quote charges interest from the last payment that held", async () => {
      const id = await makeNote();
      setDay("2026-10-01");
      await pay(id, { principalCents: 1_000, interestCents: 1_000 });
      setDay("2026-11-01");
      const nov = await pay(id, { principalCents: 36_250, interestCents: 45_000 });
      const quote = async () =>
        (await request(app).get(`/api/notes/${id}/payoff?date=2026-11-20`).set({ "x-test-org-id": String(orgId) })).body;
      expect(await quote()).toMatchObject({ accrualStart: "2026-11-01" });
      await bounce(id, nov);
      expect(await quote()).toMatchObject({ accrualStart: "2026-10-01", daysAccrued: 50 });
    });
  });

  describe("reversing twice", () => {
    it("a retry with the same key and a second reversal both change nothing", async () => {
      const id = await makeNote();
      setDay("2026-11-01");
      const nov = await pay(id, { principalCents: MONTH });
      setDay("2026-11-20");
      const key = { "idempotency-key": `${tag}-rev` };
      expect((await bounce(id, nov, {}, key)).status).toBe(201);
      const after = await state(id);
      const rows = await ledgerRows(id);

      const retry = await bounce(id, nov, {}, key);
      expect(retry.status).toBe(200);
      expect(retry.body.replayed).toBe(true);
      const again = await bounce(id, nov);
      expect(again.status).toBe(400);
      expect(again.body.message).toMatch(/already been reversed/);
      expect(await state(id)).toEqual(after);
      expect(await ledgerRows(id)).toBe(rows);
    });

    it("the ledger entry, the balance and the schedule are one write: a failure leaves none of them", async () => {
      const id = await makeNote();
      setDay("2026-11-01");
      const nov = await pay(id, { principalCents: MONTH });
      const before = await state(id);
      const rows = await ledgerRows(id);
      // No signed-in user: the last record of the write refuses, after the ledger insert.
      expect((await bounce(id, nov, {}, { "x-test-no-user": "1" })).status).toBeGreaterThanOrEqual(400);
      expect(await state(id)).toEqual(before);
      expect(await ledgerRows(id)).toBe(rows);
    });
  });

  describe("part payments", () => {
    it("partial, then its bounce: nothing was paid and nothing moves", async () => {
      const id = await makeNote();
      setDay("2026-11-01");
      const partial = await pay(id, { paymentType: "partial", unappliedCents: 40_000 });
      expect(await state(id)).toEqual({ ...START, held: 40_000 });
      setDay("2026-11-05");
      await bounce(id, partial);
      expect(await state(id)).toEqual({ ...START, daysLate: 4, status: "late" });
    });

    it("partial, regular top-up, apply held funds: one month paid; the next exact payment pays one more", async () => {
      const id = await makeNote();
      setDay("2026-11-01");
      await pay(id, { paymentType: "partial", unappliedCents: 40_000 });
      setDay("2026-11-05");
      await pay(id, { principalCents: 41_250 });
      expect(await state(id)).toMatchObject({ paidThrough: "2026-10-01", streak: 3 });
      await pay(id, { paymentType: "unapplied_apply", unappliedCents: -40_000, principalCents: 40_000 });
      expect(await state(id)).toEqual({ ...START, paidThrough: "2026-11-01", nextDue: "2026-12-01", streak: 4, balance: BALANCE - MONTH });
      await pay(id, { principalCents: MONTH });
      expect((await state(id)).paidThrough).toBe("2026-12-01");
    });

    it("escrow in the next full payment does not turn a waiting part payment into a second month", async () => {
      const id = await makeNote();
      setDay("2026-11-01");
      await pay(id, { principalCents: 70_000 });
      setDay("2026-11-05");
      const full = await pay(id, { principalCents: MONTH, escrowCents: 20_000 });
      expect(await state(id)).toMatchObject({ paidThrough: "2026-11-01", nextDue: "2026-12-01", balance: BALANCE - 70_000 - MONTH });
      await bounce(id, full);
      expect(await state(id)).toMatchObject({ paidThrough: "2026-10-01", nextDue: "2026-11-01", balance: BALANCE - 70_000 });
      await pay(id, { principalCents: 11_250 });
      expect((await state(id)).paidThrough).toBe("2026-11-01");
    });

    it("nor does escrow that came with the part payment", async () => {
      const id = await makeNote();
      setDay("2026-11-01");
      await pay(id, { principalCents: 70_000, escrowCents: 10_000 });
      setDay("2026-11-05");
      await pay(id, { principalCents: MONTH + 1_250 });
      expect((await state(id)).paidThrough).toBe("2026-11-01");
    });

    it("three partials applied in one entry: one month paid", async () => {
      const id = await makeNote();
      setDay("2026-11-01");
      for (const c of [30_000, 30_000, 21_250]) await pay(id, { paymentType: "partial", unappliedCents: c });
      expect((await state(id)).paidThrough).toBe("2026-10-01");
      await pay(id, { paymentType: "unapplied_apply", unappliedCents: -MONTH, principalCents: 36_250, interestCents: 45_000 });
      expect(await state(id)).toEqual({ ...START, paidThrough: "2026-11-01", nextDue: "2026-12-01", streak: 4, balance: BALANCE - 36_250 });
    });

    it("the top-up bounces: the month is due again, and a new top-up pays it", async () => {
      const id = await makeNote();
      setDay("2026-11-01");
      await pay(id, { paymentType: "partial", unappliedCents: 40_000 });
      const topUp = await pay(id, { principalCents: 41_250 });
      await pay(id, { paymentType: "unapplied_apply", unappliedCents: -40_000, principalCents: 40_000 });
      expect((await state(id)).paidThrough).toBe("2026-11-01");

      setDay("2026-11-20");
      await bounce(id, topUp);
      expect(await state(id)).toEqual({ ...START, daysLate: 19, status: "late", streak: 0, balance: BALANCE - 40_000 });

      await pay(id, { principalCents: 41_250 });
      expect(await state(id)).toMatchObject({ paidThrough: "2026-11-01", nextDue: "2026-12-01", daysLate: 0, status: "performing" });
    });

    it.each([
      ["the first one first", [0, 1]],
      ["the second one first", [1, 0]],
    ])("both halves of a month bounce, %s: the note is back where it started, not a month behind", async (_what, order) => {
      const id = await makeNote();
      setDay("2026-11-01");
      const halves = [await pay(id, { principalCents: 50_000 }), await pay(id, { principalCents: 50_000 })];
      expect(await state(id)).toMatchObject({ paidThrough: "2026-11-01", nextDue: "2026-12-01", streak: 4 });
      setDay("2026-11-05");
      expect((await bounce(id, halves[order[0]])).status).toBe(201);
      expect((await bounce(id, halves[order[1]])).status).toBe(201);
      expect(await state(id)).toEqual({ ...START, daysLate: 4, status: "late" });
      await pay(id, { principalCents: MONTH });
      expect(await state(id)).toMatchObject({ paidThrough: "2026-11-01", nextDue: "2026-12-01", daysLate: 0, status: "performing", streak: 4 });
    });

    it("the borrower's statement takes back all that was received, also what was only being held", async () => {
      const { generateStatementsForCycle } = await import("../../server/services/periodicStatements");
      const id = await makeNote({ isConsumerPurpose: true, collateralIsDwelling: true, servicingArrangement: "self_serviced" });
      await db.insert(noteOwnershipOfRecord).values({ organizationId: orgId, noteId: id, ownerOrgId: orgId, ownerType: "org", basisPercentage: "100.00" });
      setDay("2026-11-05");
      const held = await pay(id, { paymentType: "partial", unappliedCents: 70_000 });
      const over = await pay(id, { principalCents: MONTH, unappliedCents: 5_000 });
      setDay("2026-11-09");
      for (const paid of [held, over]) expect((await bounce(id, paid)).status).toBe(201);
      setDay("2026-11-30");
      expect((await generateStatementsForCycle(orgId, clock.now())).errors).toEqual([]);
      const [s] = await db.select().from(periodicStatements).where(and(eq(periodicStatements.organizationId, orgId), eq(periodicStatements.loanId, id)));
      expect(s.transactions.map((t) => [t.date, t.label, t.amountCents, t.appliedTo]).sort((a, b) => Number(b[2]) - Number(a[2]))).toEqual([
        ["2026-11-05", "Partial payment (held)", MONTH + 5_000, "suspense"],
        ["2026-11-05", "Partial payment (held)", 70_000, "suspense"],
        // It was only being held, so nothing comes off principal or interest.
        ["2026-11-09", "Payment reversed", -70_000, "suspense"],
        ["2026-11-09", "Payment reversed", -(MONTH + 5_000), "principal/interest"],
      ]);
      expect(s.pastPaymentBreakdown).toMatchObject({ unappliedCents: 0, totalReceivedCents: 0 });
      // Money released from holding came in before, so applying it is not received again.
      setDay("2026-12-01");
      await pay(id, { paymentType: "partial", unappliedCents: MONTH });
      await pay(id, { paymentType: "unapplied_apply", unappliedCents: -MONTH, principalCents: MONTH });
      setDay("2026-12-31");
      expect((await generateStatementsForCycle(orgId, clock.now())).errors).toEqual([]);
      const [december] = await db.select().from(periodicStatements).where(and(
        eq(periodicStatements.organizationId, orgId), eq(periodicStatements.loanId, id), eq(periodicStatements.cycleEnd, "2026-12-31"),
      ));
      expect(december.pastPaymentBreakdown).toMatchObject({ principalCents: MONTH, unappliedCents: 0, totalReceivedCents: MONTH });
      expect(december.transactions.map((t) => [t.label, t.amountCents, t.appliedTo]).sort()).toEqual([
        ["Held money applied", MONTH, "principal/interest"],
        ["Partial payment (held)", MONTH, "suspense"],
      ]);
    });

    it("a part payment past the grace days still ends the on-time run", async () => {
      const id = await makeNote();
      setDay("2026-11-20");
      await pay(id, { paymentType: "partial", unappliedCents: 40_000 });
      expect((await state(id)).streak).toBe(0);
    });

    it("a part payment recorded before this change counts toward its top-up", async () => {
      const id = await makeNote();
      await oldPayment(id, "2026-11-01", 41_250);
      setDay("2026-11-05");
      await pay(id, { principalCents: 40_000 });
      expect((await state(id)).paidThrough).toBe("2026-11-01");
    });

    it("an old pair that was never counted is left alone, and taking half of it back moves nothing", async () => {
      const id = await makeNote();
      const half = await oldPayment(id, "2026-11-01", 41_250);
      await oldPayment(id, "2026-11-02", 40_000);
      setDay("2026-11-20");
      await pay(id, { principalCents: MONTH });
      expect((await state(id)).paidThrough).toBe("2026-11-01");
      await bounce(id, half);
      expect((await state(id)).paidThrough).toBe("2026-11-01");
    });
  });

  // 2026-12-28: only an entry called "Payoff" closed the note. A last regular
  // payment left it open at $0, and the nightly sweep reported December missed.
  describe("the last payment", () => {
    const CLOSED = { ...START, paidThrough: NOTE.maturityDate, nextDue: null, status: "paid_off", balance: 0 };
    const sweep = async (day: string) => {
      const { runAcquiredNoteAgingSweep } = await import("../../server/jobs/acquiredNoteAging");
      await runAcquiredNoteAgingSweep({ asOf: new Date(`${day}T09:00:00Z`) });
    };

    it("a regular payment that clears the balance closes the note, and nothing is due after it", async () => {
      const id = await makeNote({ currentBalanceCents: 36_250 });
      setDay("2026-11-01");
      const res = await post(id, { principalCents: 36_250, interestCents: 45_000 });
      expect(res.body).toMatchObject({ status: "paid_off", currentBalanceCents: 0, nextPaymentDate: null, daysDelinquent: 0 });
      expect(paidOff).toEqual([id]);
      expect(await state(id)).toEqual({ ...CLOSED, streak: 4 });
      emitted.length = 0;
      await sweep("2027-01-20");
      expect(await state(id)).toEqual({ ...CLOSED, streak: 4 });
    });

    it.each([
      ["extra principal", { paymentType: "extra_principal", principalCents: 40_000 }],
      ["money that was held", { paymentType: "unapplied_apply", principalCents: 40_000, unappliedCents: -40_000 }],
    ])("so does %s", async (_what, body) => {
      const id = await makeNote({ currentBalanceCents: 40_000, unappliedBalanceCents: 40_000 });
      setDay("2026-11-01");
      const last = await pay(id, body);
      expect(await state(id)).toMatchObject({ status: "paid_off", nextDue: null, balance: 0 });
      setDay("2026-11-05");
      await bounce(id, last);
      expect(await state(id)).toEqual({ ...START, daysLate: 4, status: "late", balance: 40_000, held: 40_000 });
    });

    it("it bounces: the note is open again, and that month is due", async () => {
      const id = await makeNote({ currentBalanceCents: 36_250 });
      setDay("2026-11-01");
      const last = await pay(id, { principalCents: 36_250, interestCents: 45_000 });
      setDay("2026-11-20");
      await bounce(id, last);
      expect(await state(id)).toEqual({ ...START, daysLate: 19, status: "late", streak: 0, balance: 36_250 });
    });

    it("the payment before it bounces: the last one still pays a month", async () => {
      const id = await makeNote({ currentBalanceCents: 2 * MONTH });
      setDay("2026-11-01");
      const nov = await pay(id, { principalCents: MONTH });
      setDay("2026-12-01");
      const last = await pay(id, { principalCents: MONTH });
      expect(await state(id)).toEqual({ ...CLOSED, streak: 5 });
      setDay("2026-12-03");
      await bounce(id, nov);
      expect(await state(id)).toMatchObject({ paidThrough: "2026-11-01", nextDue: "2026-12-01", daysLate: 2, status: "late", balance: MONTH });
      await bounce(id, last);
      expect(await state(id)).toMatchObject({ paidThrough: "2026-10-01", nextDue: "2026-11-01", status: "default", balance: 2 * MONTH });
    });

    it("money only held, a payment that leaves a cent, and a sold note close nothing", async () => {
      setDay("2026-11-01");
      const held = await makeNote({ currentBalanceCents: 0 });
      await pay(held, { paymentType: "partial", unappliedCents: 5_000 });
      expect((await state(held)).status).toBe("performing");
      expect(paidOff).toEqual([]);
      const cent = await makeNote({ currentBalanceCents: MONTH + 1 });
      await pay(cent, { principalCents: MONTH });
      expect(await state(cent)).toMatchObject({ status: "performing", balance: 1, nextDue: "2026-12-01" });
      const sold = await makeNote({ currentBalanceCents: MONTH, status: "sold" });
      await pay(sold, { principalCents: MONTH });
      expect(await state(sold)).toMatchObject({ status: "sold", balance: 0 });
    });

    it("a note already sitting at $0 is not chased", async () => {
      const id = await makeNote({ currentBalanceCents: 0, status: "late", daysDelinquent: 12, delinquencyStatus: "early_delinquent" });
      await sweep("2027-01-20");
      expect(await state(id)).toMatchObject({ status: "performing", daysLate: 0, nextDue: null, paidThrough: "2026-10-01" });
    });
  });

  describe("a payoff that bounces", () => {
    it("reopens the note where it stood before the payoff", async () => {
      const id = await makeNote();
      setDay("2026-11-05");
      const payoff = await pay(id, { paymentType: "payoff", principalCents: BALANCE, interestCents: 50_000 });
      expect(await state(id)).toMatchObject({ paidThrough: NOTE.maturityDate, nextDue: null, status: "paid_off", balance: 0 });
      setDay("2026-11-20");
      const res = await bounce(id, payoff);
      expect(res.status).toBe(201);
      expect(await state(id)).toEqual({ ...START, daysLate: 19, status: "late", streak: 0 });
    });

    it("an earlier payment bounces after the payoff, then the payoff does too", async () => {
      const id = await makeNote();
      setDay("2026-11-01");
      const nov = await pay(id, { principalCents: MONTH });
      const payoff = await pay(id, { paymentType: "payoff", principalCents: BALANCE - MONTH });
      setDay("2026-11-05");
      await bounce(id, nov);
      expect(await state(id)).toMatchObject({ paidThrough: "2026-10-01", nextDue: "2026-11-01", status: "late", balance: MONTH });
      await bounce(id, payoff);
      expect(await state(id)).toMatchObject({ paidThrough: "2026-10-01", nextDue: "2026-11-01", status: "late", balance: BALANCE });
    });

    it("a payoff from before this change is rebuilt from the import and the ledger", async () => {
      const id = await makeNote({ status: "paid_off", currentBalanceCents: 0, paidThroughDate: NOTE.maturityDate, nextPaymentDate: null }, { paidThroughDate: "2026-08-01" });
      // A tape read later that names this note changed nothing on it, so its payment amount says nothing here.
      await db.insert(noteFieldObservations).values(observation(id, "paymentAmount", 20_000, "note_tape"));
      await oldPayment(id, "2026-09-01", MONTH);
      await oldPayment(id, "2026-10-01", 41_250);
      await oldPayment(id, "2026-10-03", 40_000);
      const payoff = await oldPayment(id, "2026-10-20", BALANCE, "payoff");
      setDay("2026-11-05");
      expect((await bounce(id, payoff)).status).toBe(201);
      expect(await state(id)).toMatchObject({ paidThrough: "2026-10-01", nextDue: "2026-11-01", daysLate: 4, status: "late", balance: BALANCE });
    });

    it("when the records can't say, it asks for the date instead of guessing", async () => {
      const id = await makeNote({ status: "paid_off", currentBalanceCents: 0, paidThroughDate: NOTE.maturityDate, nextPaymentDate: null });
      await oldPayment(id, "2026-10-01", 70_000);
      const payoff = await oldPayment(id, "2026-10-20", BALANCE, "payoff");
      // The scheduled payment was edited later; what it was before is on no record.
      await db.insert(noteFieldObservations).values(observation(id, "paymentAmount", MONTH, "edit"));
      const rows = await ledgerRows(id);
      setDay("2026-11-05");
      const asked = await bounce(id, payoff);
      expect(asked.status).toBe(400);
      expect(asked.body.details).toEqual({ needs: "paidThroughDate" });
      expect(asked.body.message).toMatch(/records don't show what it was paid through/);
      expect((await bounce(id, payoff, { paidThroughDate: "2026-02-31" })).status).toBe(422);
      const tooLate = await bounce(id, payoff, { paidThroughDate: "2036-02-02" });
      expect(tooLate.status).toBe(400);
      expect(tooLate.body.details).toEqual({ needs: "paidThroughDate" });
      expect(await ledgerRows(id)).toBe(rows);
      expect((await state(id)).status).toBe("paid_off");

      expect((await bounce(id, payoff, { paidThroughDate: "2026-10-01" })).status).toBe(201);
      expect(await state(id)).toMatchObject({ paidThrough: "2026-10-01", nextDue: "2026-11-01", daysLate: 4, status: "late" });
    });
  });

  describe("apply held funds", () => {
    it.each([
      ["more than is drawn", { unappliedCents: -40_000, principalCents: 400_000 }],
      ["less than is drawn", { unappliedCents: -40_000, principalCents: 30_000 }],
      ["a negative amount hidden in the total", { unappliedCents: -40_000, principalCents: 90_000, interestCents: -50_000 }],
    ])("refuses %s", async (_name, body) => {
      const id = await makeNote();
      setDay("2026-11-01");
      await pay(id, { paymentType: "partial", unappliedCents: 40_000 });
      const res = await post(id, { paymentType: "unapplied_apply", ...body });
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/must add up to what you draw from held funds\. You are drawing \$400\.00/);
      expect(await state(id)).toEqual({ ...START, held: 40_000 });
      expect(await ledgerRows(id)).toBe(1);
    });
  });
});
