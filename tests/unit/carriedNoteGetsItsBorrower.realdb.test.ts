/**
 * A note carried from a sale: who owes it, what being late costs, and whose
 * loan terms it holds.
 *
 * Two defects. The carry took no borrower or late-fee terms from any screen and
 * no screen could add them later, so reminders, the borrower's sign-in and Form
 * 1098 all refused the note for good. And it wrote the investor's own PURCHASE
 * analysis onto the buyer's loan. Once a borrower can be changed, the second
 * half matters as much: everything a borrower does hangs off the note, so a
 * swap may not hand one person's records or bank account to another.
 *
 * The real routes, storage and membership rules run against a real database;
 * only sign-in and the organization lookup are replaced (by headers).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("carriedNoteGetsItsBorrower.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    Object.assign(req, { user: { id: req.header("x-test-user") } });
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>()),
  getOrCreateOrg: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    Object.assign(req, { organization: { id: Number(req.header("x-test-org")) } });
    next();
  },
}));

const tag = `carry-borrower-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const OWNER = `${tag}-owner`;
const LIMITED = `${tag}-va`;
/** The founder's example: $20,000 sale, $2,000 down, 9%, 120 months is $228.02 a month. */
const TERMS = { downPayment: 2000, interestRate: 9, termMonths: 120 };

