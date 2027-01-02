/**
 * The escrow inside a bought note's payment, and taking back "Apply held
 * funds" (2026-12-28). Real routes, real database.
 *
 * Before: the note's payment was one figure and nothing said how much of it is
 * escrow, so a payment that finished November and paid December counted as one
 * month. And an "Apply held funds" entry could not be taken back, so a part
 * payment that bounced after its money was applied could not be recorded.
 *
 * The note in every case: $812.50 due the 1st, 10 days' grace, paid through
 * Oct 1 2026. Where its escrow is stated, it is $200.00 of that.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("boughtNoteEscrowInPayment.realdb.test.ts");

const emitted = vi.hoisted(() => [] as Array<{ event: string; data: Record<string, unknown> }>);
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/workflow-engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/workflow-engine")>()),
  emitPaymentEvent: (event: string, _org: number, _id: number, data: Record<string, unknown>) => void emitted.push({ event, data }),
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
import { and, asc, eq } from "drizzle-orm";
import { acquiredNotes, noteAcquisitions, noteFieldObservations, noteOwnershipOfRecord, notePayments, organizations } from "@shared/schema";
import { paymentApplications, periodicStatements } from "@shared/schema/reg-z";
import { clock, setSimulatedClockOffset } from "../../server/utils/clock";

const tag = `escrow-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const MONTH = 81_250;
const ESCROW = 20_000;
const BALANCE = 6_000_000;
let orgId = 0;
let app: express.Express;
let db: typeof import("../../server/db").db;
let seq = 0;

const setDay = (day: string) => setSimulatedClockOffset(Date.parse(`${day}T15:00:00Z`) - Date.now());

const TERMS = {
  payerName: "Test Payer",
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
};

async function makeNote(over: Partial<typeof acquiredNotes.$inferInsert> = {}): Promise<string> {
  const [n] = await db
    .insert(acquiredNotes)
    .values({ ...TERMS, paidThroughDate: "2026-10-01", nextPaymentDate: "2026-11-01", gracePeriodDays: 10, consecutiveOnTimePayments: 3, ...over, organizationId: orgId, noteNumber: `${tag}-${++seq}` })
    .returning({ id: acquiredNotes.id });
  return n.id;
}

const send = (method: "get" | "post" | "patch", path: string, body?: Record<string, unknown>, headers: Record<string, string> = {}) =>
  request(app)[method](path).set({ "x-test-org-id": String(orgId), ...headers }).send(body);
const post = (noteId: string, body: Record<string, unknown>, headers: Record<string, string> = {}) =>
  send("post", `/api/notes/${noteId}/payments`, { paymentDate: clock.now().toISOString().slice(0, 10), ...body }, headers);
async function pay(noteId: string, body: Record<string, unknown>): Promise<string> {
  const res = await post(noteId, body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.payment.id;
}
const reverse = (noteId: string, originalPaymentId: string, headers: Record<string, string> = {}) =>
  post(noteId, { paymentType: "nsf_reversal", originalPaymentId }, headers);

const noteRow = async (noteId: string) =>
  (await db.select().from(acquiredNotes).where(and(eq(acquiredNotes.id, noteId), eq(acquiredNotes.organizationId, orgId))))[0];
const noteNumbered = async (suffix: string) =>
  (await db.select().from(acquiredNotes).where(and(eq(acquiredNotes.noteNumber, `${tag}-${suffix}`), eq(acquiredNotes.organizationId, orgId))))[0];
async function state(noteId: string) {
  const n = await noteRow(noteId);
  return {
    paidThrough: n.paidThroughDate,
    nextDue: n.nextPaymentDate,
    daysLate: n.daysDelinquent,
    status: n.status,
    balance: n.currentBalanceCents,
    held: n.unappliedBalanceCents,
  };
}
const ledger = (noteId: string) => db.select().from(notePayments).where(eq(notePayments.noteId, noteId)).orderBy(asc(notePayments.createdAt));

/** What the history says this entry did to the schedule. */
async function postingOf(noteId: string, paymentId: string) {
  const rows = await db.select().from(noteFieldObservations).where(and(eq(noteFieldObservations.noteId, noteId), eq(noteFieldObservations.field, "payment.schedule")));
  return rows.map((r) => r.value as Record<string, unknown>).find((v) => v.paymentId === paymentId);
}

