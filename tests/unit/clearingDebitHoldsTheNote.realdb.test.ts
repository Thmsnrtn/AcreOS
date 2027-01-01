/**
 * An autopay debit is on its way through the bank, on a real database.
 *
 * For those few days the note could be deleted (the borrower's money then
 * arrived with no note to go on, and nobody was told), its next payment date
 * could be moved, and its borrower was called past due although their payment
 * had been taken. Real routes and real services; only the processor is a
 * stand-in. No money moves and nothing is sent.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import type { AchAutopayDeps, AutopayNote } from "../../server/services/achAutopay";

useRealDb("clearingDebitHoldsTheNote");

const H = vi.hoisted(() => ({ alertsDown: false, emails: [] as unknown[] }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: ((req, res, next) => {
    const id = req.header("x-test-user");
    if (!id) return res.status(401).json({ error: "unauthorized" });
    Object.assign(req, { user: { id, email: `${id}@clearing.test` } });
    next();
  }) as express.RequestHandler,
}));
vi.mock("../../server/services/communications", () => ({
  communicationsService: { sendToLead: async (m: unknown) => (H.emails.push(m), { success: true, channel: "email" }) },
}));

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const owner = `clearing-${suffix}`;
const ACCT = `acct_${suffix}`;
const DAY = 86_400_000;
/** Due five days ago, whatever today is. */
const DUE = new Date(`${new Date(Date.now() - 5 * DAY).toISOString().slice(0, 10)}T12:00:00Z`);
const WAIT = "Try again once it shows as a payment, or once we tell you it was returned.";