describe.runIf(realDbAvailable)("a carried note and its borrower, real database", () => {
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let regZ: typeof import("../../shared/schema/reg-z");
  let app: express.Express;
  let org = 0;
  let otherOrg = 0;
  const lead = { ann: 0, ben: 0, gone: 0, foreign: 0, limited: 0 };

  const insert = async (table: Parameters<typeof db.insert>[0], values: Record<string, unknown>): Promise<{ id: number }> => {
    const rows = (await db.insert(table).values(values as never).returning()) as unknown[];
    return rows[0] as { id: number };
  };
  const newDeal = (over: Record<string, unknown> = {}) =>
    insert(schema.deals, {
      organizationId: org, propertyId: property, type: "disposition", status: "closed", acceptedAmount: "20000", closingDate: new Date("2026-11-01T12:00:00Z"),
      // The ROI calculator's own record of the investor's purchase.
      analysisResults: { downPayment: 5000, interestRate: 0, holdingPeriodMonths: 6 },
      ...over,
    });
  let property = 0;
  const newNote = async (over: Record<string, unknown> = {}) =>
    (await insert(schema.notes, {
      organizationId: org, propertyId: property, originalPrincipal: "18000", currentBalance: "18000", interestRate: "9", termMonths: 120, monthlyPayment: "228.02",
      startDate: new Date("2026-11-01T12:00:00Z"), firstPaymentDate: new Date("2026-12-01T12:00:00Z"), status: "pending", lateFee: "25", gracePeriodDays: 15, ...over,
    })).id;
  const noteRow = async (id: number) => (await db.select().from(schema.notes).where(eq(schema.notes.id, id)))[0];
  const as = (user: string) => ({ "x-test-user": user, "x-test-org": String(org) });
  const carry = (dealId: number, body: Record<string, unknown>) => request(app).post(`/api/notes/from-deal/${dealId}`).set(as(OWNER)).send(body);
  const put = (id: number, body: Record<string, unknown>, user = OWNER) => request(app).put(`/api/notes/${id}`).set(as(user)).send(body);

  beforeAll(async () => {
    schema = await import("../../shared/schema");
    regZ = await import("../../shared/schema/reg-z");
    ({ db } = await import("../../server/db"));
    const { registerNoteRoutes } = await import("../../server/routes-notes");
    const { registerFinanceRoutes } = await import("../../server/routes-finance");
    const { registerBorrowerRoutes } = await import("../../server/routes-borrower");
    vi.stubEnv("BORROWER_SESSION_SECRET", "s".repeat(48));
    app = express();
    app.use(express.json());
    // The portal reads two cookies; the app's cookie parser is not mounted here.
    app.use((req, _res, next) => {
      req.cookies = Object.fromEntries((req.headers.cookie ?? "").split("; ").filter(Boolean).map((pair) => [pair.slice(0, pair.indexOf("=")), decodeURIComponent(pair.slice(pair.indexOf("=") + 1))]));
      next();
    });
    registerBorrowerRoutes(app);
    registerNoteRoutes(app);
    registerFinanceRoutes(app);

    org = (await insert(schema.organizations, { name: tag, slug: tag, ownerId: OWNER })).id;
    otherOrg = (await insert(schema.organizations, { name: `${tag}-b`, slug: `${tag}-b`, ownerId: `${tag}-b` })).id;
    await insert(schema.teamMembers, { organizationId: org, userId: OWNER, role: "owner", isActive: true });
    const limited = await insert(schema.teamMembers, { organizationId: org, userId: LIMITED, role: "va", isActive: true });
    const person = async (firstName: string, over: Record<string, unknown> = {}) =>
      (await insert(schema.leads, { organizationId: org, type: "buyer", status: "new", firstName, lastName: "Buyer", email: `${firstName.toLowerCase()}@${tag}.test`, ...over })).id;
    lead.ann = await person("Ann");
    lead.ben = await person("Ben");
    lead.gone = await person("Gone", { deletedAt: new Date() });
    lead.foreign = await person("Foreign", { organizationId: otherOrg });
    lead.limited = await person("Mine", { assignedTo: limited.id });
    property = (await insert(schema.properties, { organizationId: org, apn: tag, county: "Cochise", state: "TX", sizeAcres: "5", status: "sold" })).id;
  });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    vi.unstubAllEnvs();
    if (org) await db.delete(schema.borrowerMessages).where(eq(schema.borrowerMessages.orgId, org));
    await deleteOrgRows(db as never, [otherOrg]);
    // audit_log is hash-chained and stays, so this organization stays as an empty shell.
    await deleteOrgRows(db as never, [org]).catch(() => undefined);
    await pool.end();
  });

  describe("carrying the sale", () => {
    it("writes the terms the operator gave, the buyer, the late fee and the grace days", async () => {
      const res = await carry((await newDeal()).id, { ...TERMS, borrowerId: lead.ann, lateFee: 35.5, gracePeriodDays: 7 });
      expect(res.status).toBe(201);
      expect(await noteRow(res.body.note.id)).toMatchObject({
        originalPrincipal: "18000", downPayment: "2000", interestRate: "9", termMonths: 120, monthlyPayment: "228.02",
        borrowerId: lead.ann, lateFee: "35.5", gracePeriodDays: 7, status: "pending",
      });
    });

    it("the buyer may be left for later, and no late-fee terms are invented", async () => {
      const res = await carry((await newDeal()).id, TERMS);
      expect(res.status).toBe(201);
      expect(await noteRow(res.body.note.id)).toMatchObject({ borrowerId: null, lateFee: "0", gracePeriodDays: null });
    });

    it("refuses when the terms are left out, though the deal holds the investor's own purchase analysis", async () => {
      const deal = await newDeal();
      const res = await carry(deal.id, { borrowerId: lead.ann });
      expect(res.status).toBe(400);
      expect(res.body.details.missingTerms).toEqual(["downPayment", "interestRate", "termMonths"]);
      expect(res.body.message).toMatch(/^downPayment, interestRate and termMonths are required/);
      expect(await db.select().from(schema.notes).where(eq(schema.notes.originatingDealId, deal.id))).toEqual([]);
    });

    it("refuses a late fee too large to be one, and a first payment date that is not a date", async () => {
      const deal = await newDeal();
      for (const bad of [{ lateFee: 1e12 }, { firstPaymentDate: "next month" }, { firstPaymentDate: "2027-13-45" }]) {
        expect((await carry(deal.id, { ...TERMS, ...bad })).status, JSON.stringify(bad)).toBe(422);
      }
      expect(await db.select().from(schema.notes).where(eq(schema.notes.originatingDealId, deal.id))).toEqual([]);
    });

    it("refuses a purchase in plain words, but still returns a note one was carried into before", async () => {
      const deal = await newDeal({ type: "acquisition" });
      const refused = await carry(deal.id, TERMS);
      expect(refused.status).toBe(400);
      expect(refused.body.message).toContain("Only a sale can be carried into a note");
      const old = await newNote({ originatingDealId: deal.id });
      const again = await carry(deal.id, TERMS);
      expect(again.body).toMatchObject({ alreadyCarried: true, note: { id: old } });
    });

    it("refuses a sale with nothing left to lend, and a buyer who is deleted or another organization's", async () => {
      expect((await carry((await newDeal()).id, { ...TERMS, downPayment: 20000 })).body.message).toContain("no loan to carry");
      for (const borrowerId of [lead.gone, lead.foreign]) {
        expect((await carry((await newDeal()).id, { ...TERMS, borrowerId })).status).toBe(400);
      }
    });
  });

  describe("PUT /api/notes/:id", () => {
    it("sets a borrower on a note that has none, and leaves every field it was not sent as it was", async () => {
      const id = await newNote();
      const before = await noteRow(id);
      expect((await put(id, { borrowerId: lead.ann })).status).toBe(200);
      expect(await noteRow(id)).toEqual({ ...before, borrowerId: lead.ann, updatedAt: expect.anything() });
    });

    it("sets the late fee and grace days, and null means the note states no grace period", async () => {
      const id = await newNote({ borrowerId: lead.ann });
      expect((await put(id, { lateFee: "40.00", gracePeriodDays: null })).status).toBe(200);
      expect(await noteRow(id)).toMatchObject({ borrowerId: lead.ann, lateFee: "40.00", gracePeriodDays: null });
      for (const bad of [{ lateFee: "-5" }, { lateFee: "abc" }, { gracePeriodDays: -1 }, { gracePeriodDays: 2.5 }]) {
        expect((await put(id, bad)).status, JSON.stringify(bad)).toBe(422);
      }
    });

    it("refuses a borrower who is another organization's, deleted, or nobody", async () => {
      const id = await newNote();
      for (const borrowerId of [lead.foreign, lead.gone, 2_000_000_000]) {
        expect((await put(id, { borrowerId })).status).toBe(404);
      }
      const theirProperty = await insert(schema.properties, { organizationId: otherOrg, apn: `${tag}-b`, county: "Cochise", state: "TX", sizeAcres: "5", status: "sold" });
      expect((await put(id, { propertyId: theirProperty.id })).status).toBe(404);
      expect((await noteRow(id)).borrowerId).toBeNull();
    });

    it("a member limited to their leads can neither edit someone else's note nor put someone else's lead on one", async () => {
      const theirs = await newNote({ borrowerId: lead.ann });
      expect((await put(theirs, { lateFee: "1.00" }, LIMITED)).status).toBe(404);
      const open = await newNote({ propertyId: null });
      expect((await put(open, { borrowerId: lead.ben }, LIMITED)).status).toBe(404);
      expect((await noteRow(open)).borrowerId).toBeNull();
      expect((await put(open, { borrowerId: lead.limited }, LIMITED)).status).toBe(200);
      expect((await noteRow(theirs)).lateFee).toBe("25");
    });
  });

  describe("changing a borrower who is already on the note", () => {
    const message = (noteId: number, senderType: string) => insert(schema.borrowerMessages, { orgId: org, noteId, senderType, content: "hello" });
    const payment = (noteId: number) =>
      insert(schema.payments, { organizationId: org, noteId, amount: "228.02", principalAmount: "93.02", interestAmount: "135", paymentDate: new Date(), dueDate: new Date(), status: "completed" });
    const signIn = (noteId: number, email: string, expiresAt = new Date(Date.now() + 3_600_000)) =>
      insert(schema.borrowerSessions, { organizationId: org, noteId, sessionToken: `${tag}-${noteId}-${email}-${expiresAt.getTime()}`, email, expiresAt });
    const statement = (noteId: number) =>
      db.insert(regZ.periodicStatements).values({
        organizationId: org, loanId: String(noteId), cycleStart: "2026-11-01", cycleEnd: "2026-11-30", dueDate: "2026-12-01", deliveryDeadline: "2026-11-10",
        amountDueCents: 22802, principalBalanceCents: 1800000, interestRateBps: 900, payoffCents: 1800000, transactions: [],
        paymentApplicationExplanation: { principalCents: 9302, interestCents: 13500, escrowCents: 0, feesCents: 0 },
        pastPaymentBreakdown: { principalCents: 0, interestCents: 0, escrowCents: 0, feesCents: 0, unappliedCents: 0, totalReceivedCents: 0 },
      });
    const quote = (noteId: number) =>
      db.insert(schema.notePayoffQuotes).values({
        organizationId: org, noteSystem: "serviced_note", noteRef: String(noteId), channel: "borrower_portal", payoffDate: "2026-12-01", goodThroughDate: "2026-12-01",
        principalBalanceCents: 1800000, annualRateBpsHundredths: 90000, accrualStartDate: "2026-11-01", daysAccrued: 30, dayCountConvention: "actual_365",
        perDiemInterestCents: 444, accruedInterestCents: 13315, totalPayoffCents: 1813315, engineVersion: "test", engineInputJson: {},
      });
    const mandate = (noteId: number, over: Record<string, unknown> = {}) =>
      insert(schema.achMandates, {
        organizationId: org, noteId, authorizationText: "I agree", authorizationTextVersion: "1", agreedAt: new Date(), agreedByEmail: `ann@${tag}.test`,
        maxAmountCents: 30000, scheduleDescription: "monthly", status: "active", ...over,
      });
    let id = 0;
    beforeEach(async () => { id = await newNote({ borrowerId: lead.ann }); });

    it("is allowed while they have left nothing on it, and the notices written to them are not sent", async () => {
      const reminder = (borrowerId: number, status: string) =>
        insert(schema.paymentReminders, { organizationId: org, noteId: id, borrowerId, type: "due", scheduledFor: new Date(), status });
      const waiting = await reminder(lead.ann, "awaiting_approval");
      const queued = await reminder(lead.ann, "queued");
      const sent = await reminder(lead.ann, "sent");
      expect((await put(id, { borrowerId: lead.ben })).status).toBe(200);
      expect((await noteRow(id)).borrowerId).toBe(lead.ben);
      const rows = await db.select().from(schema.paymentReminders).where(and(eq(schema.paymentReminders.organizationId, org), eq(schema.paymentReminders.noteId, id)));
      const status = Object.fromEntries(rows.map((r) => [r.id, r.status]));
      expect(status).toEqual({ [waiting.id]: "cancelled", [queued.id]: "cancelled", [sent.id]: "sent" });
    });

    const LEFT_BEHIND: Array<[string, string, () => Promise<unknown>]> = [
      ["a payment", "payments on it", () => insert(schema.payments, { organizationId: org, noteId: id, amount: "228.02", principalAmount: "93.02", interestAmount: "135", paymentDate: new Date(), dueDate: new Date(), status: "completed" })],
      ["a statement", "statements on it", () => statement(id)],
      ["a payoff quote", "a payoff quote on it", () => quote(id)],
      ["an exemption that rests on who they are", "a lending-rule exemption that depends on them", () => db.update(schema.notes).set({ atrExemptionCode: "business_purpose" }).where(eq(schema.notes.id, id))],
      ["a message", "messages on it", () => insert(schema.borrowerMessages, { orgId: org, noteId: id, senderType: "borrower", content: "hello" })],
      ["a bank authorisation, even one since revoked", "a bank account or card saved for it", () => mandate(id, { status: "revoked" })],
      ["autopay", "a bank account or card saved for it", () => db.update(schema.notes).set({ autoPayEnabled: true }).where(eq(schema.notes.id, id))],
      ["a saved account", "a bank account or card saved for it", () => db.update(schema.notes).set({ paymentAccountId: "pm_1" }).where(eq(schema.notes.id, id))],
      ["an open card payment", "a card payment started on it", () => db.update(schema.notes).set({ pendingCheckoutSessionId: "cs_1" }).where(eq(schema.notes.id, id))],
      ["an ability-to-repay finding", "their ability to repay recorded on it", () => db.update(schema.notes).set({ atrDeterminationCompleted: true }).where(eq(schema.notes.id, id))],
      ["an open portal sign-in", "the borrower portal open now", () => insert(schema.borrowerSessions, { organizationId: org, noteId: id, sessionToken: `${tag}-${id}`, email: `ann@${tag}.test`, expiresAt: new Date(Date.now() + 3_600_000) })],
    ];
    it.each(LEFT_BEHIND)("is refused with the reason when they have left %s", async (_what, reason, leave) => {
      await leave();
      for (const borrowerId of [lead.ben, null]) {
        const res = await put(id, { borrowerId, lateFee: "99.00" });
        expect(res.status).toBe(409);
        expect(res.body.message).toContain(reason);
      }
      // Refused whole: the late fee sent with it is not saved either.
      expect(await noteRow(id)).toMatchObject({ borrowerId: lead.ann, lateFee: "25" });
      // Everything else on the note can still be edited, their own id sent or not.
      expect((await put(id, { borrowerId: lead.ann, lateFee: "30.00" })).status).toBe(200);
    });

    it("a sign-in that has expired does not hold the note", async () => {
      await insert(schema.borrowerSessions, { organizationId: org, noteId: id, sessionToken: `${tag}-old-${id}`, email: `ann@${tag}.test`, expiresAt: new Date(Date.now() - 1000) });
      expect((await put(id, { borrowerId: lead.ben })).status).toBe(200);
    });

    it("a note whose first borrower was erased does not pass their bank account to the next", async () => {
      const orphan = await newNote();
      await mandate(orphan);
      const refused = await put(orphan, { borrowerId: lead.ben });
      expect(refused.status).toBe(409);
      expect(refused.body.message).toContain("Someone else's bank account");
      // Saying so does not make it theirs.
      expect((await put(orphan, { borrowerId: lead.ben, recordsAreTheirs: true })).status).toBe(409);
      // The same person, back on their own note.
      expect((await put(orphan, { borrowerId: lead.ann })).status).toBe(200);
    });

    const ONLY_A_BORROWER_LEAVES: Array<[string, (noteId: number) => Promise<unknown>]> = [
      ["a message they wrote", (n) => message(n, "borrower")],
      ["a payoff quote from the portal", (n) => quote(n)],
      ["a saved account", (n) => db.update(schema.notes).set({ paymentAccountId: "pm_1" }).where(eq(schema.notes.id, n))],
      ["autopay", (n) => db.update(schema.notes).set({ autoPayEnabled: true }).where(eq(schema.notes.id, n))],
      ["an open card payment", (n) => db.update(schema.notes).set({ pendingCheckoutSessionId: "cs_1" }).where(eq(schema.notes.id, n))],
    ];
    it.each(ONLY_A_BORROWER_LEAVES)("an erased borrower's note that still holds %s takes nobody else, whatever the lender says", async (_what, leave) => {
      const orphan = await newNote();
      await leave(orphan);
      for (const body of [{ borrowerId: lead.ben }, { borrowerId: lead.ben, recordsAreTheirs: true }]) {
        const res = await put(orphan, body);
        expect(res.status).toBe(409);
        expect(res.body.message).toContain("Someone else has been the borrower");
      }
      expect((await noteRow(orphan)).borrowerId).toBeNull();
      // Unless everyone who ever signed in to it was this same person.
      await signIn(orphan, `ben@${tag}.test`, new Date(Date.now() - 1000));
      expect((await put(orphan, { borrowerId: lead.ben })).status).toBe(200);
    });

    it("records a lender may have typed in themselves are asked about, once, and the answer is not stored on the note", async () => {
      for (const [leave, named] of [[payment, "payments"], [statement, "statements"], [(n: number) => message(n, "lender"), "messages"]] as const) {
        const imported = await newNote();
        await leave(imported);
        const asked = await put(imported, { borrowerId: lead.ben });
        expect(asked.status).toBe(409);
        expect(asked.body.details.code).toBe("BORROWER_RECORDS_UNCONFIRMED");
        expect(asked.body.message).toContain(`already has ${named} on it`);
        expect((await noteRow(imported)).borrowerId).toBeNull();
        expect((await put(imported, { borrowerId: lead.ben, recordsAreTheirs: false })).status).toBe(422);
        expect((await put(imported, { borrowerId: lead.ben, recordsAreTheirs: true })).status).toBe(200);
        expect((await noteRow(imported)).borrowerId).toBe(lead.ben);
      }
    });

    it("the lender is not asked when someone else is known to have signed in: those records are not the new person's", async () => {
      const orphan = await newNote();
      await payment(orphan);
      await signIn(orphan, `ann@${tag}.test`, new Date(Date.now() - 1000));
      const res = await put(orphan, { borrowerId: lead.ben, recordsAreTheirs: true });
      expect(res.status).toBe(409);
      expect(res.body.details.code).toBe("BORROWER_CHANGE_REFUSED");
      expect((await put(orphan, { borrowerId: lead.ann })).status).toBe(200);
    });

    it("a sign-in stops showing the loan once the person who made it is not its borrower", async () => {
      const loan = await newNote({ borrowerId: lead.ann, accessToken: `${tag}-loan`, status: "pending" });
      const email = `ann@${tag}.test`;
      const verified = await request(app).post("/api/borrower/verify").send({ accessToken: `${tag}-loan`, email });
      expect(verified.status).toBe(200);
      const exchanged = await request(app).post("/api/borrower/auth/exchange").send({ accessToken: `${tag}-loan`, email });
      expect(exchanged.status).toBe(204);
      const cookie = String(exchanged.headers["set-cookie"]).split(";")[0];
      const reads = async () => [
        (await request(app).get("/api/borrower/statements/generate").set("x-borrower-session", verified.body.sessionToken)).status,
        (await request(app).get("/api/borrower/statements/generate").set("cookie", cookie)).status,
        (await request(app).get("/api/borrower/session").set("x-borrower-session", verified.body.sessionToken)).status,
      ];
      expect(await reads()).toEqual([200, 200, 200]);
      await db.update(schema.notes).set({ borrowerId: lead.ben }).where(eq(schema.notes.id, loan));
      expect(await reads()).toEqual([401, 401, 401]);
      // It ended there: the note going back to them does not bring it back.
      await db.update(schema.notes).set({ borrowerId: lead.ann }).where(eq(schema.notes.id, loan));
      expect((await reads())[2]).toBe(401);
    });

    it("a sign-in ends when the borrower's lead is erased", async () => {
      const cara = await insert(schema.leads, { organizationId: org, type: "buyer", status: "new", firstName: "Cara", lastName: "Buyer", email: `Cara@${tag}.test` });
      const loan = await newNote({ borrowerId: cara.id });
      await signIn(loan, `cara@${tag}.test`);
      const [{ sessionToken }] = await db.select().from(schema.borrowerSessions).where(eq(schema.borrowerSessions.noteId, loan));
      const read = () => request(app).get("/api/borrower/session").set("x-borrower-session", sessionToken);
      expect((await read()).status).toBe(200);
      await db.delete(schema.leads).where(eq(schema.leads.id, cara.id));
      expect((await noteRow(loan)).borrowerId).toBeNull();
      expect((await read()).status).toBe(401);
    });
  });
});
