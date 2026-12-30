/**
 * A bought note can be modified, sold, foreclosed or written off, its
 * paid-through date corrected, and an ending undone. Real routes, real database.
 *
 * Before: closing a loss-mit case changed the case and nothing else. $60,000 at
 * 9% cut to 5% kept quoting $443.84 for 30 days' interest, not $246.58, and a
 * foreclosed note went on ageing and stayed in the live book.
 *
 * The note in every case: $60,000 at 9%, $812.50 due the 1st, paid through Nov
 * 1 2026, looked at on Dec 1 unless a case sets the day.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("boughtNoteEndings.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { id: "test-operator" };
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>()),
  getOrCreateOrg: (req: { organization?: unknown; header(n: string): string | undefined }, _res: unknown, next: () => void) => {
    req.organization = { id: Number(req.header("x-test-org-id")) };
    next();
  },
}));
vi.mock("../../server/middleware/roleGuard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/roleGuard")>()),
  requireRole:
    (roles: string[]) =>
    (req: { header(n: string): string | undefined }, res: { status(n: number): { json(b: unknown): void } }, next: () => void) =>
      roles.includes(req.header("x-test-role") ?? "owner") ? next() : res.status(403).json({}),
}));

import express from "express";
import request from "supertest";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { acquiredNotes, noteFieldObservations, noteLossMitCases, organizations, outbox } from "@shared/schema";
import { paymentApplications } from "@shared/schema/reg-z";
import { clock, setSimulatedClockOffset } from "../../server/utils/clock";

const tag = `endings-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
let orgId = 0;
let otherOrgId = 0;
let app: express.Express;
let db: typeof import("../../server/db").db;
let seq = 0;

const setDay = (day: string) => setSimulatedClockOffset(Date.parse(`${day}T15:00:00Z`) - Date.now());

const NOTE = {
  originalPrincipalCents: 7_000_000,
  currentBalanceCents: 6_000_000,
  interestRateBps: 900,
  termMonths: 120,
  paymentAmountCents: 81_250,
  paymentDueDay: 1,
  originationDate: "2026-01-15",
  acquisitionDate: "2026-01-20",
  firstPaymentDate: "2026-03-01" as string | null,
  maturityDate: "2036-02-01",
  acquisitionPriceCents: 5_000_000,
  payerName: "Test Payer",
  paidThroughDate: "2026-11-01" as string | null,
  nextPaymentDate: "2026-12-01" as string | null,
  gracePeriodDays: 10,
  status: "performing",
};

async function makeNote(over: Partial<typeof acquiredNotes.$inferInsert> = {}, org = orgId): Promise<string> {
  const [n] = await db
    .insert(acquiredNotes)
    .values({ ...NOTE, ...over, organizationId: org, noteNumber: `${tag}-${++seq}` })
    .returning({ id: acquiredNotes.id });
  return n.id;
}
async function openCase(noteId: string): Promise<string> {
  const [c] = await db.insert(noteLossMitCases).values({ organizationId: orgId, noteId }).returning({ id: noteLossMitCases.id });
  return c.id;
}
const headers = (org = orgId, role = "owner") => ({ "x-test-org-id": String(org), "x-test-role": role });
const post = (path: string, body: Record<string, unknown>, h = headers()) => request(app).post(path).set(h).send(body);
const get = (path: string) => request(app).get(path).set(headers());
const patchCase = (caseId: string, body: Record<string, unknown>, h = headers()) => request(app).patch(`/api/loss-mit-cases/${caseId}`).set(h).send(body);

const note = async (id: string) => (await db.select().from(acquiredNotes).where(eq(acquiredNotes.id, id)))[0];
const caseRow = async (id: string) => (await db.select().from(noteLossMitCases).where(eq(noteLossMitCases.id, id)))[0];
/** The "payment missed" notices waiting to go to the team for this note. */
const missed = async (id: string) =>
  (await db.select().from(outbox).where(sql`${outbox.payload}->'data'->>'noteId' = ${id}`)).map((r) => (r.payload as { data: { daysLate: number } }).data.daysLate);
/** field → [value, what it replaced] for everything recorded by hand. */
async function history(id: string): Promise<Record<string, [unknown, unknown]>> {
  const rows = await db
    .select()
    .from(noteFieldObservations)
    .where(and(eq(noteFieldObservations.noteId, id), eq(noteFieldObservations.source, "edit")))
    .orderBy(desc(noteFieldObservations.observedAt));
  return Object.fromEntries(rows.reverse().map((r) => [r.field, [r.value, r.sourceRef.previous]]));
}

