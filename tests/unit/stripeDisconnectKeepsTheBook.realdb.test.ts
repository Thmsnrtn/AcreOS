/**
 * What happens to a lender's money when they disconnect Stripe, or change to
 * another Stripe account, on a real database.
 *
 * Before: borrowers on autopay went on being debited every month into the
 * account the lender had disconnected; a payment made on a page opened before
 * the disconnect was charged by Stripe and dropped here; and a borrower coming
 * back from a payment that went through could be told "No card was charged."
 *
 * Events enter where Stripe sends them and accounts change through the same
 * service and storage the routes use. Stripe is a stand-in; no money moves.
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import type Stripe from "stripe";
import { setSimulatedClockOffset } from "../../server/utils/clock";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import type { AchAutopayDeps, AutopayNote, SubmitDebitInput } from "../../server/services/achAutopay";

useRealDb("stripeDisconnectKeepsTheBook");

/** Stripe: which account holds which session, and which accounts can't be asked. */
const stripe = vi.hoisted(() => ({
  sessions: new Map<string, Record<string, unknown>>(),
  down: new Set<string>(),
  charges: new Map<string, number>(),
  chargesEnabled: true,
}));
vi.mock("../../server/stripeClient", async (orig) => ({
  ...(await orig<typeof import("../../server/stripeClient")>()),
  getUncachableStripeClient: async () => {
    const reach = (options?: { stripeAccount?: string }) => {
      const account = options?.stripeAccount;
      if (!account) throw new Error("asked the platform's own account");
      if (stripe.down.has(account)) throw Object.assign(new Error("no access to that account"), { code: "account_invalid" });
      return account;
    };
    return {
      accounts: { retrieve: async (id: string) => ({ id, charges_enabled: stripe.chargesEnabled, payouts_enabled: true, details_submitted: true, capabilities: {} }) },
      checkout: {
        sessions: {
          list: async (p: { payment_intent?: string }, options?: { stripeAccount?: string }) => {
            const account = reach(options);
            return { data: [...stripe.sessions].filter(([key, s]) => key.startsWith(`${account}:`) && s.payment_intent === p.payment_intent).map(([, s]) => s) };
          },
          retrieve: async (id: string, _p: unknown, options?: { stripeAccount?: string }) => {
            const found = stripe.sessions.get(`${reach(options)}:${id}`);
            if (!found) throw Object.assign(new Error("No such checkout session"), { code: "resource_missing", statusCode: 404 });
            return found;
          },
        },
      },
      charges: {
        list: async (p: { payment_intent: string }, options?: { stripeAccount?: string }) => {
          const back = stripe.charges.get(`${reach(options)}:${p.payment_intent}`);
          return { data: back === undefined ? [] : [{ amount_refunded: back }] };
        },
      },
      disputes: { list: async () => ({ data: [] }) },
    };
  },
}));

vi.mock("../../server/auth", async (orig) => ({
  ...(await orig<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Request, res: Response, next: NextFunction) => {
    const id = req.header("x-test-user");
    if (!id) return res.status(401).json({ error: "unauthorized" });
    (req as unknown as { user: unknown }).user = { id, email: `${id}@disconnect.test` };
    next();
  },
}));

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const OLD = `acct_old_${suffix}`;
const NEW = `acct_new_${suffix}`;
const STRANGER = `acct_stranger_${suffix}`;
const DUE = new Date("2099-02-15T12:00:00Z");
const NOT_RECORDED = "stripe_payment_not_recorded";
const STOPPED = "autopay_stopped_stripe_disconnected";