describe.runIf(realDbAvailable)("the escrow in a bought note's payment — real database", () => {
  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    const [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` }).returning();
    orgId = org.id;
    const { registerNoteRoutes } = await import("../../server/routes-notes");
    const { registerNoteAcquisitionRoutes } = await import("../../server/routes-note-acquisitions");
    app = express();
    app.use(express.json());
    registerNoteRoutes(app);
    registerNoteAcquisitionRoutes(app);
  }, 120_000);
  afterEach(() => {
    setSimulatedClockOffset(0);
    emitted.length = 0;
  });
  afterAll(async () => {
    if (!orgId) return;
    await db.delete(periodicStatements).where(eq(periodicStatements.organizationId, orgId));
    await db.delete(noteOwnershipOfRecord).where(eq(noteOwnershipOfRecord.organizationId, orgId));
    await db.delete(paymentApplications).where(eq(paymentApplications.organizationId, orgId));
    await db.delete(noteAcquisitions).where(eq(noteAcquisitions.organizationId, orgId));
    await db.delete(acquiredNotes).where(eq(acquiredNotes.organizationId, orgId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
  }, 60_000);

  describe("saying how much of the payment is escrow", () => {
    it("is stored when a note is added, and left unstated when nobody says", async () => {
      const said = await send("post", "/api/notes/acquired", { ...TERMS, noteNumber: `${tag}-said`, paymentEscrowCents: ESCROW });
      expect(said.status, JSON.stringify(said.body)).toBe(201);
      expect((await send("post", "/api/notes/acquired", { ...TERMS, noteNumber: `${tag}-silent` })).status).toBe(201);
      expect((await noteNumbered("said")).paymentEscrowCents).toBe(ESCROW);
      expect((await noteNumbered("silent")).paymentEscrowCents).toBeNull();
    });

    it("can be corrected and taken back to 'not stated', with who changed it on record", async () => {
      const id = await makeNote();
      for (const paymentEscrowCents of [ESCROW, 0, null]) {
        expect((await send("patch", `/api/notes/${id}`, { paymentEscrowCents })).status).toBe(200);
        expect((await noteRow(id)).paymentEscrowCents).toBe(paymentEscrowCents);
      }
      // An edit that doesn't mention it leaves it alone.
      await send("patch", `/api/notes/${id}`, { paymentEscrowCents: ESCROW });
      await send("patch", `/api/notes/${id}`, { payerName: "New Name" });
      expect((await noteRow(id)).paymentEscrowCents).toBe(ESCROW);
      const history = await db.select().from(noteFieldObservations).where(and(eq(noteFieldObservations.noteId, id), eq(noteFieldObservations.field, "paymentEscrow")));
      expect(history.map((h) => [h.value, h.source, h.recordedBy])).toContainEqual([ESCROW, "edit", "test-operator"]);
    });

    it("can't be more than the payment, whichever of the two is being changed", async () => {
      const id = await makeNote({ paymentEscrowCents: ESCROW });
      for (const body of [{ paymentEscrowCents: MONTH + 1 }, { paymentAmountCents: ESCROW - 1 }, { paymentAmountCents: 100, paymentEscrowCents: 101 }]) {
        const res = await send("patch", `/api/notes/${id}`, body);
        expect(res.status).toBe(422);
        expect(res.body.message).toBe("The escrow in the payment can't be more than the monthly payment. Nothing was changed.");
      }
      expect(await noteRow(id)).toMatchObject({ paymentAmountCents: MONTH, paymentEscrowCents: ESCROW });
      const added = await send("post", "/api/notes/acquired", { ...TERMS, noteNumber: `${tag}-over`, paymentEscrowCents: MONTH + 1 });
      expect(added.status).toBe(422);
      expect(added.body.message).toBe("The escrow in the payment can't be more than the monthly payment. Nothing was saved.");
      expect((await send("patch", `/api/notes/${id}`, { paymentAmountCents: 100, paymentEscrowCents: 100 })).status).toBe(200);
    });

    it("moves onto the book with a note bought through the pipeline", async () => {
      const made = await send("post", "/api/note-acquisitions", { payerName: "Pipeline Payer", stage: "accepted" });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const promote = (paymentEscrowCents: number) =>
        send("post", `/api/note-acquisitions/${made.body.acquisition.id}/promote`, { ...TERMS, noteNumber: `${tag}-bought`, paymentEscrowCents });
      const over = await promote(MONTH + 1);
      expect(over.status).toBe(422);
      expect(over.body.message).toBe("The escrow in the payment can't be more than the monthly payment. Nothing was saved.");
      const res = await promote(ESCROW);
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect((await noteNumbered("bought")).paymentEscrowCents).toBe(ESCROW);
    });
  });

  describe("counting months", () => {
    /** $700.00 on the 5th, then $925.00 on the 20th: exactly November and December. */
    const twoMonthsInTwoPayments = async (id: string) => {
      setDay("2026-11-05");
      await pay(id, { principalCents: 50_000, escrowCents: ESCROW });
      setDay("2026-11-20");
      await pay(id, { principalCents: 72_500, escrowCents: ESCROW });
      return state(id);
    };

    it("a payment that finishes one month and pays the next counts both", async () => {
      expect(await twoMonthsInTwoPayments(await makeNote({ paymentEscrowCents: ESCROW }))).toMatchObject({ paidThrough: "2026-12-01", nextDue: "2027-01-01" });
    });

    it("on a note that doesn't say, it counts as it did before", async () => {
      expect(await twoMonthsInTwoPayments(await makeNote())).toMatchObject({ paidThrough: "2026-11-01", nextDue: "2026-12-01" });
    });

    it("escrow beyond its share never pays the principal and interest of a month", async () => {
      const id = await makeNote({ paymentEscrowCents: ESCROW });
      setDay("2026-11-05");
      await pay(id, { escrowCents: MONTH });
      expect(await state(id)).toMatchObject({ paidThrough: "2026-10-01" });
      await pay(id, { principalCents: MONTH - ESCROW });
      expect(await state(id)).toMatchObject({ paidThrough: "2026-11-01" });
    });

    it("a payment keeps the escrow it was counted with after the note is corrected", async () => {
      const id = await makeNote({ paymentEscrowCents: ESCROW });
      setDay("2026-11-05");
      await pay(id, { principalCents: 50_000, escrowCents: ESCROW });
      const both = await pay(id, { principalCents: 72_500, escrowCents: ESCROW });
      expect(await postingOf(id, both)).toMatchObject({ scheduledCents: MONTH, scheduledEscrowCents: ESCROW });
      await send("patch", `/api/notes/${id}`, { paymentEscrowCents: 0 });
      expect((await reverse(id, both)).status).toBe(201);
      expect(await state(id)).toMatchObject({ paidThrough: "2026-10-01" });
      const last = await pay(id, { principalCents: 11_250 });
      expect(await state(id)).toMatchObject({ paidThrough: "2026-10-01" });
      expect(await postingOf(id, last)).toMatchObject({ scheduledEscrowCents: 0 });
    });
  });

  describe("splitting the payment", () => {
    it("the payment schedule and the yield use principal and interest only", async () => {
      const [said, silent, smaller] = [await makeNote({ paymentEscrowCents: ESCROW }), await makeNote(), await makeNote({ paymentAmountCents: MONTH - ESCROW })];
      const read = async (id: string) => ({
        schedule: (await send("get", `/api/notes/${id}/amortization`)).body,
        yields: (await send("get", `/api/notes/${id}/yield`)).body,
      });
      const [a, b, c] = [await read(said), await read(silent), await read(smaller)];
      expect(a.schedule.schedule.length).toBeGreaterThan(0);
      expect(a.schedule).toMatchObject({ paymentAmountCents: MONTH, paymentEscrowCents: ESCROW });
      expect(b.schedule).toMatchObject({ paymentAmountCents: MONTH, paymentEscrowCents: null });
      expect(a.schedule.schedule).toEqual(c.schedule.schedule);
      expect(a.schedule.schedule).not.toEqual(b.schedule.schedule);
      expect(a.yields).toEqual({ ...c.yields, noteId: a.yields.noteId });
      expect(a.yields).not.toEqual({ ...b.yields, noteId: a.yields.noteId });
    });

    it("the borrower's statement shows the escrow part of what is due", async () => {
      const { generateStatementsForCycle } = await import("../../server/services/periodicStatements");
      setDay("2026-11-30");
      const scoped = { isConsumerPurpose: true, collateralIsDwelling: true, servicingArrangement: "self_serviced" as const };
      const ids = [await makeNote({ ...scoped, paymentEscrowCents: ESCROW }), await makeNote(scoped)];
      for (const noteId of ids) await db.insert(noteOwnershipOfRecord).values({ organizationId: orgId, noteId, ownerOrgId: orgId, ownerType: "org", basisPercentage: "100.00" });
      expect((await generateStatementsForCycle(orgId, clock.now())).errors).toEqual([]);
      const due = async (loanId: string) =>
        (await db.select().from(periodicStatements).where(and(eq(periodicStatements.organizationId, orgId), eq(periodicStatements.loanId, loanId))))[0];
      const [said, silent] = [await due(ids[0]), await due(ids[1])];
      expect(said.paymentApplicationExplanation.escrowCents).toBe(ESCROW);
      expect(silent.paymentApplicationExplanation.escrowCents).toBe(0);
      expect(silent.paymentApplicationExplanation.principalCents - said.paymentApplicationExplanation.principalCents).toBe(ESCROW);
      expect(said.amountDueCents).toBe(silent.amountDueCents);
    });

    it("the last statement asks for what is left, and a late one never for more", async () => {
      const { generateStatementsForCycle } = await import("../../server/services/periodicStatements");
      setDay("2026-11-30");
      const nearlyPaid = { isConsumerPurpose: true, collateralIsDwelling: true, servicingArrangement: "self_serviced" as const, currentBalanceCents: 30_000, interestRateBps: 600 };
      const ids = [
        await makeNote(nearlyPaid),
        await makeNote({ ...nearlyPaid, paymentEscrowCents: ESCROW }),
        await makeNote({ ...nearlyPaid, currentBalanceCents: 100_000, paidThroughDate: "2026-07-01", nextPaymentDate: "2026-08-01", daysDelinquent: 121, delinquencyStatus: "seriously_delinquent" }),
      ];
      for (const noteId of ids) await db.insert(noteOwnershipOfRecord).values({ organizationId: orgId, noteId, ownerOrgId: orgId, ownerType: "org", basisPercentage: "100.00" });
      expect((await generateStatementsForCycle(orgId, clock.now())).errors).toEqual([]);
      const [plain, withEscrow, late] = await Promise.all(ids.map(async (loanId) =>
        (await db.select().from(periodicStatements).where(and(eq(periodicStatements.organizationId, orgId), eq(periodicStatements.loanId, loanId))))[0]));
      // $300.00 left and $1.50 of interest.
      // The payoff is the quote's for November 30 (2027-01-02): 60 days of interest since the last month paid.
      expect(plain).toMatchObject({ amountDueCents: 30_150, payoffCents: 30_296, paymentApplicationExplanation: { principalCents: 30_000, interestCents: 150, escrowCents: 0 } });
      expect(withEscrow).toMatchObject({ amountDueCents: 30_150 + ESCROW, paymentApplicationExplanation: { principalCents: 30_000, interestCents: 150, escrowCents: ESCROW } });
      // $1,000.00 left: one payment of $812.50, then the $192.50 that remains and its interest.
      expect(late.amountDueCents).toBe(MONTH);
      expect(late.delinquencyInfo?.totalAmountDelinquentCents).toBe(100_000 + 500 + 96);
    });

    it("the 1098 compares the ledger with principal and interest", async () => {
      const { collectAcquiredCandidates } = await import("../../server/services/form1098Batch");
      const [said, silent] = [await makeNote({ paymentEscrowCents: ESCROW }), await makeNote()];
      const all = await collectAcquiredCandidates(orgId);
      expect(all.find((c) => c.loanId === said)?.installments?.amountCents).toBe(MONTH - ESCROW);
      expect(all.find((c) => c.loanId === silent)?.installments?.amountCents).toBe(MONTH);
    });
  });

  describe('taking back "Apply held funds"', () => {
    /** November's rent of $812.50 arrives as a part payment, is held, and is then applied. */
    async function heldThenApplied() {
      const id = await makeNote();
      setDay("2026-11-05");
      const start = await state(id);
      const part = await pay(id, { paymentType: "partial", unappliedCents: MONTH });
      const whileHeld = await state(id);
      const apply = await pay(id, { paymentType: "unapplied_apply", unappliedCents: -MONTH, principalCents: 36_250, interestCents: 45_000 });
      expect(await state(id)).toMatchObject({ paidThrough: "2026-11-01", balance: BALANCE - 36_250, held: 0 });
      emitted.length = 0;
      return { id, part, apply, start, whileHeld };
    }

    it("a part payment that bounced after it was applied: first the application, then the payment", async () => {
      const { id, part, apply, start, whileHeld } = await heldThenApplied();
      const before = await state(id);
      const tooSoon = await reverse(id, part);
      expect(tooSoon.status).toBe(400);
      expect(tooSoon.body.message).toBe(
        'Money held from that payment was already applied to the note. Reverse the "Apply held funds" entry first, then this payment. Nothing was recorded.',
      );
      expect(await state(id)).toEqual(before);
      expect(await ledger(id)).toHaveLength(2);

      expect((await reverse(id, apply)).status).toBe(201);
      expect(await state(id)).toEqual(whileHeld);
      // No payment was missed: the money is only being held again.
      expect(emitted).toEqual([]);

      expect((await reverse(id, part)).status).toBe(201);
      // Everything is back where it stood, and November is due since the 1st.
      expect(await state(id)).toEqual({ ...start, daysLate: 4, status: "late" });
      expect(emitted.map((e) => e.event)).toEqual(["payment.missed"]);

      const rows = await ledger(id);
      expect(rows.map((r) => [r.paymentType, r.originalPaymentId, r.principalCents, r.interestCents, r.unappliedCents])).toEqual([
        ["partial", null, 0, 0, MONTH],
        ["unapplied_apply", null, 36_250, 45_000, -MONTH],
        ["nsf_reversal", apply, -36_250, -45_000, MONTH],
        ["nsf_reversal", part, 0, 0, -MONTH],
      ]);
      for (const r of rows) expect(await postingOf(id, r.id), r.paymentType).toBeTruthy();
      const applied = await db.select().from(paymentApplications).where(and(eq(paymentApplications.organizationId, orgId), eq(paymentApplications.loanId, id)));
      expect(applied).toHaveLength(4);
      expect(applied.reduce((sum, a) => sum + a.appliedToPrincipalCents + a.appliedToInterestCents + a.appliedToSuspenseCents, 0)).toBe(0);
    });

    it("the money put back can be applied again, and pays the same month", async () => {
      const { id, apply } = await heldThenApplied();
      const applied = await state(id);
      await reverse(id, apply);
      await pay(id, { paymentType: "unapplied_apply", unappliedCents: -MONTH, principalCents: 36_250, interestCents: 45_000 });
      expect(await state(id)).toEqual(applied);
    });

    it("happens once: a retry returns the same entry, a second try and a reversal of the reversal are refused", async () => {
      const { id, apply } = await heldThenApplied();
      const first = await reverse(id, apply, { "idempotency-key": `${tag}-once` });
      expect(first.status).toBe(201);
      const retry = await reverse(id, apply, { "idempotency-key": `${tag}-once` });
      expect(retry.body.payment.id).toBe(first.body.payment.id);
      const after = await state(id);
      const again = await reverse(id, apply);
      expect(again.status).toBe(400);
      expect(again.body.message).toMatch(/already been reversed/);
      const ofReversal = await reverse(id, first.body.payment.id);
      expect(ofReversal.status).toBe(400);
      expect(ofReversal.body.message).toBe("That entry is itself a reversal, so it can't be reversed. Nothing was recorded.");
      expect(await state(id)).toEqual(after);
      expect(await ledger(id)).toHaveLength(3);
    });

    it("the statement takes the applied money back off, and says nothing new came in", async () => {
      const { generateStatementsForCycle } = await import("../../server/services/periodicStatements");
      const { id, apply } = await heldThenApplied();
      await db.update(acquiredNotes).set({ isConsumerPurpose: true, collateralIsDwelling: true, servicingArrangement: "self_serviced" }).where(eq(acquiredNotes.id, id));
      await db.insert(noteOwnershipOfRecord).values({ organizationId: orgId, noteId: id, ownerOrgId: orgId, ownerType: "org", basisPercentage: "100.00" });
      await reverse(id, apply);
      setDay("2026-11-30");
      expect((await generateStatementsForCycle(orgId, clock.now())).errors).toEqual([]);
      const [s] = await db.select().from(periodicStatements).where(and(eq(periodicStatements.organizationId, orgId), eq(periodicStatements.loanId, id)));
      expect(s.transactions.map((t) => [t.label, t.amountCents, t.appliedTo]).sort()).toEqual([
        ["Held money applied", MONTH, "principal/interest"],
        ["Partial payment (held)", MONTH, "suspense"],
        ["Payment reversed", -MONTH, "principal/interest"],
      ]);
      expect(s.pastPaymentBreakdown).toMatchObject({ principalCents: 0, interestCents: 0, unappliedCents: MONTH, totalReceivedCents: MONTH });
    });
  });
});
