/**
 * A lender's payment link, through the routes the finance screen calls, on a
 * real database, with Stripe kept in memory (tests/helpers/fakeConnectStripe).
 *
 * Before: the link always asked for a full monthly payment, for any note, as
 * many times as anyone opened it, and the last one stayed payable beside the
 * new one.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import type Stripe from "stripe";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { FakeConnectStripe } from "../helpers/fakeConnectStripe";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("notePaymentLink.realdb.test.ts");
process.env.STRIPE_SECRET_KEY ??= "stubbed";

const seam = vi.hoisted(() => ({ stripe: null as unknown as { client: () => object } }));
vi.mock("stripe", () => ({
  default: class {
    constructor() {
      return seam.stripe.client();
    }
  },
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/eventMeshPublisher", () => ({ eventMeshPublisher: { publish: async () => undefined } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Request & { user?: unknown }, _res: Response, next: NextFunction) => {
    const id = req.header("x-test-user");
    (req as unknown as { user: unknown }).user = { id, email: `${id}@pay-links.test` };
    next();
  },
}));

const DAY = 24 * 60 * 60 * 1000;

describe.runIf(realDbAvailable)("a lender's payment link", () => {
  const tag = `npl${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const ownerId = `${tag}-owner`;
  const account = `acct_${tag}`;
  let stripe: FakeConnectStripe;
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let service: typeof import("../../server/services/stripeConnect").stripeConnectService;
  let orgId = 0;
  let leadId = 0;
  let n = 0;

  const makeNote = async (over: Record<string, unknown> = {}) => {
    const next = new Date(Date.now() + 10 * DAY);
    const [note] = await db
      .insert(schema.notes)
      .values({
        organizationId: orgId, borrowerId: leadId, originalPrincipal: "20000.00", currentBalance: "10000.00",
        interestRate: "6.00", termMonths: 60, monthlyPayment: "500.00", startDate: new Date(Date.now() - 400 * DAY),
        firstPaymentDate: new Date(Date.now() - 370 * DAY), nextPaymentDate: next, status: "active", atrExemptionCode: "legacy", ...over,
      } as never)
      .returning();
    return note.id;
  };
  const noteRow = async (id: number) => (await db.select().from(schema.notes).where(orm.eq(schema.notes.id, id)))[0];
  const paymentRows = (id: number) => db.select().from(schema.payments).where(orm.eq(schema.payments.noteId, id));
  const as = (r: request.Test) => r.set("x-test-user", ownerId);
  const link = (id: number) => as(request(app).get(`/api/stripe/connect/payment-link/${id}`));
  const asks = (id: number) => as(request(app).get(`/api/stripe/connect/payment-link/${id}/amount`));
  const record = (id: number, amount: string) =>
    as(request(app).post("/api/payments").set("Idempotency-Key", `${tag}-${++n}`).send({ noteId: id, amount, paymentMethod: "check" }));
  /** What the borrower would be charged by opening the link now. */
  const charge = (linkId: string) => stripe.open(linkId)?.amount_total ?? null;
  const webhook = (type: string, session: unknown) =>
    service.handleWebhookEvent({ id: `evt_${++n}`, type, account, data: { object: session } } as unknown as Stripe.Event);

  beforeAll(async () => {
    const express = (await import("express")).default;
    stripe = new FakeConnectStripe();
    seam.stripe = stripe;
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    ({ stripeConnectService: service } = await import("../../server/services/stripeConnect"));
    app = express();
    app.use(express.json());
    (await import("../../server/routes-billing")).registerBillingRoutes(app);
    (await import("../../server/routes-finance")).registerFinanceRoutes(app);
    const [org] = await db.insert(schema.organizations).values({ name: `${tag}-org`, slug: `${tag}-org`, ownerId, timezone: "America/Denver", subscriptionTier: "scale" } as never).returning();
    orgId = org.id;
    await db.insert(schema.teamMembers).values({ organizationId: orgId, userId: ownerId, role: "owner", isActive: true } as never);
    await db.insert(schema.organizationIntegrations).values({ organizationId: orgId, provider: "stripe_connect", isEnabled: true, credentials: { stripeConnectAccountId: account } } as never);
    const [lead] = await db.insert(schema.leads).values({ organizationId: orgId, firstName: "Bo", lastName: "Rrower" } as never).returning();
    leadId = lead.id;
  }, 180_000);

  beforeEach(() => {
    stripe = new FakeConnectStripe();
    seam.stripe = stripe;
  });

  afterAll(async () => {
    // audit_log is hash-chained and stays; its organization then stays as an empty shell.
    if (orgId) await deleteOrgRows(db, [orgId]).catch(() => undefined);
  }, 180_000);

  it("asks a borrower who owes $120.60 for $120.60, not the monthly $500", async () => {
    const id = await makeNote({ currentBalance: "120.00" });
    expect((await asks(id)).body).toMatchObject({ amountCents: 12_060, refusal: null });
    expect(stripe.accountsAsked).toEqual([]);
    const res = await link(id);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ amount: 120.6, amountCents: 12_060 });
    expect(charge(res.body.paymentLinkId)).toBe(12_060);
  });

  it("asks for the rest of an installment that is part paid", async () => {
    const id = await makeNote();
    expect((await record(id, "200")).status).toBeLessThan(300);
    const res = await link(id);
    expect(charge(res.body.paymentLinkId)).toBe(30_000);
    expect((await asks(id)).body).toMatchObject({ amountCents: 30_000, alreadyPaidCents: 20_000 });
  });

  it.each(["paid_off", "sold", "foreclosed", "pending"])("makes no link for a note that is %s, and says why", async (status) => {
    const id = await makeNote({ status });
    const res = await link(id);
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/isn't taking payments/);
    expect((await asks(id)).body.refusal).toEqual({ reason: "note_not_taking_payments", message: res.body.message });
    expect(stripe.links.size).toBe(0);
  });

  // The staging smoke pays a note through its link. It made the note and asked
  // for the link without originating it, which works on no lender's note.
  it("the staging smoke's own note takes a link for one monthly payment once it is originated", async () => {
    // @ts-expect-error — plain ESM script module with no type declarations
    const { fixtureNoteCreateBody, fixtureOriginateBody } = await import("../../scripts/lib/stripe-land-smoke-cleanup.mjs");
    const created = await as(request(app).post("/api/notes").send(fixtureNoteCreateBody()));
    expect(created.status).toBe(201);
    const id = created.body.id;
    expect((await link(id)).status).toBe(400);
    const originated = await as(request(app).post(`/api/notes/${id}/originate`).send(fixtureOriginateBody()));
    expect(originated.status).toBe(200);
    const res = await link(id);
    expect(res.status).toBe(200);
    expect(res.body.paymentLink).toMatch(/^https:/);
    expect(res.body.amountCents).toBe(Math.round(Number((await noteRow(id)).monthlyPayment) * 100));
    expect(charge(res.body.paymentLinkId)).toBe(68_710);
  });

  it("makes no link while an autopay debit is clearing", async () => {
    const id = await makeNote();
    const [mandate] = await db.insert(schema.achMandates).values({
      organizationId: orgId, noteId: id, authorizationText: "Test", authorizationTextVersion: "test", agreedAt: new Date(), agreedByEmail: "bo@example.test",
      maxAmountCents: 50_000, scheduleDescription: "monthly", status: "active",
    } as never).returning();
    await db.insert(schema.achDebitAttempts).values({
      organizationId: orgId, noteId: id, mandateId: mandate.id, periodKey: "2026-12-15", idempotencyKey: `${tag}-ach`, amountCents: 50_000, dueDate: new Date(), status: "processing",
    } as never);
    const res = await link(id);
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/autopay debit/);
    expect(stripe.links.size).toBe(0);
  });

  it("takes one card payment, on the lender's own account, and no second", async () => {
    const id = await makeNote();
    const res = await link(id);
    const made = stripe.links.get(res.body.paymentLinkId)!;
    expect(made.params.payment_method_types).toEqual(["card"]);
    const page = stripe.open(made.id)!;
    expect(stripe.pay(page.id)).toBe(true);
    expect(stripe.open(made.id)).toBeNull();
    expect(new Set(stripe.accountsAsked)).toEqual(new Set([account]));
  });

  it("hands back the same link while it asks for the same amount", async () => {
    const id = await makeNote();
    const first = await link(id);
    const again = await link(id);
    expect(again.body).toMatchObject({ paymentLink: first.body.paymentLink, reused: true });
    expect(stripe.links.size).toBe(1);
  });

  it("turns the old link off when the amount has changed, with the pages opened from it", async () => {
    const id = await makeNote();
    const first = await link(id);
    stripe.open(first.body.paymentLinkId);
    await db.update(schema.notes).set({ monthlyPayment: "450.00" }).where(orm.eq(schema.notes.id, id));
    const second = await link(id);
    expect(second.body.amountCents).toBe(45_000);
    expect(stripe.payable()).toEqual([second.body.paymentLinkId]);
  });

  it("two clicks at once leave one link, and both clicks show it", async () => {
    const id = await makeNote();
    // Both clicks have read the note and are about to make a link.
    let waiting = 0;
    let release!: () => void;
    const both = new Promise<void>((r) => (release = r));
    stripe.beforeCreate = async () => {
      if (++waiting === 2) release();
      await both;
    };
    const [a, b] = await Promise.all([link(id), link(id)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(stripe.links.size).toBe(2);
    expect(stripe.payable()).toHaveLength(1);
    expect(a.body.paymentLinkId).toBe(b.body.paymentLinkId);
    expect(stripe.payable()).toEqual([(await noteRow(id)).paymentLinkId]);
  });

  it("a payment recorded while the link is being made is taken off what it asks for", async () => {
    const id = await makeNote();
    stripe.beforeCreate = async () => {
      stripe.beforeCreate = async () => undefined;
      expect((await record(id, "200")).status).toBeLessThan(300);
    };
    const res = await link(id);
    expect(res.body.amountCents).toBe(30_000);
    expect(stripe.payable()).toEqual([res.body.paymentLinkId]);
  });

  it("a link paid a moment ago is recorded once, and no new link is made", async () => {
    const id = await makeNote();
    const first = await link(id);
    const page = stripe.open(first.body.paymentLinkId)!;
    stripe.pay(page.id);
    const res = await link(id);
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/\$500\.00 .*just come in/);
    expect(stripe.links.size).toBe(1);
    await webhook("checkout.session.completed", stripe.sessions.get(page.id));
    expect(await paymentRows(id)).toHaveLength(1);
  });

  it("a link paid while it is being replaced is recorded, and not replaced", async () => {
    const id = await makeNote();
    const first = await link(id);
    stripe.open(first.body.paymentLinkId);
    await db.update(schema.notes).set({ monthlyPayment: "450.00" }).where(orm.eq(schema.notes.id, id));
    stripe.beforeExpire = (s) => void stripe.pay(s);
    expect((await link(id)).status).toBe(409);
    expect((await paymentRows(id)).map((p) => Number(p.amount))).toEqual([500]);
    expect(stripe.payable()).toEqual([]);
  });

  describe("when autopay is about to take the same payment", () => {
    /** A note due today with autopay set up, and a stand-in for the bank that keeps what it was asked for. */
    async function autopayNote() {
      const id = await makeNote({ autoPayEnabled: true, nextPaymentDate: new Date(), lateFee: "0" });
      await db.insert(schema.achMandates).values({
        organizationId: orgId, noteId: id, borrowerLeadId: leadId, authorizationText: "Test", authorizationTextVersion: "test", agreedAt: new Date(),
        agreedByEmail: "bo@example.test", maxAmountCents: 60_000, scheduleDescription: "monthly", status: "active", processorAccountId: account,
        processorCustomerId: "cus_1", processorPaymentMethodId: "pm_1", processorMandateId: "mandate_1", accountLast4: "6789",
      } as never);
      return id;
    }
    async function runAutopay(id: number, beforeBank: () => void = () => undefined) {
      const autopay = await import("../../server/services/achAutopay");
      const taken: number[] = [];
      const deps: import("../../server/services/achAutopay").AchAutopayDeps = {
        ...autopay.liveAchAutopayDeps(),
        processor: {
          ...autopay.stripeAchProcessor,
          submitDebit: async (i) => {
            beforeBank();
            taken.push(i.amountCents);
            return { ok: true, paymentIntentId: `pi_ach_${tag}_${++n}`, state: { state: "pending" } };
          },
        },
        tellLender: async () => undefined,
        tellLenderNotRecorded: async () => undefined,
        isSimulated: () => false,
        now: () => new Date(),
      };
      const outcome = await autopay.submitDebitForNote(deps, (await deps.store.getNote(id))!, new Date());
      return { outcome, taken };
    }
    const attempts = (id: number) => db.select().from(schema.achDebitAttempts).where(orm.eq(schema.achDebitAttempts.noteId, id));

    it("the link and the page opened from it are off before the bank is asked", async () => {
      const id = await autopayNote();
      const res = await link(id);
      const page = stripe.open(res.body.paymentLinkId)!;
      let payable: string[] | null = null;
      const { outcome, taken } = await runAutopay(id, () => (payable = stripe.payable()));
      expect(outcome).toMatchObject({ status: "submitted" });
      expect(payable).toEqual([]);
      expect(taken).toEqual([50_000]);
      expect(stripe.pay(page.id), "the borrower can't pay it a second time").toBe(false);
      expect((await noteRow(id)).paymentLinkId).toBeNull();
      expect((await link(id)).status, "and no new one is made while the debit clears").toBe(409);
    });

    it.each(["paid a moment ago", "paid as it is turned off"])("a link %s is recorded, and nothing is debited", async (when) => {
      const id = await autopayNote();
      const page = stripe.open((await link(id)).body.paymentLinkId)!;
      if (when === "paid a moment ago") stripe.pay(page.id);
      else stripe.beforeExpire = (s) => void stripe.pay(s);
      const { outcome, taken } = await runAutopay(id);
      expect(outcome).toMatchObject({ status: "refused", reason: "payment_link_in_progress" });
      expect(taken).toEqual([]);
      expect((await paymentRows(id)).map((p) => Number(p.amount))).toEqual([500]);
      expect(await attempts(id)).toEqual([]);
      // The month is paid: the next run has nothing to take.
      expect((await runAutopay(id)).taken).toEqual([]);
    });

    it("a payment its webhook records while the link is being turned off is seen, and not taken again", async () => {
      const id = await autopayNote();
      const page = stripe.open((await link(id)).body.paymentLinkId)!;
      const { postBorrowerPortalCheckoutPayment } = await import("../../server/services/borrower/portalPaymentPosting");
      const live = stripe.client();
      const recorded = vi.fn();
      const client = live as unknown as { paymentLinks: { update: (...a: unknown[]) => Promise<unknown> } };
      const update = client.paymentLinks.update;
      client.paymentLinks.update = async (...a) => {
        stripe.pay(page.id);
        const done = await postBorrowerPortalCheckoutPayment({ note: await noteRow(id), stripeSession: stripe.sessions.get(page.id) as never, source: "payment_link" });
        recorded(done.outcome);
        return update(...a);
      };
      seam.stripe = { client: () => live };
      const { outcome, taken } = await runAutopay(id);
      expect(recorded).toHaveBeenCalledWith("posted");
      expect(outcome).toMatchObject({ status: "refused", reason: "installment_paid_meanwhile" });
      expect(taken).toEqual([]);
      expect(await paymentRows(id)).toHaveLength(1);
      expect(await attempts(id)).toEqual([]);
    });

    it("a paid page that can't be recorded is reported, not passed over: nothing is debited and the link stays named", async () => {
      const id = await autopayNote();
      const page = stripe.open((await link(id)).body.paymentLinkId)!;
      stripe.pay(page.id);
      page.metadata.noteId = String(id + 1); // so the ledger won't take it for this note
      const { outcome, taken } = await runAutopay(id);
      expect(outcome).toMatchObject({ status: "refused", reason: "payment_link_unverified" });
      expect(taken).toEqual([]);
      expect(await paymentRows(id)).toEqual([]);
      expect(await attempts(id)).toEqual([]);
      expect((await noteRow(id)).paymentLinkId, "so the next run looks at the page again").not.toBeNull();
    });

    it("waits for a bank payment on an older link, and when Stripe doesn't answer", async () => {
      const id = await autopayNote();
      const page = stripe.open((await link(id)).body.paymentLinkId)!;
      Object.assign(page, { status: "complete", payment_intent: { id: "pi_bank", status: "processing" } });
      const clearing = await runAutopay(id);
      expect(clearing).toMatchObject({ outcome: { status: "refused", reason: "payment_link_in_progress" }, taken: [] });
      expect((await noteRow(id)).paymentLinkId, "still named, so the next run asks again").not.toBeNull();
      stripe.down = true;
      expect(await runAutopay(id)).toMatchObject({ outcome: { status: "refused", reason: "payment_link_unverified" }, taken: [] });
      expect(await attempts(id)).toEqual([]);
      // The bank payment failed: the installment is still owed, and autopay takes it.
      stripe.down = false;
      Object.assign(page, { payment_intent: { id: "pi_bank", status: "requires_payment_method" } });
      expect((await runAutopay(id)).taken).toEqual([50_000]);
    });
  });

  it("closes a card page left open in the portal, and waits for one that is paid", async () => {
    const id = await makeNote();
    const metadata = { type: "borrower_portal_payment", noteId: String(id), organizationId: String(orgId) };
    stripe.addSession({ id: `cs_${tag}_open`, amount_total: 50_000, metadata });
    await db.update(schema.notes).set({ pendingCheckoutSessionId: `cs_${tag}_open` }).where(orm.eq(schema.notes.id, id));
    const res = await link(id);
    expect(res.status).toBe(200);
    expect(stripe.payable()).toEqual([res.body.paymentLinkId]);

    const other = await makeNote();
    stripe.addSession({ id: `cs_${tag}_paid`, amount_total: 50_000, metadata: { ...metadata, noteId: String(other) } });
    stripe.pay(`cs_${tag}_paid`);
    await db.update(schema.notes).set({ pendingCheckoutSessionId: `cs_${tag}_paid` }).where(orm.eq(schema.notes.id, other));
    expect((await link(other)).status).toBe(409);
    expect(await paymentRows(other)).toHaveLength(1);
  });

  it("recording a payment by hand turns the link off", async () => {
    const id = await makeNote();
    const res = await link(id);
    stripe.open(res.body.paymentLinkId);
    await record(id, "500");
    await vi.waitFor(() => expect(stripe.payable()).toEqual([]), 10_000);
    await vi.waitFor(async () => expect((await noteRow(id)).paymentLinkId).toBeNull(), 10_000);
  });

  it("when Stripe can't be reached the note keeps naming the link, and the next one turns it off", async () => {
    const id = await makeNote();
    const res = await link(id);
    stripe.down = true;
    await record(id, "200");
    const { logger } = await import("../../server/utils/logger");
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/could not turn off/), expect.anything()), 10_000);
    stripe.down = false;
    expect((await noteRow(id)).paymentLinkId).toBe(res.body.paymentLinkId);
    const next = await link(id);
    expect(stripe.payable()).toEqual([next.body.paymentLinkId]);
  });

  it.each([
    ["marked paid off", { status: "paid_off" }],
    ["given a new payment", { monthlyPayment: "450.00" }],
  ])("a note %s turns its link off", async (_what, patch) => {
    const id = await makeNote();
    await link(id);
    expect((await as(request(app).put(`/api/notes/${id}`).send(patch))).status).toBe(200);
    await vi.waitFor(() => expect(stripe.payable()).toEqual([]), 10_000);
  });

  it("a deleted note turns its link off, and an edit that changes nothing owed keeps it", async () => {
    const id = await makeNote();
    const res = await link(id);
    expect((await as(request(app).put(`/api/notes/${id}`).send({ monthlyPayment: "500.00" }))).status).toBe(200);
    expect((await link(id)).body.paymentLinkId).toBe(res.body.paymentLinkId);
    expect((await as(request(app).delete(`/api/notes/${id}`))).status).toBe(204);
    await vi.waitFor(() => expect(stripe.payable()).toEqual([]), 10_000);
  });

  describe("when the lender disconnects Stripe", () => {
    const disconnect = () => as(request(app).post("/api/stripe/connect/disconnect").send({}));
    beforeEach(async () => {
      await db.update(schema.notes).set({ paymentLinkId: null }).where(orm.eq(schema.notes.organizationId, orgId));
      return () => service.saveConnectedAccount(orgId, account);
    });

    it("every link a borrower was sent stops working, on that account, and a page already open is closed", async () => {
      const ids = [await makeNote(), await makeNote(), await makeNote()];
      const links: string[] = [];
      for (let i = 0; i < 10; i++) {
        stripe.links.set(`plink_more_${i}`, { id: `plink_more_${i}`, active: true, metadata: {} });
        await makeNote({ paymentLinkId: `plink_more_${i}` });
      }
      for (const id of ids) links.push((await link(id)).body.paymentLinkId);
      const page = stripe.open(links[0])!;
      await db.update(schema.notes).set({ deletedAt: new Date() }).where(orm.eq(schema.notes.id, ids[2]));
      const [other] = await db.insert(schema.organizations).values({ name: `${tag}-other`, slug: `${tag}-other`, ownerId: `${tag}-other` } as never).returning();
      stripe.links.set("plink_not_ours", { id: "plink_not_ours", active: true, metadata: {} });
      const theirs = await makeNote({ organizationId: other.id, borrowerId: null, paymentLinkId: "plink_not_ours" });
      stripe.accountsAsked = [];

      const res = await disconnect();
      expect([res.status, res.body]).toEqual([200, { success: true, paymentLinksStillOn: 0, paymentLinksChecked: true }]);
      expect(stripe.payable()).toEqual(["plink_not_ours"]);
      expect(stripe.sessions.get(page.id)!.status).toBe("expired");
      expect(new Set(stripe.accountsAsked)).toEqual(new Set([account]));
      for (const id of ids.slice(0, 2)) expect((await noteRow(id)).paymentLinkId).toBeNull();
      expect((await noteRow(theirs)).paymentLinkId).toBe("plink_not_ours");
      await deleteOrgRows(db, [other.id]);
    });

    it("Stripe can't be reached: it still disconnects, says how many links may still be on, and the note keeps naming its link", async () => {
      const [a, b] = [await makeNote(), await makeNote()];
      const kept = (await link(a)).body.paymentLinkId;
      await link(b);
      stripe.down = true;
      const res = await disconnect();
      expect([res.status, res.body]).toEqual([200, { success: true, paymentLinksStillOn: 2, paymentLinksChecked: false }]);
      expect((await noteRow(a)).paymentLinkId).toBe(kept);
      stripe.down = false;
      expect((await link(a)).status, "no new link without an account").toBeGreaterThanOrEqual(400);
      expect((await disconnect()).body, "nothing connected any more").toEqual({ success: true, paymentLinksStillOn: 0, paymentLinksChecked: true });
    });

    it("links no note names, from before notes kept track, stop working too; another lender's do not", async () => {
      const id = await makeNote();
      const put = (name: string, metadata: Record<string, string>) => stripe.links.set(name, { id: name, active: true, metadata });
      // More than Stripe lists in one go.
      for (let i = 0; i < 101; i++) put(`plink_older_${i}`, { organizationId: String(orgId), noteId: String(id), paymentType: "note_payment" });
      put("plink_not_ours", { organizationId: String(orgId + 1), noteId: String(id), paymentType: "note_payment" });
      put("plink_made_by_hand", {});
      const page = stripe.open("plink_older_100")!;
      stripe.accountsAsked = [];
      expect((await disconnect()).body).toEqual({ success: true, paymentLinksStillOn: 0, paymentLinksChecked: true });
      expect(stripe.payable()).toEqual(["plink_not_ours", "plink_made_by_hand"]);
      expect(stripe.sessions.get(page.id)!.status).toBe("expired");
      expect(new Set(stripe.accountsAsked)).toEqual(new Set([account]));
    });

    it("counts each link Stripe won't turn off once, whether or not a note names it", async () => {
      const id = await makeNote();
      const named = (await link(id)).body.paymentLinkId;
      stripe.links.set("plink_older", { id: "plink_older", active: true, metadata: { organizationId: String(orgId), noteId: String(id) } });
      stripe.stuckLinks = new Set([named, "plink_older"]);
      expect((await disconnect()).body).toEqual({ success: true, paymentLinksStillOn: 2, paymentLinksChecked: true });
      stripe.stuckLinks = new Set();
    });

    it("a link paid just before is left for its own message to record", async () => {
      const id = await makeNote();
      const linkId = (await link(id)).body.paymentLinkId;
      const page = stripe.open(linkId)!;
      Object.assign(page, { status: "complete", payment_status: "paid", payment_intent: `pi_${tag}_last` });
      expect((await disconnect()).body.paymentLinksStillOn).toBe(0);
      expect(await paymentRows(id)).toHaveLength(0);
      await webhook("checkout.session.completed", page);
      expect((await paymentRows(id)).map((r) => Number(r.amount))).toEqual([500]);
    });
  });

  describe("links made before notes kept track of them", () => {
    const older = (id: number, name: string, over: Record<string, unknown> = {}) =>
      stripe.links.set(name, { id: name, url: `https://buy.example/${name}`, active: true, asks: 50_000, metadata: { organizationId: String(orgId), noteId: String(id), paymentType: "note_payment" }, ...over });

    it("are turned off when a new one is made; other notes' links are left alone", async () => {
      const id = await makeNote();
      // More links on than Stripe lists in one go, all of them another note's but the last.
      for (let i = 0; i < 100; i++) older(id + 1, `plink_other_${i}`);
      older(id, "plink_older");
      const res = await link(id);
      expect(stripe.payable()).toHaveLength(101);
      expect(stripe.payable()).toContain(res.body.paymentLinkId);
      expect(stripe.payable()).not.toContain("plink_older");
    });

    it("block a new one while a bank payment made on them is clearing", async () => {
      const id = await makeNote();
      older(id, "plink_older");
      stripe.addSession({ id: "cs_bank", payment_link: "plink_older", status: "complete", payment_status: "unpaid", payment_intent: { id: "pi_bank", status: "processing" } });
      const res = await link(id);
      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/on its way/);
      expect(stripe.links.size).toBe(1);
    });

    const bankPayment = async (over: Record<string, unknown>, openedDaysAgo: number) => {
      const id = await makeNote({ lateFee: "25.00", gracePeriodDays: 1, nextPaymentDate: new Date(Date.now() - 4 * DAY), ...over });
      // 02:00 UTC is still the day before in the lender's Denver.
      const opened = new Date(Date.now() - openedDaysAgo * DAY);
      opened.setUTCHours(2, 0, 0, 0);
      await webhook("checkout.session.async_payment_succeeded", {
        id: `cs_${tag}_bank_${id}`, created: opened.getTime() / 1000, amount_total: 50_000, payment_status: "paid",
        metadata: { organizationId: String(orgId), noteId: String(id), paymentType: "note_payment" },
      });
      const [row] = await paymentRows(id);
      const { lateFeeAssessments } = await import("../../shared/schema/reg-z");
      const fees = await db.select().from(lateFeeAssessments).where(orm.and(orm.eq(lateFeeAssessments.organizationId, orgId), orm.eq(lateFeeAssessments.loanId, String(id))));
      return { row, fees, opened };
    };

    it("a bank payment is dated by the day it was made, in the lender's zone, and is not late for taking days to clear", async () => {
      const { row, fees, opened } = await bankPayment({}, 6);
      const denverDay = new Date(opened.getTime() - DAY).toISOString().slice(0, 10);
      expect(new Date(row.paymentDate).toISOString().slice(0, 10)).toBe(denverDay);
      expect(fees).toEqual([]);
    });

    it("a bank payment made after the grace period is still late", async () => {
      const { fees } = await bankPayment({ nextPaymentDate: new Date(Date.now() - 12 * DAY) }, 6);
      expect(fees).toHaveLength(1);
    });

    it("a payment is never dated before the note began", async () => {
      const { row } = await bankPayment({ startDate: new Date(Date.now() - 2 * DAY) }, 6);
      expect(Date.now() - new Date(row.paymentDate).getTime()).toBeLessThan(60_000);
    });
  });
});