describe.runIf(realDbAvailable)("disconnecting Stripe (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 90_000 });
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let ach: typeof import("../../shared/schema/ach-autopay");
  let d: typeof import("drizzle-orm");
  let storage: typeof import("../../server/storage").storage;
  let autopay: typeof import("../../server/services/achAutopay");
  let service: typeof import("../../server/services/stripeConnect").stripeConnectService;
  let routing: typeof import("../../server/services/customerMoneyRouting");
  let app: express.Express;
  const orgs: number[] = [];
  const owners = new Map<number, string>();
  const asOwner = (method: "get" | "post" | "delete", path: string) => request(app)[method](path).set("x-test-user", owners.get(orgId)!);
  let orgId = 0;
  let leadId = 0;
  let n = 0;

  const makeOrg = async () => {
    const key = `disc-${++n}-${suffix}`;
    const [org] = await db.insert(schema.organizations).values({ name: `Lender ${key}`, slug: key, ownerId: key, timezone: "UTC" }).returning();
    await db.insert(schema.teamMembers).values({ organizationId: org.id, userId: key, role: "owner", isActive: true });
    orgs.push(org.id);
    owners.set(org.id, key);
    return org.id;
  };
  const connect = (accountId: string, org = orgId) =>
    storage.upsertOrganizationIntegration({ organizationId: org, provider: "stripe_connect", isEnabled: true, credentials: { stripeConnectAccountId: accountId } });
  const disconnect = (org = orgId) => service.disconnectAccount(org);

  const makeNote = async (org = orgId, over: Partial<typeof schema.notes.$inferInsert> = {}) =>
    (await db.insert(schema.notes).values({
      organizationId: org, borrowerId: org === orgId ? leadId : null, originalPrincipal: "50000.00", currentBalance: "50000.00",
      interestRate: "9.6", termMonths: 72, monthlyPayment: "1000.00", status: "active", atrExemptionCode: "legacy", autoPayEnabled: true,
      startDate: new Date("2099-01-15T12:00:00Z"), firstPaymentDate: DUE, nextPaymentDate: DUE, accessToken: `tok-${++n}-${suffix}`, ...over,
    }).returning())[0];
  const arm = async (noteId: number, accountId: string, status: "active" | "pending" = "active") => {
    await db.insert(ach.achMandates).values({
      organizationId: orgId, noteId, borrowerLeadId: leadId, status, processorAccountId: accountId,
      processorCustomerId: "cus_1", processorPaymentMethodId: "pm_1", processorMandateId: "mandate_1", accountLast4: "6789",
      authorizationText: "I authorize", authorizationTextVersion: "2026-07-29.v1", agreedAt: new Date("2099-01-16T00:00:00Z"),
      agreedByEmail: "bo@example.test", maxAmountCents: 150_000, scheduleDescription: "on the 15th of each month",
    });
  };
  const noteRow = async (id: number) => (await db.select().from(schema.notes).where(d.eq(schema.notes.id, id)))[0];
  const attempts = (id: number) => db.select().from(ach.achDebitAttempts).where(d.eq(ach.achDebitAttempts.noteId, id));
  const paid = async (id: number) =>
    (await db.select().from(schema.payments).where(d.eq(schema.payments.noteId, id))).map((p) => [Number(p.amount), p.transactionId]);
  /** What the lender sees on Today, of one kind. */
  /** Past the hour in which the alert spine holds back a repeat by itself. */
  const hoursPass = () => setSimulatedClockOffset((hoursAhead += 2) * 3_600_000);
  let hoursAhead = 0;
  const told = (type: string, org = orgId) =>
    db.select().from(schema.systemAlerts).where(d.and(d.eq(schema.systemAlerts.organizationId, org), d.eq(schema.systemAlerts.type, type))).orderBy(schema.systemAlerts.id);

  const engine = (beforeClaim?: () => Promise<unknown>) => {
    const submitted: SubmitDebitInput[] = [];
    const claims: number[] = [];
    const store = autopay.dbAchAutopayStore;
    const deps: AchAutopayDeps = {
      ...autopay.liveAchAutopayDeps(),
      store: {
        ...store,
        claimAttempt: async (input) => {
          const claimed = await store.claimAttempt(input);
          claims.push(input.noteId);
          await beforeClaim?.();
          return claimed;
        },
      },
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
      now: () => DUE,
    };
    return { submitted, claims, deps, debit: async (id: number) => autopay.submitDebitForNote(deps, (await noteRow(id)) as AutopayNote, DUE) };
  };

  const send = (type: string, account: string, object: unknown) =>
    service.handleWebhookEvent({ id: `evt_${++n}_${suffix}`, type, account, data: { object } } as unknown as Stripe.Event);
  const checkout = (metadata: Record<string, string>, over: Record<string, unknown> = {}) => ({
    id: `cs_${++n}_${suffix}`, object: "checkout.session", payment_status: "paid", amount_total: 100_000, payment_intent: `pi_cs_${n}_${suffix}`, metadata, ...over,
  });
  const linkSession = (noteId: number, org = orgId, over: Record<string, unknown> = {}) =>
    checkout({ organizationId: String(org), noteId: String(noteId), paymentType: "note_payment" }, over);
  const portalSession = (note: { id: number; accessToken: string | null }, over: Record<string, unknown> = {}) =>
    checkout({ organizationId: String(orgId), noteId: String(note.id), accessToken: String(note.accessToken), type: "borrower_portal_payment" }, over);
  const rentSession = (leaseId: string, over: Record<string, unknown> = {}) =>
    checkout({ organizationId: String(orgId), leaseId, type: "rent_payment" }, over);
  const makeLease = async () => {
    const [property] = await db.insert(schema.properties).values({ organizationId: orgId, apn: `apn-${++n}`, county: "X", state: "MA", sizeAcres: "1" }).returning();
    const [lease] = await db.insert(schema.rentalLeases).values({ organizationId: orgId, propertyId: property.id, startDate: "2026-01-01", monthlyRentCents: 100_000, state: "MA" }).returning();
    await db.insert(schema.rentCharges).values({ organizationId: orgId, leaseId: lease.id, chargedForMonth: "2026-01-01", dueDate: "2026-01-01", amountCents: 100_000, balanceCents: 100_000 });
    return lease.id;
  };
  const rentPaid = async (leaseId: string) =>
    (await db.select().from(schema.rentPayments).where(d.eq(schema.rentPayments.leaseId, leaseId))).map((r) => r.amountCents).sort((a, b) => b - a);

  const signIn = async (noteId: number) => {
    const token = `sess-${++n}-${suffix}`;
    await db.insert(schema.borrowerSessions).values({ noteId, organizationId: orgId, sessionToken: token, email: "bo@example.test", expiresAt: new Date(Date.now() + 3_600_000) });
    return {
      autopay: async () => (await request(app).get("/api/borrower/autopay").set("x-borrower-session", token)).body,
      statement: async () => (await request(app).get("/api/borrower/statements/generate").set("x-borrower-session", token)).body,
      verify: (sessionId: string) => request(app).post("/api/borrower/verify-payment").set("x-borrower-session", token).send({ sessionId }),
    };
  };

  beforeAll(async () => {
    d = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ach = await import("../../shared/schema/ach-autopay");
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    autopay = await import("../../server/services/achAutopay");
    ({ stripeConnectService: service } = await import("../../server/services/stripeConnect"));
    routing = await import("../../server/services/customerMoneyRouting");
    const { registerBorrowerRoutes } = await import("../../server/routes-borrower");
    app = express();
    app.use(express.json());
    registerBorrowerRoutes(app);
    (await import("../../server/routes-integrations")).registerIntegrationRoutes(app);
    (await import("../../server/routes-rent-ledger")).registerRentLedgerRoutes(app);
  });

  // Every test has its own lender, connected to OLD.
  beforeEach(async () => {
    setSimulatedClockOffset((hoursAhead = 0));
    stripe.sessions.clear();
    stripe.down.clear();
    stripe.charges.clear();
    orgId = await makeOrg();
    [{ id: leadId }] = await db.insert(schema.leads).values({ organizationId: orgId, firstName: "Bo", lastName: "Rrower", email: "bo@example.test" }).returning();
    await connect(OLD);
  });

  afterAll(async () => {
    setSimulatedClockOffset(0);
    const { deleteOrgRows } = await import("../helpers/deleteOrgRows");
    await deleteOrgRows(db, orgs).catch(() => undefined);
  });

  // ── A. Autopay stops ────────────────────────────────────────────────────
  it("after a disconnect nothing is debited, and the lender is told once however often the job runs", async () => {
    const note = await makeNote();
    await arm(note.id, OLD);
    await disconnect();
    expect(await told(STOPPED)).toHaveLength(1);
    const run = engine();
    for (let hour = 0; hour < 3; hour++) {
      expect(await run.debit(note.id)).toMatchObject({ status: "refused", reason: "mandate_account_not_connected" });
      hoursPass();
    }
    expect(run.submitted).toEqual([]);
    expect(run.claims).toEqual([]);
    expect(await attempts(note.id)).toEqual([]);
    const [alert, ...more] = await told(STOPPED);
    expect(more).toEqual([]);
    expect(alert.title).toBe("Autopay stopped on 1 note");
    expect(alert.message).toContain(`note #${note.id}`);
  });

  it("the job tells the lender when the account went away some other way", async () => {
    const note = await makeNote();
    await arm(note.id, OLD);
    await storage.deleteOrganizationIntegration(orgId, "stripe_connect");
    expect(await told(STOPPED)).toEqual([]);
    await engine().debit(note.id);
    await engine().debit(note.id);
    expect(await told(STOPPED)).toHaveLength(1);
  });

  it("a lender with no note on autopay is told nothing when they disconnect", async () => {
    await makeNote(orgId, { autoPayEnabled: false });
    await arm((await makeNote(orgId, { autoPayEnabled: false })).id, OLD); // switched off, the authorization still on file
    await disconnect();
    expect(await told(STOPPED)).toEqual([]);
  });

  it("the disconnect lands after the claim: nothing is sent, and the claim is given back", async () => {
    const note = await makeNote();
    await arm(note.id, OLD);
    const run = engine(() => disconnect());
    expect(await run.debit(note.id)).toMatchObject({ status: "refused", reason: "mandate_account_not_connected", attemptNumber: null });
    expect(run.submitted).toEqual([]);
    expect(await attempts(note.id)).toEqual([]);
    expect(await told(STOPPED)).toHaveLength(1);
  });

  it("the same account back resumes autopay; a different one does not until the borrower authorizes it", async () => {
    const note = await makeNote();
    await arm(note.id, OLD);
    await disconnect();
    await connect(NEW);
    expect(await engine().debit(note.id)).toMatchObject({ reason: "mandate_account_not_connected" });
    await connect(OLD);
    const run = engine();
    expect(await run.debit(note.id)).toMatchObject({ status: "submitted" });
    expect(run.submitted).toMatchObject([{ processorAccountId: OLD, amountCents: 100_000 }]);
  });

  it("a debit already sent settles and is recorded after the disconnect", async () => {
    const note = await makeNote();
    await arm(note.id, OLD);
    const run = engine();
    expect(await run.debit(note.id)).toMatchObject({ status: "submitted" });
    await disconnect();
    await autopay.reconcileInFlightDebits({ ...run.deps, now: () => new Date("2099-02-19T12:00:00Z") });
    expect((await attempts(note.id))[0]).toMatchObject({ status: "succeeded" });
    expect(await paid(note.id)).toHaveLength(1);
  });

  it("the borrower is not told autopay is on when it can't run, and is told who has to act", async () => {
    const note = await makeNote();
    await arm(note.id, OLD);
    const portal = await signIn(note.id);
    expect(await portal.autopay()).toMatchObject({ autopayEnabled: true, mandate: { armed: true, accountDisconnected: false } });
    await disconnect();
    const stopped = await portal.autopay();
    expect(stopped).toMatchObject({ autopayEnabled: false, achAvailable: false, mandate: { armed: false, accountDisconnected: true } });
    expect(stopped.statusMessage).toContain("No further payment will be taken from your bank automatically");
    expect(stopped.statusMessage).toContain("Your lender has to set it up again");
    // 2026-12-30: the lender is offered the same account back, so the borrower is told what that does.
    expect(stopped.statusMessage).toContain("If they connect the same account again, autopay starts again with the authorization you already gave. You can withdraw it on this page.");
    expect(JSON.stringify(await portal.statement())).toContain('"autopayEnabled":false');
    await connect(OLD);
    expect(await portal.autopay()).toMatchObject({ autopayEnabled: true, mandate: { armed: true } });
    expect(JSON.stringify(await portal.statement())).toContain('"autopayEnabled":true');
  });

  it("the lender on a new account: the borrower is told to authorize again, and the new authorization is the one shown", async () => {
    const note = await makeNote();
    await arm(note.id, OLD);
    await connect(NEW);
    const { autopayStatusMessage } = await import("../../server/routes-borrower");
    const { getAchMandateSummary } = await import("../../server/services/achMandateSetup");
    const before = await getAchMandateSummary(orgId, note.id);
    expect(before).toMatchObject({ armed: false, accountDisconnected: true, status: "active" });
    const words = autopayStatusMessage({ autopayEnabled: true, mandateStatus: before.status, armed: before.armed, accountDisconnected: before.accountDisconnected, availability: { available: true } });
    expect(words).toContain("authorize your bank account again");
    await arm(note.id, NEW, "pending");
    expect(await getAchMandateSummary(orgId, note.id)).toMatchObject({ armed: false, accountDisconnected: false, status: "pending" });
  });

  it("a bank setup finished after the account changed is refused, and the authorization that works stays", async () => {
    const note = await makeNote();
    await arm(note.id, OLD);
    await db.insert(ach.achMandates).values({
      organizationId: orgId, noteId: note.id, borrowerLeadId: leadId, status: "pending", processorAccountId: NEW, setupReference: `seti_${suffix}`,
      processorCustomerId: "cus_2", authorizationText: "I authorize", authorizationTextVersion: "2026-07-29.v1", agreedAt: new Date("2099-01-16T00:00:00Z"),
      agreedByEmail: "bo@example.test", maxAmountCents: 150_000, scheduleDescription: "on the 15th of each month",
    });
    const { confirmAchMandateSetup } = await import("../../server/services/achMandateSetup");
    const done = await confirmAchMandateSetup({ noteId: note.id, setupReference: `seti_${suffix}` });
    expect(done).toMatchObject({ ok: false, reason: "not_completed" });
    expect(done.ok ? "" : done.message).toContain("changed the account");
    expect(await engine().debit(note.id)).toMatchObject({ status: "submitted" });
  });

  // ── B. Money that still arrives ─────────────────────────────────────────
  it("a payment link, the portal and rent paid on the old account after a disconnect are recorded, once each", async () => {
    const [byLink, byPortal, leaseId] = [await makeNote(), await makeNote(), await makeLease()];
    await disconnect();
    const [link, portal, rent] = [linkSession(byLink.id), portalSession(byPortal), rentSession(leaseId)];
    for (const session of [link, link, portal, portal, rent, rent]) await send("checkout.session.completed", OLD, session);
    expect(await paid(byLink.id)).toEqual([[1000, link.id]]);
    expect(await paid(byPortal.id)).toEqual([[1000, portal.id]]);
    expect(await rentPaid(leaseId)).toEqual([100_000]);
    expect(await told(NOT_RECORDED)).toEqual([]);
  });

  it("an account that was replaced, not disconnected, is remembered too, and so is each one before it", async () => {
    const note = await makeNote();
    await connect(NEW);
    await connect(`${NEW}_3`);
    await connect(`${NEW}_3`);
    expect(await storage.getStripeAccountsEverConnected(orgId)).toEqual([`${NEW}_3`, NEW, OLD]);
    const session = linkSession(note.id);
    await send("checkout.session.completed", OLD, session);
    expect(await paid(note.id)).toEqual([[1000, session.id]]);
  });

  it("an account this lender never had is refused on all three, and nobody is told", async () => {
    const [byLink, byPortal, leaseId] = [await makeNote(), await makeNote(), await makeLease()];
    const other = await makeOrg();
    await connect(STRANGER, other);
    await disconnect(other);
    await disconnect();
    for (const account of [STRANGER, `${STRANGER}_unknown`]) {
      for (const session of [linkSession(byLink.id), linkSession(999_999_999), portalSession(byPortal), portalSession({ id: byPortal.id, accessToken: "gone" }), rentSession(leaseId)]) {
        await send("checkout.session.completed", account, session);
      }
    }
    expect([await paid(byLink.id), await paid(byPortal.id), await rentPaid(leaseId)]).toEqual([[], [], []]);
    expect([await told(NOT_RECORDED), await told(NOT_RECORDED, other)]).toEqual([[], []]);
  });

  it("an account that passed from one lender to another posts to the one each payment names, never across", async () => {
    const mine = await makeNote();
    const other = await makeOrg();
    await disconnect();
    await connect(OLD, other);
    const theirs = await makeNote(other);
    await send("checkout.session.completed", OLD, linkSession(mine.id));
    await send("checkout.session.completed", OLD, linkSession(theirs.id, other));
    // The other lender's note, named under this lender's id.
    await send("checkout.session.completed", OLD, linkSession(theirs.id, orgId));
    expect(await paid(mine.id)).toHaveLength(1);
    expect(await paid(theirs.id)).toHaveLength(1);
  });

  it("two lenders have had the account: a dispute goes to the one whose borrower paid, whoever connected first", async () => {
    const other = await makeOrg();
    await connect(OLD, other);
    for (const org of [orgId, other]) {
      const note = await makeNote(org);
      const session = linkSession(note.id, org);
      stripe.sessions.set(`${OLD}:${session.id}`, session);
      await send("checkout.session.completed", OLD, session);
      const dispute = `dp_${org}_${suffix}`;
      await send("charge.dispute.created", OLD, {
        id: dispute, charge: `ch_${org}`, payment_intent: session.payment_intent, status: "needs_response", reason: "general", amount: 100_000, created: DUE.getTime() / 1000,
      });
      const [row] = await db.select().from(schema.payments).where(d.eq(schema.payments.noteId, note.id));
      expect([row.organizationId, row.disputeId], org === orgId ? "the first lender" : "the second").toEqual([org, dispute]);
    }
  });

  it("the note was deleted meanwhile: one notice with the amount and the note, however often Stripe sends it", async () => {
    const [linked, portaled] = [await makeNote(), await makeNote()];
    await db.update(schema.notes).set({ deletedAt: new Date() }).where(d.inArray(schema.notes.id, [linked.id, portaled.id]));
    await disconnect();
    const session = linkSession(linked.id);
    await send("checkout.session.completed", OLD, session);
    hoursPass();
    await send("checkout.session.completed", OLD, session);
    await send("checkout.session.completed", OLD, portalSession(portaled));
    const alerts = await told(NOT_RECORDED);
    expect(alerts.map((a) => a.title)).toEqual(Array(2).fill("Stripe took a payment we couldn't record"));
    expect(alerts[0].message).toContain(`$1000.00 was paid on your Stripe account for note #${linked.id}`);
    expect(alerts[1].message).toContain(`note #${portaled.id}`);
  });

  it("the lease is gone: one notice. An unpaid session, or one already on the book: none", async () => {
    const gone = "00000000-0000-4000-8000-000000000000";
    const session = rentSession(gone);
    await send("checkout.session.completed", OLD, session);
    await send("checkout.session.completed", OLD, session);
    expect(await told(NOT_RECORDED)).toHaveLength(1);
    await send("checkout.session.completed", OLD, rentSession(gone, { payment_status: "unpaid" }));

    const note = await makeNote();
    const recorded = linkSession(note.id);
    await send("checkout.session.completed", OLD, recorded);
    await db.update(schema.notes).set({ deletedAt: new Date() }).where(d.eq(schema.notes.id, note.id));
    await send("checkout.session.completed", OLD, recorded);
    expect(await told(NOT_RECORDED)).toHaveLength(1);
  });

  it("rent refunded after the disconnect comes off the book, by the event and by asking Stripe", async () => {
    const leaseId = await makeLease();
    const session = rentSession(leaseId);
    await send("checkout.session.completed", OLD, session);
    await disconnect();
    // Another landlord has the account now. The payment is still this one's.
    const other = await makeOrg();
    await connect(OLD, other);
    const { askStripeWhatWentBack } = await import("../../server/services/rental/rentMoneyBack");
    stripe.charges.set(`${OLD}:${session.payment_intent}`, 40_000);
    expect(await askStripeWhatWentBack(orgId, session.payment_intent)).toBe(40_000);
    // Couldn't look is not "nothing went back".
    stripe.down.add(OLD);
    await expect(askStripeWhatWentBack(orgId, session.payment_intent)).rejects.toThrow("no access to that account");
    await send("charge.refunded", OLD, {
      id: `ch_${n}`, payment_intent: session.payment_intent, amount_refunded: 40_000, refunds: { data: [{ created: Date.parse("2026-03-10T17:00:00Z") / 1000 }] },
    });
    expect((await rentPaid(leaseId)).reduce((sum, c) => sum + c, 0)).toBe(60_000);
  });

  it("a former account is a record, never a connection", async () => {
    await disconnect();
    expect(await storage.getOrganizationIntegration(orgId, "stripe_connect")).toBeUndefined();
    expect((await storage.getOrganizationIntegrations(orgId)).map((r) => r.provider)).toEqual([]);
    expect(await storage.findOrganizationIntegrationByCredential("stripe_connect", "stripeConnectAccountId", OLD).then((r) => r?.organizationId)).not.toBe(orgId);
    expect(await routing.resolveOrgCardProcessor(orgId)).toMatchObject({ ok: false });
    expect(await service.getOrganizationConnectStatus(orgId)).toMatchObject({ isConnected: false });
    // Its own name reads as nothing, and it can't be erased or written by hand.
    for (const [method, status] of [["get", 404], ["delete", 404], ["post", 400]] as const) {
      const res = await asOwner(method, "/api/integrations/stripe_connect_former").send({ apiKey: STRANGER, settings: { stripeConnectAccountId: STRANGER } });
      expect([method, res.status]).toEqual([method, status]);
    }
    expect(await storage.getStripeAccountsEverConnected(orgId)).toEqual([OLD]);
    const { getAchMandateSummary, resolveLenderConnectAccount } = await import("../../server/services/achMandateSetup");
    expect(await resolveLenderConnectAccount(orgId)).toMatchObject({ ok: false });
    expect(await getAchMandateSummary(orgId, 0)).toMatchObject({ armed: false, accountDisconnected: false });
  });

  // ── C. The borrower coming back from Stripe ─────────────────────────────
  it("a payment that went through is verified after the lender disconnected, and on a restricted account", async () => {
    const [first, second] = [await makeNote(), await makeNote()];
    const [a, b] = [portalSession(first), portalSession(second)];
    stripe.sessions.set(`${OLD}:${a.id}`, a);
    stripe.sessions.set(`${OLD}:${b.id}`, b);
    stripe.chargesEnabled = false;
    try {
      expect((await (await signIn(first.id)).verify(a.id)).body).toMatchObject({ success: true });
    } finally {
      stripe.chargesEnabled = true;
    }
    await disconnect();
    await connect(NEW);
    expect((await (await signIn(second.id)).verify(b.id)).body).toMatchObject({ success: true });
    expect([await paid(first.id), await paid(second.id)]).toEqual([[[1000, a.id]], [[1000, b.id]]]);
  });

  it("rent checked from the lease page after a disconnect is recorded, and when Stripe can't be asked it says so", async () => {
    const leaseId = await makeLease();
    const session = rentSession(leaseId);
    stripe.sessions.set(`${OLD}:${session.id}`, session);
    await disconnect();
    stripe.down.add(OLD);
    const verify = () => asOwner("post", `/api/leases/${leaseId}/rent-checkout/verify`).send({ sessionId: session.id });
    const unknown = await verify();
    expect([unknown.status, unknown.body.error]).toEqual([503, "PAYMENT_UNCONFIRMED"]);
    expect(unknown.body.message).toContain("can't tell yet whether the tenant paid");
    stripe.down.clear();
    expect((await verify()).body).toMatchObject({ outcome: "posted", amountCents: 100_000 });
    expect(await rentPaid(leaseId)).toEqual([100_000]);
  });

  it("when Stripe can't be asked, the answer says neither that a card was charged nor that it wasn't", async () => {
    const note = await makeNote();
    const session = portalSession(note);
    const portal = await signIn(note.id);
    const check = async () => {
      const res = await portal.verify(session.id);
      expect(res.status).toBe(503);
      expect(res.body.error).toBe("PAYMENT_UNCONFIRMED");
      expect(res.body.message).toContain("can't tell yet whether it went through");
      expect(res.body.message).toContain("Please don't pay again");
      expect(res.body.message.toLowerCase()).not.toMatch(/no card was charged|not charged|was charged/);
    };
    stripe.down.add(OLD);
    await check();
    // Nothing connected and nothing found is not "you did not pay" either.
    stripe.down.clear();
    await disconnect();
    await check();
    expect(await paid(note.id)).toEqual([]);
  });
});