describe.runIf(realDbAvailable)("while an autopay debit is clearing (real DB, real routes)", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 180_000 });
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let ach: typeof import("../../shared/schema/ach-autopay");
  let d: typeof import("drizzle-orm");
  let autopay: typeof import("../../server/services/achAutopay");
  let app: express.Express;
  let orgId = 0;
  let otherOrgId = 0;
  const leadOf = new Map<number, number>();
  let n = 0;

  const makeOrg = async (ownerId: string) => {
    const [org] = await db.insert(s.organizations).values({ name: `Clearing ${ownerId}`, slug: ownerId, ownerId, timezone: "UTC" }).returning();
    await db.insert(s.teamMembers).values({ organizationId: org.id, userId: ownerId, role: "owner", isActive: true });
    await db.insert(s.organizationIntegrations).values({ organizationId: org.id, provider: "stripe_connect", credentials: { stripeConnectAccountId: ACCT } });
    const [lead] = await db.insert(s.leads).values({ organizationId: org.id, firstName: "Bo", lastName: "Rrower", email: "bo@example.test" }).returning();
    leadOf.set(org.id, lead.id);
    return org.id;
  };
  const makeNote = async (organizationId = orgId, over: Partial<typeof s.notes.$inferInsert> = {}) => {
    const [note] = await db.insert(s.notes).values({
      organizationId, borrowerId: leadOf.get(organizationId), originalPrincipal: "50000.00", currentBalance: "50000.00",
      interestRate: "9.6", termMonths: 72, monthlyPayment: "1000.00", status: "active", atrExemptionCode: "legacy", autoPayEnabled: true,
      gracePeriodDays: 0, startDate: new Date(DUE.getTime() - 31 * DAY), firstPaymentDate: DUE, nextPaymentDate: DUE, ...over,
    }).returning();
    const [mandate] = await db.insert(ach.achMandates).values({
      organizationId, noteId: note.id, borrowerLeadId: leadOf.get(organizationId), status: "active", processorAccountId: ACCT,
      processorCustomerId: "cus_1", processorPaymentMethodId: "pm_1", processorMandateId: "mandate_1", accountLast4: "6789",
      authorizationText: "I authorize", authorizationTextVersion: "2026-07-29.v1", agreedAt: new Date(), agreedByEmail: "bo@example.test",
      maxAmountCents: 100_000, scheduleDescription: "monthly",
    }).returning();
    return { id: note.id, mandateId: mandate.id };
  };
  const noteRow = async (id: number) => (await db.select().from(s.notes).where(d.eq(s.notes.id, id)))[0];
  const attemptOf = async (id: number) => (await db.select().from(ach.achDebitAttempts).where(d.eq(ach.achDebitAttempts.noteId, id)))[0];
  /** Every alert the lender has in this organization about a payment Stripe took and the book didn't. */
  const unrecorded = async (organizationId = orgId) =>
    (await db.select().from(s.systemAlerts).where(d.eq(s.systemAlerts.organizationId, organizationId)))
      .filter((a) => JSON.stringify(a).includes("stripe_payment_not_recorded"));

  const deps = (): AchAutopayDeps => {
    const live = autopay.liveAchAutopayDeps();
    return {
      ...live,
      processor: {
        submitDebit: async (input) => ({ ok: true, paymentIntentId: `pi_${input.idempotencyKey}_${suffix}`, state: { state: "pending" } }),
        getDebitState: async () => ({ state: "succeeded", chargeId: null }),
        findDebit: async () => null,
        getCardCheckoutState: async () => "absent",
        closePaymentLink: async () => "off",
      },
      emitPaymentReceived: () => undefined,
      tellLender: async () => undefined,
      tellLenderNotRecorded: async (debit) => {
        if (H.alertsDown) throw new Error("alerts are down");
        await live.tellLenderNotRecorded(debit);
      },
      isSimulated: () => false,
      now: () => new Date(),
    };
  };
  const debit = async (id: number) =>
    expect(await autopay.submitDebitForNote(deps(), (await noteRow(id)) as AutopayNote, new Date())).toMatchObject({ status: "submitted" });
  const setAttempt = (id: number, status: string) =>
    db.update(ach.achDebitAttempts).set({ status }).where(d.eq(ach.achDebitAttempts.noteId, id));
  const call = (method: "delete" | "put" | "post" | "get", path: string, body?: object, user = owner) =>
    request(app)[method](path).set("x-test-user", user).send(body);

  beforeAll(async () => {
    d = await import("drizzle-orm");
    s = await import("../../shared/schema");
    ach = await import("../../shared/schema/ach-autopay");
    ({ db } = await import("../../server/db"));
    autopay = await import("../../server/services/achAutopay");
    orgId = await makeOrg(owner);
    otherOrgId = await makeOrg(`${owner}-b`);
    app = express();
    app.use(express.json());
    (await import("../../server/routes-finance")).registerFinanceRoutes(app);
    (await import("../../server/routes-borrower")).registerBorrowerRoutes(app);
    (await import("../../server/routes-admin")).registerAdminRoutes(app as never);
  });
  afterEach(() => { H.alertsDown = false; H.emails.length = 0; });
  // audit_log is hash-chained and stays; its organization then stays as an empty shell.
  afterAll(async () => { if (orgId) await deleteOrgRows(db, [orgId, otherOrgId]).catch(() => undefined); });

  describe("deleting the note", () => {
    it.each(["created", "submitted", "processing"])("is refused while the debit is %s, with the reason and when to try again", async (status) => {
      const { id } = await makeNote();
      await debit(id);
      await setAttempt(id, status);
      const res = await call("delete", `/api/notes/${id}`);
      expect(res.status).toBe(409);
      expect(res.body.message).toContain("An autopay debit on this note is still clearing, so the note can't be deleted yet");
      expect(res.body.message).toContain(WAIT);
      expect((await noteRow(id)).deletedAt).toBeNull();
      await setAttempt(id, "canceled");
    });

    it.each(["succeeded", "returned", "failed", "canceled"])("goes through once the debit is %s", async (status) => {
      const { id } = await makeNote();
      await debit(id);
      await setAttempt(id, status);
      expect((await call("delete", `/api/notes/${id}`)).status).toBeLessThan(300);
      expect((await noteRow(id)).deletedAt).toBeInstanceOf(Date);
    });

    it("another note's debit, or another lender's, holds nothing", async () => {
      const clearing = await makeNote();
      await debit(clearing.id);
      const { id } = await makeNote();
      expect((await call("delete", `/api/notes/${id}`)).status).toBeLessThan(300);
      expect((await call("delete", `/api/notes/${clearing.id}`, undefined, `${owner}-b`)).status).toBe(404);
      await setAttempt(clearing.id, "canceled");
    });

    it("a debit claimed while the delete is being made is seen: the delete waits for it, then is refused", async () => {
      const { id, mandateId } = await makeNote();
      let answer: Promise<{ status: number }> | undefined;
      // What autopay does in one step: write its claim, then read the note under a lock.
      await db.transaction(async (tx) => {
        await tx.insert(ach.achDebitAttempts).values({
          organizationId: orgId, noteId: id, mandateId, periodKey: DUE.toISOString().slice(0, 10), dueDate: DUE, amountCents: 100_000, idempotencyKey: `race-${suffix}`,
        });
        await tx.select().from(s.notes).where(d.eq(s.notes.id, id)).for("share");
        answer = call("delete", `/api/notes/${id}`).then((res) => res);
        await new Promise((r) => setTimeout(r, 1_500));
      });
      expect((await answer)?.status).toBe(409);
      expect((await noteRow(id)).deletedAt).toBeNull();
      await setAttempt(id, "canceled");
    });

    it("a debit can't start on a note as it is deleted: one of the two sees the other", async () => {
      for (let i = 0; i < 6; i++) {
        const { id } = await makeNote();
        const note = (await noteRow(id)) as AutopayNote;
        const [res, outcome] = await Promise.all([call("delete", `/api/notes/${id}`), autopay.submitDebitForNote(deps(), note, new Date())]);
        const gone = (await noteRow(id)).deletedAt !== null;
        expect(gone).toBe(res.status < 300);
        expect(gone && outcome.status === "submitted").toBe(false);
        expect(gone || outcome.status === "submitted").toBe(true);
        await setAttempt(id, "canceled");
      }
    });
  });

  it("a debit that settles for a note that is gone: the lender is told once, and the hourly check stops asking", async () => {
    const { id } = await makeNote();
    await debit(id);
    // Gone by a path that doesn't ask first.
    await db.update(s.notes).set({ deletedAt: new Date() }).where(d.eq(s.notes.id, id));
    const before = (await unrecorded()).length;

    // While the lender can't be told, it stays on the list.
    H.alertsDown = true;
    await autopay.reconcileInFlightDebits(deps(), 100_000);
    expect((await attemptOf(id)).status).toBe("submitted");
    H.alertsDown = false;

    await autopay.reconcileInFlightDebits(deps(), 100_000);
    await autopay.reconcileInFlightDebits(deps(), 100_000);
    const told = (await unrecorded()).slice(before);
    expect(told).toHaveLength(1);
    expect(JSON.stringify(told[0])).toContain(`note #${id}`);
    expect(JSON.stringify(told[0])).toContain("$1000.00");
    expect(await attemptOf(id)).toMatchObject({ status: "succeeded", paymentId: null });
    expect(await db.select().from(s.payments).where(d.eq(s.payments.noteId, id))).toHaveLength(0);
  });

  describe("the next payment date", () => {
    it("can't be moved while the debit is clearing; the same date, and everything else, still saves", async () => {
      const { id } = await makeNote();
      await debit(id);
      const later = new Date(DUE.getTime() + 31 * DAY).toISOString();
      const res = await call("put", `/api/notes/${id}`, { nextPaymentDate: later });
      expect(res.status).toBe(409);
      expect(res.body.message).toContain("its next payment date can't be changed yet");
      expect(res.body.message).toContain(WAIT);
      expect((await noteRow(id)).nextPaymentDate?.toISOString()).toBe(DUE.toISOString());

      const same = await call("put", `/api/notes/${id}`, { nextPaymentDate: DUE.toISOString(), gracePeriodDays: 3 });
      expect(same.status, JSON.stringify(same.body)).toBe(200);
      expect((await noteRow(id)).gracePeriodDays).toBe(3);

      await setAttempt(id, "returned");
      expect((await call("put", `/api/notes/${id}`, { nextPaymentDate: later })).status).toBe(200);
      expect((await noteRow(id)).nextPaymentDate?.toISOString()).toBe(later);
    });
  });

  // That nobody on the team is told, and no workflow starts, is in
  // teamNotices.realdb.test.ts: the daily scan reads every organization, so one
  // file runs it.
  describe("the borrower", () => {
    const reminders = (id: number) => db.select().from(s.paymentReminders).where(d.eq(s.paymentReminders.noteId, id));

    it("gets no reminder prepared and no late status; once returned, the ladder picks them up", async () => {
      const { financeAgentService } = await import("../../server/services/financeAgent");
      const { id } = await makeNote();
      await debit(id);
      await financeAgentService.processOrganizationNotes(orgId);
      expect(await reminders(id)).toHaveLength(0);
      expect((await noteRow(id)).delinquencyStatus ?? "current").toBe("current");

      await setAttempt(id, "returned");
      await financeAgentService.processOrganizationNotes(orgId);
      expect((await reminders(id)).length + ((await noteRow(id)).daysDelinquent ?? 0)).toBeGreaterThan(0);
    });

    it.each(["late", "demand_letter"] as const)("a %s notice asked for by hand is refused with the reason, and nothing is written", async (type) => {
      const { financeAgentService } = await import("../../server/services/financeAgent");
      const { id } = await makeNote();
      await debit(id);
      const out = await financeAgentService.sendManualReminder(id, orgId, type);
      expect(out.success).toBe(false);
      expect(JSON.stringify(out)).toContain("autopay debit for this note is still clearing");
      expect(await reminders(id)).toHaveLength(0);
      expect(H.emails).toHaveLength(0);

      await setAttempt(id, "returned");
      expect((await financeAgentService.sendManualReminder(id, orgId, type)).success).toBe(true);
    });

    it("a debit that starts after the notice was prepared stops it at the moment of sending; it stays waiting", async () => {
      const { financeAgentService } = await import("../../server/services/financeAgent");
      const { id } = await makeNote();
      const [row] = await db.insert(s.paymentReminders).values({
        organizationId: orgId, noteId: id, borrowerId: leadOf.get(orgId), type: "late", channel: "email", content: "Your payment is past due.",
        scheduledFor: new Date(DUE.getTime() + 5 * DAY), status: "awaiting_approval",
      }).returning();
      await debit(id);
      const out = await financeAgentService.dispatchReminder(row, { humanApproved: true });
      expect(out.status).toBe("queued");
      expect(out.reason).toContain("their payment is on its way");
      expect(H.emails).toHaveLength(0);
    });
  });

  describe("the payment grew past what the borrower authorized", () => {
    const portal = async (id: number) => {
      const token = `sess-${++n}-${suffix}`;
      await db.insert(s.borrowerSessions).values({
        noteId: id, organizationId: orgId, sessionToken: token, email: "bo@example.test", expiresAt: new Date(Date.now() + 3_600_000),
      });
      const res = await request(app).get("/api/borrower/autopay").set("x-borrower-session", token);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return res.body as { overAuthorization: boolean; statusMessage: string };
    };

    it("the portal says autopay can't take it, both amounts and what to do; at the limit it still says on", async () => {
      const { id } = await makeNote();
      const on = await portal(id);
      expect([on.overAuthorization, on.statusMessage.startsWith("Autopay is on")]).toEqual([false, true]);

      // Raised through the same route a lender's tool would use.
      expect((await call("put", `/api/notes/${id}`, { monthlyPayment: "1000.01" })).status).toBe(200);
      const over = await portal(id);
      expect(over.overAuthorization).toBe(true);
      expect(over.statusMessage).not.toContain("Autopay is on");
      expect(over.statusMessage).toContain("It is now $1,000.01, and you authorized up to $1,000.00 per payment.");
      expect(over.statusMessage).toContain("Please make this payment yourself.");
      // And that is true: the debit is refused.
      expect(await autopay.submitDebitForNote(deps(), (await noteRow(id)) as AutopayNote, new Date())).toMatchObject({ status: "refused", reason: "amount_exceeds_mandate" });
    });

    it("escrow counts too", async () => {
      const { id } = await makeNote(orgId, { taxEscrowEnabled: true, monthlyTaxEscrow: "80.00" });
      expect((await portal(id)).statusMessage).toContain("It is now $1,080.00");
    });
  });

  // Last: this empties the organization's book.
  describe("clearing the organization's records, and erasing the account", () => {
    it("Clear data is refused while a debit clears, and nothing at all is removed", async () => {
      const { id } = await makeNote(otherOrgId);
      await db.insert(s.properties).values({ organizationId: otherOrgId, apn: `a-${suffix}`, county: "Test", state: "TX", sizeAcres: "1" });
      await debit(id);
      const count = async () => [
        (await db.select().from(s.notes).where(d.and(d.eq(s.notes.organizationId, otherOrgId), d.isNull(s.notes.deletedAt)))).length,
        (await db.select().from(s.leads).where(d.eq(s.leads.organizationId, otherOrgId))).length,
        (await db.select().from(s.properties).where(d.eq(s.properties.organizationId, otherOrgId))).length,
      ];
      const before = await count();
      const res = await call("post", "/api/clear-demo-data", {}, `${owner}-b`);
      expect(res.status, JSON.stringify(res.body)).toBe(409);
      expect(res.body.message).toContain("still clearing, so nothing was cleared");
      expect(await count()).toEqual(before);

      await setAttempt(id, "succeeded");
      const cleared = await call("post", "/api/clear-demo-data", {}, `${owner}-b`);
      expect(cleared.status, JSON.stringify(cleared.body)).toBeLessThan(300);
      expect(await count()).toEqual([0, 0, 0]);
    });

    it("erasing the account doesn't wait: the note and the record of its debit both go", async () => {
      const gone = await makeOrg(`${owner}-c`);
      const { id } = await makeNote(gone);
      await debit(id);
      const { deleteOrganization } = await import("../../server/services/orgDeletion");
      await deleteOrganization(gone);
      expect(await noteRow(id)).toBeUndefined();
      expect(await attemptOf(id)).toBeUndefined();
    });
  });
});