describe.runIf(realDbAvailable)("how a bought note changes and ends — real database", () => {
  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    const orgs = await db
      .insert(organizations)
      .values([
        { name: tag, slug: tag, ownerId: `${tag}-o` },
        { name: `${tag}-2`, slug: `${tag}-2`, ownerId: `${tag}-o2` },
      ])
      .returning();
    [orgId, otherOrgId] = orgs.map((o) => o.id);
    const { registerNoteRoutes } = await import("../../server/routes-notes");
    app = express();
    app.use(express.json());
    registerNoteRoutes(app);
  }, 120_000);
  afterEach(() => setSimulatedClockOffset(0));
  afterAll(async () => {
    if (!orgId) return;
    const orgs = [orgId, otherOrgId];
    await db.delete(paymentApplications).where(inArray(paymentApplications.organizationId, orgs));
    await db.delete(outbox).where(sql`${outbox.payload}->>'organizationId' IN (${orgId}::text, ${otherOrgId}::text)`);
    await db.delete(noteLossMitCases).where(inArray(noteLossMitCases.organizationId, orgs));
    await db.delete(acquiredNotes).where(inArray(acquiredNotes.organizationId, orgs));
    await db.delete(organizations).where(inArray(organizations.id, orgs));
  }, 60_000);

  describe("closing a case as modified", () => {
    it("puts the new terms on the note, keeps the old ones in history, and quotes the new rate", async () => {
      setDay("2026-12-01");
      const id = await makeNote();
      const before = await get(`/api/notes/${id}/payoff?date=2026-12-01`);
      expect(before.body).toMatchObject({ daysAccrued: 30, accruedInterestCents: 44_384, accrualStart: "2026-11-01" });

      const caseId = await openCase(id);
      const res = await patchCase(caseId, {
        status: "closed_modified",
        terms: { interestRateBps: 500, paymentAmountCents: 60_000, maturityDate: "2038-02-01", nextPaymentDate: "2027-02-01", effectiveDate: "2026-11-01" },
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(res.body).toMatchObject({ case: { status: "closed_modified" }, note: { status: "performing" } });
      expect(res.body.case.closedAt).toBeTruthy();
      expect(await note(id)).toMatchObject({
        interestRateBps: 500, paymentAmountCents: 60_000, maturityDate: "2038-02-01", termMonths: 144,
        nextPaymentDate: "2027-02-01", firstPaymentDate: "2027-02-01", paidThroughDate: "2026-11-01", daysDelinquent: 0, status: "performing",
      });
      expect(await history(id)).toEqual({
        interestRate: [500, 900], paymentAmount: [60_000, 81_250], maturityDate: ["2038-02-01", "2036-02-01"],
        termMonths: [144, 120], firstPaymentDate: ["2027-02-01", "2026-03-01"], nextPaymentDate: ["2027-02-01", "2026-12-01"],
      });
      const after = await get(`/api/notes/${id}/payoff?date=2026-12-01`);
      expect(after.body).toMatchObject({ daysAccrued: 30, accruedInterestCents: 24_658 });
    });

    it("a rate cut that starts after interest is paid up to is refused, and neither the note nor the case moves", async () => {
      setDay("2026-12-15");
      const id = await makeNote();
      const caseId = await openCase(id);
      const res = await patchCase(caseId, { status: "closed_modified", terms: { interestRateBps: 500, effectiveDate: "2026-12-01" } });
      expect(res.status).toBe(422);
      expect(res.body.message).toContain("2026-11-01, the day interest on this note is paid up to");
      expect((await caseRow(caseId)).status).toBe("open");
      expect((await note(id)).interestRateBps).toBe(900);
      expect(await history(id)).toEqual({});
    });

    it("a rate cut on a note with no paid-through date is refused: the old rate's days can't be told", async () => {
      setDay("2026-12-15");
      const id = await makeNote({ originationDate: "2024-01-15", firstPaymentDate: null, paidThroughDate: null, nextPaymentDate: null });
      const res = await patchCase(await openCase(id), { status: "closed_modified", terms: { interestRateBps: 500 } });
      expect(res.status).toBe(422);
      expect(res.body.message).toContain("no paid-through date on file");
      expect((await note(id)).interestRateBps).toBe(900);
    });

    it("a late note is on time again from the new due date, and paying it advances the schedule", async () => {
      setDay("2026-12-20");
      const id = await makeNote({ status: "late", daysDelinquent: 19, delinquencyStatus: "early_delinquent" });
      const res = await patchCase(await openCase(id), { status: "closed_modified", terms: { nextPaymentDate: "2027-01-15" } });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await note(id)).toMatchObject({ status: "performing", daysDelinquent: 0, nextPaymentDate: "2027-01-15", paymentDueDay: 15 });
      setDay("2027-01-15");
      const paid = await post(`/api/notes/${id}/payments`, { paymentDate: "2027-01-15", paymentMethod: "check", paymentType: "regular", principalCents: 81_250 });
      expect(paid.status, JSON.stringify(paid.body)).toBe(201);
      expect(await note(id)).toMatchObject({ paidThroughDate: "2027-01-15", nextPaymentDate: "2027-02-15" });
    });

    it("needs the terms, but a term may stay as it is", async () => {
      setDay("2026-12-01");
      const id = await makeNote();
      const caseId = await openCase(id);
      const none = await patchCase(caseId, { status: "closed_modified" });
      expect(none.status).toBe(422);
      expect(none.body.message).toContain("Enter the note's new terms");
      const impossible = await patchCase(caseId, { status: "closed_modified", terms: { maturityDate: "2030-02-30" } });
      expect(impossible.status).toBe(422);
      const same = await patchCase(caseId, { status: "closed_modified", terms: {} });
      expect(same.status).toBe(200);
      expect(same.body.changedTerms).toEqual([]);
      expect(await note(id)).toMatchObject({ interestRateBps: 900, paymentAmountCents: 81_250 });
    });

    it("the year's 1098 still counts the installments from before the change, at the old amount", async () => {
      setDay("2026-12-01");
      const id = await makeNote();
      await patchCase(await openCase(id), { status: "closed_modified", terms: { paymentAmountCents: 60_000, nextPaymentDate: "2027-02-01" } });
      const { collectAcquiredCandidates } = await import("../../server/services/form1098Batch");
      const mine = (await collectAcquiredCandidates(orgId)).find((c) => c.loanId === id);
      expect(mine?.installments).toMatchObject({ firstDue: "2026-03-01", amountCents: 60_000, earlierAmounts: [{ through: "2026-11-01", amountCents: 81_250 }] });
    });

    it("keeps the escrow stated in the payment, and the 1098 leaves it out of both amounts (2026-12-28)", async () => {
      setDay("2026-12-01");
      const id = await makeNote({ paymentEscrowCents: 20_000 });
      const caseId = await openCase(id);
      const tooSmall = await patchCase(caseId, { status: "closed_modified", terms: { paymentAmountCents: 19_999 } });
      expect(tooSmall.status).toBe(422);
      expect(tooSmall.body.message).toContain("This note says $200.00 of its payment is escrow, which is more than the new payment. Correct the escrow on the note first.");
      expect(await note(id)).toMatchObject({ paymentAmountCents: 81_250, paymentEscrowCents: 20_000 });

      expect((await patchCase(caseId, { status: "closed_modified", terms: { paymentAmountCents: 60_000, nextPaymentDate: "2027-02-01" } })).status).toBe(200);
      expect(await note(id)).toMatchObject({ paymentAmountCents: 60_000, paymentEscrowCents: 20_000 });
      const { collectAcquiredCandidates } = await import("../../server/services/form1098Batch");
      const mine = (await collectAcquiredCandidates(orgId)).find((c) => c.loanId === id);
      expect(mine?.installments).toMatchObject({ amountCents: 40_000, earlierAmounts: [{ through: "2026-11-01", amountCents: 61_250 }] });
    });
  });

  describe("closing a case that ends the note", () => {
    it.each([
      ["closed_foreclosed", "foreclosed"],
      ["closed_dil", "foreclosed"],
      ["closed_charged_off", "charged_off"],
      ["closed_short_sale", "charged_off"],
    ])("%s leaves the note %s, off every live list, with its balance kept", async (outcome, status) => {
      setDay("2027-03-01");
      const id = await makeNote({ insuranceStatus: "lapsed", taxEscrowEnabled: true, taxDisbursementDueDate: "2027-03-10", daysDelinquent: 60, status: "default" });
      const { countActiveServicedNotes } = await import("../../server/services/billing/activeServicedNotes");
      const { activeAcquiredNoteTotals } = await import("../../server/services/notes/acquiredBookRead");
      const { planNoteAging } = await import("../../server/jobs/acquiredNoteAging");
      const lists = async () => ({
        serviced: await countActiveServicedNotes(orgId),
        live: (await activeAcquiredNoteTotals(orgId)).liveAcquiredNotesCount,
        insurance: JSON.stringify((await get("/api/notes/insurance-watch")).body).includes(id),
        escrow: JSON.stringify((await get("/api/notes/escrow-disbursements")).body).includes(id),
      });
      const open = await lists();
      expect(open).toMatchObject({ insurance: true, escrow: true });

      const caseId = await openCase(id);
      const res = await patchCase(caseId, { status: outcome });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await note(id)).toMatchObject({ status, currentBalanceCents: 6_000_000 });
      expect((await caseRow(caseId)).status).toBe(outcome);
      expect(await history(id)).toEqual({ status: [status, "default"] });
      expect(await lists()).toEqual({ serviced: (open.serviced ?? 0) - 1, live: open.live - 1, insurance: false, escrow: false });

      setDay("2027-06-01");
      expect(planNoteAging(await note(id), clock.now()).changes, "the nightly rule leaves it alone").toEqual({});

      const page = await get(`/api/notes/${id}`);
      expect(page.body.note.ending).toMatchObject({ status, caseOutcome: outcome });
      expect(page.body.note.lateFeeAdvisory.assessable).toBe(false);
      expect((await get(`/api/notes/${id}/payoff`)).status).toBe(422);
      expect((await post(`/api/notes/${id}/payoff/quotes`, { payoffDate: "2027-06-01" })).status).toBe(422);
      expect((await post(`/api/notes/${id}/payoff-letter`, { payoffDate: "2027-06-01", delivery: "download" })).status).toBe(422);

      const { collectAcquiredCandidates } = await import("../../server/services/form1098Batch");
      expect((await collectAcquiredCandidates(orgId)).some((c) => c.loanId === id), "its interest is still in the year's 1098").toBe(true);
    });

    it("cured changes nothing on the note", async () => {
      setDay("2026-12-01");
      const id = await makeNote();
      expect((await patchCase(await openCase(id), { status: "closed_cured" })).status).toBe(200);
      expect((await note(id)).status).toBe("performing");
      expect(await history(id)).toEqual({});
    });

    it("sending the same close twice is one ending; a different outcome afterwards is refused", async () => {
      setDay("2026-12-01");
      const id = await makeNote();
      const caseId = await openCase(id);
      await patchCase(caseId, { status: "closed_foreclosed" });
      const again = await patchCase(caseId, { status: "closed_foreclosed" });
      expect(again.status).toBe(200);
      const rows = await db.select().from(noteFieldObservations).where(eq(noteFieldObservations.noteId, id));
      expect(rows).toHaveLength(1);
      const other = await patchCase(caseId, { status: "closed_cured" });
      expect(other.status).toBe(409);
      expect((await caseRow(caseId)).status).toBe("closed_foreclosed");
    });

    it("a note that was already sold stays sold when its old case is closed", async () => {
      setDay("2026-12-01");
      const id = await makeNote({ status: "sold" });
      const caseId = await openCase(id);
      const res = await patchCase(caseId, { status: "closed_charged_off" });
      expect(res.body.note.status).toBe("sold");
      expect((await note(id)).status).toBe("sold");
      const modify = await patchCase(await openCase(id), { status: "closed_modified", terms: { interestRateBps: 500 } });
      expect(modify.status).toBe(422);
    });
  });

  describe("mark sold", () => {
    it("records the date and price, and shows a price nobody gave as unknown", async () => {
      setDay("2026-12-10");
      const priced = await makeNote();
      expect((await post(`/api/notes/${priced}/mark-sold`, { saleDate: "2026-12-05", salePriceCents: 4_150_000, reason: "Sold to a fund" })).status).toBe(200);
      expect((await get(`/api/notes/${priced}`)).body.note).toMatchObject({
        status: "sold", ending: { saleDate: "2026-12-05", salePriceCents: 4_150_000, reason: "Sold to a fund" },
      });
      const unpriced = await makeNote();
      expect((await post(`/api/notes/${unpriced}/mark-sold`, { saleDate: "2026-12-05" })).status).toBe(200);
      expect((await get(`/api/notes/${unpriced}`)).body.note.ending).toMatchObject({ saleDate: "2026-12-05", salePriceCents: null });
    });

    it("refuses a future date, a date before the purchase, and a note that already ended", async () => {
      setDay("2026-12-10");
      const id = await makeNote();
      for (const saleDate of ["2026-12-11", "2026-01-19", "2026-11-31"]) {
        expect((await post(`/api/notes/${id}/mark-sold`, { saleDate })).status, saleDate).toBe(422);
      }
      expect((await note(id)).status).toBe("performing");
      const gone = await makeNote({ status: "foreclosed" });
      expect((await post(`/api/notes/${gone}/mark-sold`, { saleDate: "2026-12-05" })).body.message).toContain("already foreclosed");
    });
  });

  it("in the evening, today is still the organization's day, not tomorrow in UTC", async () => {
    // 9 pm on December 1 in New York, the default time zone, is December 2 in UTC.
    setSimulatedClockOffset(Date.parse("2026-12-02T02:00:00Z") - Date.now());
    const tomorrow = await post(`/api/notes/${await makeNote()}/mark-sold`, { saleDate: "2026-12-02" });
    expect(tomorrow.status, JSON.stringify(tomorrow.body)).toBeGreaterThanOrEqual(400);
    expect(tomorrow.body.message).toContain("in the future");

    const id = await makeNote();
    const closed = await patchCase(await openCase(id), { status: "closed_foreclosed" });
    expect(closed.status, JSON.stringify(closed.body)).toBe(200);
    const rows = await db.select().from(noteFieldObservations).where(and(eq(noteFieldObservations.noteId, id), eq(noteFieldObservations.field, "status")));
    expect(rows.map((r) => r.asOf)).toEqual(["2026-12-01"]);
  });

  describe("the paid-through date", () => {
    it("corrected: due date, days late and status are right at once, and the old date is kept with the reason", async () => {
      setDay("2026-12-20");
      const id = await makeNote({ paidThroughDate: "2026-12-01", nextPaymentDate: "2027-01-01" });
      const res = await post(`/api/notes/${id}/paid-through`, { paidThroughDate: "2026-11-01", reason: "The seller's ledger was wrong" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await note(id)).toMatchObject({ paidThroughDate: "2026-11-01", nextPaymentDate: "2026-12-01", daysDelinquent: 19, status: "late" });
      expect(await missed(id), "the team hears it is late, as from the nightly check").toEqual([19]);
      const [row] = await db.select().from(noteFieldObservations).where(eq(noteFieldObservations.noteId, id));
      expect(row).toMatchObject({ field: "paidThroughDate", value: "2026-11-01", recordedBy: "test-operator", sourceRef: { previous: "2026-12-01", reason: "The seller's ledger was wrong" } });

      expect((await post(`/api/notes/${id}/paid-through`, { paidThroughDate: "2026-12-01", reason: "Found the checks" })).status).toBe(200);
      expect(await note(id)).toMatchObject({ nextPaymentDate: "2027-01-01", daysDelinquent: 0, status: "performing" });
    });

    it("a note whose aging is unknown gets one; a first payment from before the purchase needs the paid-through too", async () => {
      setDay("2026-12-20");
      const id = await makeNote({ originationDate: "2024-01-15", firstPaymentDate: null, paidThroughDate: null, nextPaymentDate: null });
      const alone = await post(`/api/notes/${id}/paid-through`, { firstPaymentDate: "2024-03-01", reason: "On the note" });
      expect(alone.status).toBe(422);
      expect(alone.body.message).toContain("Also enter the date it is paid through");
      expect((await post(`/api/notes/${id}/paid-through`, { firstPaymentDate: "2024-03-01", paidThroughDate: "2026-12-01", reason: "On the note" })).status).toBe(200);
      expect(await note(id)).toMatchObject({ firstPaymentDate: "2024-03-01", nextPaymentDate: "2027-01-01", status: "performing" });
    });

    it("refuses no reason, a day that does not exist, a date outside the note's life, and an ended note", async () => {
      setDay("2026-12-20");
      const id = await makeNote();
      expect((await post(`/api/notes/${id}/paid-through`, { paidThroughDate: "2026-10-01", reason: " " })).status).toBe(422);
      expect((await post(`/api/notes/${id}/paid-through`, { paidThroughDate: "2026-02-30", reason: "x" })).status).toBe(422);
      expect((await post(`/api/notes/${id}/paid-through`, { paidThroughDate: "2025-10-01", reason: "x" })).status).toBe(422);
      expect((await note(id)).paidThroughDate).toBe("2026-11-01");
      const gone = await makeNote({ status: "charged_off" });
      expect((await post(`/api/notes/${gone}/paid-through`, { paidThroughDate: "2026-10-01", reason: "x" })).body.message).toContain("written off");
    });
  });

  describe("reopen", () => {
    it.each(["sold", "foreclosed", "charged_off"])("a %s note comes back with the status its dates give, not one picked by hand", async (status) => {
      setDay("2027-04-15");
      const id = await makeNote({ status, daysDelinquent: 5 });
      const byHand = await request(app).patch(`/api/notes/${id}`).set(headers()).send({ status: "performing" });
      expect(byHand.status).toBe(422);
      expect((await note(id)).status).toBe(status);
      expect((await post(`/api/notes/${id}/reopen`, {})).status).toBe(422);
      const res = await post(`/api/notes/${id}/reopen`, { reason: "Recorded on the wrong note" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await note(id)).toMatchObject({ status: "default", daysDelinquent: 135, nextPaymentDate: "2026-12-01" });
      expect((await history(id)).status).toEqual(["default", status]);
      expect((await get(`/api/notes/${id}`)).body.note.ending).toBeNull();
      const nowPaid = await makeNote({ status });
      await post(`/api/notes/${nowPaid}/reopen`, { reason: "Paid all along", paidThroughDate: "2027-04-01" });
      expect(await note(nowPaid)).toMatchObject({ status: "performing", paidThroughDate: "2027-04-01", nextPaymentDate: "2027-05-01" });
    });

    it("asks for the paid-through date when the note's own dates can't say what is due, and refuses a note with nothing left on it", async () => {
      setDay("2026-12-20");
      const id = await makeNote({ status: "foreclosed", originationDate: "2024-01-15", firstPaymentDate: null, paidThroughDate: null, nextPaymentDate: null });
      const asked = await post(`/api/notes/${id}/reopen`, { reason: "Mistake" });
      expect(asked.status).toBe(422);
      expect(asked.body.details).toMatchObject({ needs: "paidThroughDate" });
      expect((await note(id)).status).toBe("foreclosed");
      expect((await post(`/api/notes/${id}/reopen`, { reason: "Mistake", paidThroughDate: "2026-12-01" })).status).toBe(200);
      const paid = await makeNote({ status: "paid_off", currentBalanceCents: 0 });
      expect((await post(`/api/notes/${paid}/reopen`, { reason: "x" })).body.message).toContain("record that payment as bounced");
      expect((await get(`/api/notes/${paid}/payoff`)).status, "a paid-off note still quotes its zero").toBe(200);
    });
  });

  it("only an owner or admin of the note's own organization can do any of it", async () => {
    setDay("2026-12-10");
    const id = await makeNote();
    const caseId = await openCase(id);
    const calls: Array<[string, (h: Record<string, string>) => request.Test]> = [
      ["mark sold", (h) => post(`/api/notes/${id}/mark-sold`, { saleDate: "2026-12-05" }, h as ReturnType<typeof headers>)],
      ["paid-through", (h) => post(`/api/notes/${id}/paid-through`, { paidThroughDate: "2026-10-01", reason: "x" }, h as ReturnType<typeof headers>)],
      ["reopen", (h) => post(`/api/notes/${id}/reopen`, { reason: "x" }, h as ReturnType<typeof headers>)],
      ["close case", (h) => patchCase(caseId, { status: "closed_foreclosed" }, h as ReturnType<typeof headers>)],
    ];
    for (const [name, call] of calls) {
      expect((await call(headers(otherOrgId))).status, `${name} from another organization`).toBe(404);
      expect((await call(headers(orgId, "member"))).status, `${name} as a member`).toBe(403);
    }
    expect((await note(id)).status).toBe("performing");
    expect((await caseRow(caseId)).status).toBe("open");
  });
});
