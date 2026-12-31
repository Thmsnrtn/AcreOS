/**
 * A lender's payment link for a borrower several payments behind: the borrower
 * pays one, or everything due (founder decision 2026-12-30). The real routes
 * and the real webhook on a real database, with Stripe kept in memory
 * (tests/helpers/fakeConnectStripe).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import type Stripe from "stripe";
import request from "supertest";
import { addMonths } from "../../server/utils/dateUtils";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { FakeConnectStripe } from "../helpers/fakeConnectStripe";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("notePaymentChoice.realdb.test.ts");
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
    (req as unknown as { user: unknown }).user = { id, email: `${id}@pay-choice.test` };
    next();
  },
}));

const DAY = 24 * 60 * 60 * 1000;

describe.runIf(realDbAvailable)("a payment link for a borrower several payments behind", () => {
  const tag = `npc${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const ownerId = `${tag}-owner`;
  const account = `acct_${tag}`;
  let stripe: FakeConnectStripe;
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let service: typeof import("../../server/services/stripeConnect").stripeConnectService;
  /** Put the lender's Stripe connection back after a test took it away. */
  const connectStripeAgain = async () => {
    const { storage } = await import("../../server/storage");
    await storage.upsertOrganizationIntegration({ organizationId: orgId, provider: "stripe_connect", isEnabled: true, credentials: { stripeConnectAccountId: account } });
  };
  let orgId = 0;
  let leadId = 0;
  let n = 0;

  /** Due two months and three days ago: three payments are due, and the oldest carries a late fee. */
  const DUE = addMonths(new Date(Math.floor(Date.now() / DAY) * DAY - 3 * DAY), -2);
  const ONE = 52_500;
  const ALL = 152_500;

  const makeNote = async (over: Record<string, unknown> = {}) => {
    const [note] = await db
      .insert(schema.notes)
      .values({
        organizationId: orgId, borrowerId: leadId, originalPrincipal: "20000.00", currentBalance: "10000.00",
        interestRate: "6.00", termMonths: 60, monthlyPayment: "500.00", startDate: new Date(Date.now() - 400 * DAY),
        firstPaymentDate: new Date(Date.now() - 370 * DAY), nextPaymentDate: DUE, status: "active", atrExemptionCode: "legacy",
        lateFee: "25.00", gracePeriodDays: 10, ...over,
      } as never)
      .returning();
    return note.id;
  };
  const noteRow = async (id: number) => (await db.select().from(schema.notes).where(orm.eq(schema.notes.id, id)))[0];
  const paymentRows = (id: number) =>
    db.select().from(schema.payments).where(orm.eq(schema.payments.noteId, id)).orderBy(schema.payments.id);
  const as = (r: request.Test) => r.set("x-test-user", ownerId);
  const link = (id: number) => as(request(app).get(`/api/stripe/connect/payment-link/${id}`));
  const record = (id: number, amount: string) =>
    as(request(app).post("/api/payments").set("Idempotency-Key", `${tag}-${++n}`).send({ noteId: id, amount, paymentMethod: "check" }));
  const webhook = (session: unknown, on = account) =>
    service.handleWebhookEvent({ id: `evt_${++n}`, type: "checkout.session.completed", account: on, data: { object: session } } as unknown as Stripe.Event);
  const alerts = (type: string) =>
    db.select().from(schema.systemAlerts).where(orm.and(orm.eq(schema.systemAlerts.organizationId, orgId), orm.eq(schema.systemAlerts.type, type)));

  /** The address the lender sends, as this server sees it. */
  const pathOf = (res: request.Response) => new URL(res.body.paymentLink).pathname;
  const open = (path: string) => request(app).get(path);
  const press = (path: string, paying: "payment" | "catch_up", shown: number | string) =>
    request(app).post(path).type("form").send({ paying, shown: String(shown) });
  /** The page Stripe would show for an answer that sends the borrower on. */
  const cardPage = (res: request.Response) => {
    expect(res.status, res.text).toBe(303);
    return [...stripe.sessions.values()].find((s) => s.url === res.headers.location)!;
  };
  const monthsOn = (count: number) => addMonths(DUE, count).toISOString();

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
    app.use(express.urlencoded({ extended: false }));
    (await import("../../server/routes-billing")).registerBillingRoutes(app);
    (await import("../../server/routes-finance")).registerFinanceRoutes(app);
    (await import("../../server/routes-borrower")).registerBorrowerRoutes(app);
    const [org] = await db.insert(schema.organizations).values({ name: `${tag} <Lending> & Co`, slug: `${tag}-org`, ownerId, timezone: "America/Denver" } as never).returning();
    orgId = org.id;
    await db.insert(schema.teamMembers).values({ organizationId: orgId, userId: ownerId, role: "owner", isActive: true } as never);
    await db.insert(schema.organizationIntegrations).values({ organizationId: orgId, provider: "stripe_connect", isEnabled: true, credentials: { stripeConnectAccountId: account } } as never);
    const [lead] = await db.insert(schema.leads).values({ organizationId: orgId, firstName: "Quillon", lastName: "Zabriskie" } as never).returning();
    leadId = lead.id;
  }, 180_000);

  beforeEach(async () => {
    stripe = new FakeConnectStripe();
    seam.stripe = stripe;
    (await import("../../server/middleware/rateLimit")).clearRateLimitStore();
  });

  afterAll(async () => {
    // audit_log is hash-chained and stays; its organization then stays as an empty shell.
    if (orgId) await deleteOrgRows(db, [orgId]).catch(() => undefined);
  }, 180_000);

  it("shows both amounts, the ones the borrower portal shows, and makes nothing at Stripe", async () => {
    const id = await makeNote();
    const { borrowerAmountDueNow } = await import("../../server/services/borrower/portalView");
    const { amountDue } = await borrowerAmountDueNow(await noteRow(id));
    expect(amountDue).toMatchObject({ paymentCents: ONE, catchUp: { installments: 3, amountCents: ALL } });
    const res = await link(id);
    expect(res.body).toMatchObject({ amountCents: ONE, catchUp: { installments: 3, amountCents: ALL }, reused: false });
    expect((await as(request(app).get(`/api/stripe/connect/payment-link/${id}/amount`))).body.catchUp).toEqual({ installments: 3, amountCents: ALL });
    const page = await open(pathOf(res));
    expect(page.status).toBe(200);
    expect(page.text).toContain("Pay $525.00");
    expect(page.text).toContain("Pay $1,525.00");
    expect(stripe.payable()).toEqual([]);
    expect(stripe.sessions.size + stripe.links.size).toBe(0);
  });

  it("shows nothing private, and lets the form reach Stripe", async () => {
    const id = await makeNote();
    const page = await open(pathOf(await link(id)));
    for (const secret of ["Quillon", "Zabriskie", "10000", "10,000", "6.00", DUE.toISOString().slice(0, 10), "3 payments", "installment"]) {
      expect(page.text, secret).not.toContain(secret);
    }
    expect(page.text).toContain("&lt;Lending&gt; &amp; Co");
    expect(page.text).not.toContain("<Lending>");
    expect(page.headers["cache-control"]).toBe("no-store");
    expect(page.headers["referrer-policy"]).toBe("no-referrer");
    expect(page.headers["content-security-policy"]).toMatch(/form-action 'self' https:/);
    expect(page.headers["content-security-policy"]).toMatch(/default-src 'none'.*frame-ancestors 'none'/);
  });

  it.each([
    { paying: "payment", cents: ONE, moved: 1 },
    { paying: "catch_up", cents: ALL, moved: 3 },
  ] as const)("$paying charges $cents cents on the lender's account and moves the note $moved", async ({ paying, cents, moved }) => {
    const id = await makeNote();
    const path = pathOf(await link(id));
    const page = cardPage(await press(path, paying, cents));
    expect(page.amount_total).toBe(cents);
    expect(page.params.payment_method_types).toEqual(["card"]);
    expect(page.params.line_items[0].adjustable_quantity).toBeUndefined();
    expect(page.options.idempotencyKey).toMatch(/^note-choice-/);
    expect(page.expires_at * 1000 - Date.now(), "an hour").toBeLessThanOrEqual(60 * 60 * 1000);
    expect(new Set(stripe.accountsAsked)).toEqual(new Set([account]));
    expect(JSON.stringify(page.params)).not.toMatch(/application_fee|transfer_data|on_behalf_of/);

    expect(stripe.pay(page.id)).toBe(true);
    await webhook(stripe.sessions.get(page.id));
    await webhook(stripe.sessions.get(page.id));
    const rows = await paymentRows(id);
    expect(rows.map((r) => [Number(r.amount), Number(r.lateFeeAmount)])).toEqual([[cents / 100, 25]]);
    const after = await noteRow(id);
    expect(new Date(after.nextPaymentDate!).toISOString()).toBe(monthsOn(moved));
    const { borrowerAmountDueNow } = await import("../../server/services/borrower/portalView");
    const left = (await borrowerAmountDueNow(after)).amountDue;
    // Up to date: only the next payment, and no choice. After one: two are still due, and the older of them is late too.
    expect(left).toMatchObject(paying === "catch_up" ? { paymentCents: 50_000, catchUp: null } : { paymentCents: 52_500, catchUp: { installments: 2, amountCents: 102_500 } });

    // One use: the address is spent, and nothing can be paid any more.
    await vi.waitFor(async () => expect((await noteRow(id)).paymentLinkId).toBeNull(), 10_000);
    expect((await open(path)).status).toBe(404);
    expect((await press(path, "payment", 50_000)).status).toBe(404);
    expect(stripe.payable()).toEqual([]);
    expect(await alerts("note_paid_twice")).toEqual([]);
    const thanks = await open(`${path}?paid=1`);
    expect([thanks.status, thanks.text.includes("Thank you"), thanks.text.includes("Lending")]).toEqual([200, true, false]);
  });

  it("never charges an amount the borrower sends", async () => {
    const id = await makeNote();
    const path = pathOf(await link(id));
    for (const [paying, shown] of [["payment", 100], ["catch_up", ONE], ["payment", ALL], ["payment", "1e2"], ["payment", "-1"], ["all", ONE]] as const) {
      const res = await press(path, paying as "payment", shown);
      expect(res.status).not.toBe(303);
      expect(res.text).toContain("Pay $525.00");
    }
    expect(stripe.sessions.size).toBe(0);
  });

  it("picking the other amount closes the first, so only one can ever be paid", async () => {
    const id = await makeNote();
    const path = pathOf(await link(id));
    const one = cardPage(await press(path, "payment", ONE));
    const all = cardPage(await press(path, "catch_up", ALL));
    expect(stripe.payable()).toEqual([all.id]);
    expect(stripe.pay(one.id)).toBe(false);
    const oneAgain = cardPage(await press(path, "payment", ONE));
    expect(stripe.payable()).toEqual([oneAgain.id]);
  });

  it("two presses at once leave one page that can be paid", async () => {
    const id = await makeNote();
    const path = pathOf(await link(id));
    let waiting = 0;
    let release!: () => void;
    const both = new Promise<void>((r) => (release = r));
    stripe.beforeCreate = async () => {
      if (++waiting === 2) release();
      await both;
    };
    const answers = await Promise.all([press(path, "payment", ONE), press(path, "catch_up", ALL)]);
    expect(stripe.sessions.size).toBe(2);
    expect(stripe.payable()).toHaveLength(1);
    expect((await noteRow(id)).pendingCheckoutSessionId).toBe(stripe.payable()[0]);
    expect(answers.map((a) => a.status)).toContain(303);
  });

  it("a press that another one overtakes does not send the borrower to a closed page", async () => {
    const id = await makeNote();
    const path = pathOf(await link(id));
    const slot = (sessionId: string) => db.update(schema.notes).set({ pendingCheckoutSessionId: sessionId }).where(orm.eq(schema.notes.id, id));
    const other = (name: string) => stripe.addSession({ id: `cs_${tag}_${name}`, amount_total: ONE, metadata: { paymentType: "note_payment", noteId: String(id) } }).id;
    // One press names its page while ours is being made, and another as ours closes that one.
    stripe.beforeCreate = async () => void (await slot(other("before")));
    stripe.beforeExpire = async (s) => {
      if (s === `cs_${tag}_before`) await slot(other("after"));
    };
    expect((await press(path, "catch_up", ALL)).status).toBe(409);
    expect(stripe.payable()).toEqual([`cs_${tag}_after`]);
  });

  it("a page paid a moment ago is recorded, and the other amount is not offered", async () => {
    const id = await makeNote();
    const path = pathOf(await link(id));
    const one = cardPage(await press(path, "payment", ONE));
    stripe.pay(one.id);
    const res = await press(path, "catch_up", ALL);
    expect(res.status).toBe(409);
    expect(res.text).toMatch(/has just come in and is recorded/);
    expect(stripe.sessions.size).toBe(1);
    await webhook(stripe.sessions.get(one.id));
    expect(await paymentRows(id)).toHaveLength(1);
  });

  it("paid as the other is picked: recorded once, and the new page is not made", async () => {
    const id = await makeNote();
    const path = pathOf(await link(id));
    cardPage(await press(path, "payment", ONE));
    stripe.beforeExpire = (s) => void stripe.pay(s);
    expect((await press(path, "catch_up", ALL)).status).toBe(409);
    expect((await paymentRows(id)).map((r) => Number(r.amount))).toEqual([525]);
    expect(stripe.payable()).toEqual([]);
  });

  it("when Stripe can't say the first page is closed, no second one is opened", async () => {
    const id = await makeNote();
    const path = pathOf(await link(id));
    const one = cardPage(await press(path, "payment", ONE));
    stripe.beforeExpire = () => void (stripe.down = true);
    const res = await press(path, "catch_up", ALL);
    expect([res.status, /<form/.test(res.text)]).toEqual([500, false]);
    stripe.down = false;
    expect(stripe.payable()).toEqual([one.id]);
  });

  it("both paid anyway: both are recorded, each by the same rule, and the lender is told once", async () => {
    const id = await makeNote();
    const path = pathOf(await link(id));
    const all = cardPage(await press(path, "catch_up", ALL));
    // Stripe could not be reached as the hand-recorded payment closed the page, and the borrower paid on it.
    stripe.down = true;
    expect((await record(id, "525")).status).toBeLessThan(300);
    const { logger } = await import("../../server/utils/logger");
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/could not close a card page/), expect.anything()), 10_000);
    stripe.down = false;
    expect((await open(path)).status, "the link itself is off all the same").toBe(404);
    expect(stripe.pay(all.id)).toBe(true);
    await webhook(stripe.sessions.get(all.id));
    await webhook(stripe.sessions.get(all.id));
    expect((await paymentRows(id)).map((r) => Number(r.amount))).toEqual([525, 1525]);
    // Two were still due; the third payment's worth ahead of schedule moves nothing more.
    expect(new Date((await noteRow(id)).nextPaymentDate!).toISOString()).toBe(monthsOn(3));
    const told = await alerts("note_paid_twice");
    expect(told).toHaveLength(1);
    expect(told[0].message).toMatch(/\$1,525\.00 .*Both are on the note\..*refund one/);
    await db.delete(schema.systemAlerts).where(orm.eq(schema.systemAlerts.id, told[0].id));
  });

  it("a payment recorded before the borrower picked is not taken for a second one", async () => {
    const id = await makeNote();
    expect((await record(id, "525")).status).toBeLessThan(300);
    const res = await link(id);
    const page = cardPage(await press(pathOf(res), "catch_up", res.body.catchUp.amountCents));
    stripe.pay(page.id);
    await webhook(stripe.sessions.get(page.id));
    expect(await paymentRows(id)).toHaveLength(2);
    expect(new Date((await noteRow(id)).nextPaymentDate!).toISOString()).toBe(monthsOn(3));
    expect(await alerts("note_paid_twice")).toEqual([]);
  });

  describe("when what is owed changes", () => {
    it("the page shows today's amounts each time, and a pick from an older page charges nothing", async () => {
      const id = await makeNote();
      const path = pathOf(await link(id));
      // A new late fee: the grace on the third payment passes.
      await db.update(schema.notes).set({ gracePeriodDays: 1 }).where(orm.eq(schema.notes.id, id));
      const stale = await press(path, "catch_up", ALL);
      expect(stale.status).toBe(409);
      expect(stale.text).toMatch(/has changed since this page was opened/);
      expect(stripe.sessions.size).toBe(0);
      const cents = Number(/name="shown" value="(\d+)">\s*<button name="paying" value="catch_up"/.exec(stale.text)![1]);
      expect(cents).toBe(155_000);
      expect((await open(path)).text).toContain("Pay $1,550.00");
      const page = cardPage(await press(path, "catch_up", cents));
      stripe.pay(page.id);
      await webhook(stripe.sessions.get(page.id));
      expect(new Date((await noteRow(id)).nextPaymentDate!).toISOString()).toBe(monthsOn(3));
    });

    it("another payment coming due adds to the catch-up", async () => {
      const id = await makeNote();
      const path = pathOf(await link(id));
      await db.update(schema.notes).set({ nextPaymentDate: addMonths(DUE, -1) }).where(orm.eq(schema.notes.id, id));
      expect((await open(path)).text).toMatch(/Pay \$2,0\d\d\.00/);
      expect((await press(path, "catch_up", ALL)).status).toBe(409);
    });

    it("recording a payment turns the link off and closes the open card page", async () => {
      const id = await makeNote();
      const path = pathOf(await link(id));
      const page = cardPage(await press(path, "catch_up", ALL));
      expect((await record(id, "200")).status).toBeLessThan(300);
      await vi.waitFor(() => expect(stripe.sessions.get(page.id)!.status).toBe("expired"), 10_000);
      expect((await open(path)).status).toBe(404);
    });

    it("a payment recorded while the card page is being made leaves nothing to pay", async () => {
      const id = await makeNote();
      const path = pathOf(await link(id));
      stripe.beforeCreate = async () => {
        stripe.beforeCreate = async () => undefined;
        expect((await record(id, "200")).status).toBeLessThan(300);
      };
      const res = await press(path, "catch_up", ALL);
      expect(res.status).not.toBe(303);
      await vi.waitFor(() => expect(stripe.payable()).toEqual([]), 10_000);
    });

    it("a new late fee while the card page is being made: the page is not used", async () => {
      const id = await makeNote();
      const path = pathOf(await link(id));
      stripe.beforeCreate = async () => void (await db.update(schema.notes).set({ gracePeriodDays: 1 }).where(orm.eq(schema.notes.id, id)));
      const res = await press(path, "catch_up", ALL);
      expect([res.status, res.text.includes("Pay $1,550.00")]).toEqual([409, true]);
      expect(stripe.payable()).toEqual([]);
    });

    it("one payment due is one button, and the lender's next link is Stripe's own", async () => {
      const id = await makeNote();
      const path = pathOf(await link(id));
      await db.update(schema.notes).set({ nextPaymentDate: new Date(Date.now() + 10 * DAY) }).where(orm.eq(schema.notes.id, id));
      const page = await open(path);
      expect(page.text.match(/<button/g)).toHaveLength(1);
      const next = await link(id);
      expect(next.body.catchUp).toBeNull();
      expect(next.body.paymentLink).toMatch(/^https:\/\/buy\.example\//);
      expect((await open(path)).status).toBe(404);
    });
  });

  it("a borrower one payment behind gets Stripe's own link, as before", async () => {
    const id = await makeNote({ nextPaymentDate: new Date(Date.now() - 5 * DAY) });
    const res = await link(id);
    expect(res.body).toMatchObject({ amountCents: 50_000, catchUp: null });
    expect(res.body.paymentLink).toMatch(/^https:\/\/buy\.example\//);
    expect(stripe.payable()).toEqual([res.body.paymentLinkId]);
  });

  it("the choice replaces a Stripe link already out, and the same choice is handed back", async () => {
    const id = await makeNote({ nextPaymentDate: new Date(Date.now() - 5 * DAY) });
    const stripeLink = (await link(id)).body.paymentLinkId;
    // Same amount for one payment: only the choice is new.
    await db.update(schema.notes).set({ nextPaymentDate: DUE, lateFee: "0" }).where(orm.eq(schema.notes.id, id));
    const first = await link(id);
    expect(first.body.catchUp).not.toBeNull();
    expect(stripe.links.get(stripeLink)!.active).toBe(false);
    // The borrower is on the card page when the lender asks for the link again.
    const page = cardPage(await press(pathOf(first), "payment", first.body.amountCents));
    const again = await link(id);
    expect(again.body).toMatchObject({ paymentLink: first.body.paymentLink, reused: true });
    expect(stripe.payable()).toEqual([page.id]);
    stripe.pay(page.id);
    expect((await link(id)).status, "and one paid there is recorded instead").toBe(409);
    expect(await paymentRows(id)).toHaveLength(1);
  });

  it("closes a card page left open in the portal before opening one", async () => {
    const id = await makeNote();
    const path = pathOf(await link(id));
    stripe.addSession({ id: `cs_${tag}_portal`, amount_total: ONE, metadata: { type: "borrower_portal_payment", noteId: String(id) } });
    await db.update(schema.notes).set({ pendingCheckoutSessionId: `cs_${tag}_portal` }).where(orm.eq(schema.notes.id, id));
    const page = cardPage(await press(path, "payment", ONE));
    expect(stripe.payable()).toEqual([page.id]);
  });

  describe("is refused where the portal refuses", () => {
    it.each(["paid_off", "sold", "foreclosed", "pending"])("a note that is %s", async (status) => {
      const id = await makeNote();
      const path = pathOf(await link(id));
      await db.update(schema.notes).set({ status }).where(orm.eq(schema.notes.id, id));
      for (const res of [await open(path), await press(path, "payment", ONE)]) {
        expect(res.status).toBe(409);
        expect(res.text).toMatch(/not taking payments online/);
        expect(res.text).not.toMatch(/<form|\$/);
      }
      expect(stripe.sessions.size).toBe(0);
    });

    const debitClearing = async (id: number) => {
      const [mandate] = await db.insert(schema.achMandates).values({
        organizationId: orgId, noteId: id, authorizationText: "Test", authorizationTextVersion: "test", agreedAt: new Date(), agreedByEmail: "q@example.test",
        maxAmountCents: 60_000, scheduleDescription: "monthly", status: "active",
      } as never).returning();
      await db.insert(schema.achDebitAttempts).values({
        organizationId: orgId, noteId: id, mandateId: mandate.id, periodKey: "2026-12-15", idempotencyKey: `${tag}-ach-${++n}`, amountCents: 50_000, dueDate: new Date(), status: "processing",
      } as never);
    };

    it("while an autopay debit is clearing, even one that starts as the page is made", async () => {
      const id = await makeNote();
      const path = pathOf(await link(id));
      stripe.beforeCreate = () => debitClearing(id);
      const res = await press(path, "payment", ONE);
      expect([res.status, /automatic bank payment/.test(res.text)]).toEqual([409, true]);
      expect(stripe.payable()).toEqual([]);
      expect((await open(path)).text).toMatch(/automatic bank payment/);
    });

    it("when the lender's service here has ended, or has no Stripe account", async () => {
      const id = await makeNote();
      const path = pathOf(await link(id));
      await db.update(schema.organizations).set({ subscriptionStatus: "cancelled", subscriptionEndedAt: new Date(Date.now() - 100 * DAY) } as never).where(orm.eq(schema.organizations.id, orgId));
      const ended = await press(path, "payment", ONE);
      await db.update(schema.organizations).set({ subscriptionStatus: "active", subscriptionEndedAt: null } as never).where(orm.eq(schema.organizations.id, orgId));
      expect([ended.status, /can(&#39;|')t be made here any more/.test(ended.text)]).toEqual([409, true]);

      await db.update(schema.organizationIntegrations).set({ credentials: {} } as never).where(orm.eq(schema.organizationIntegrations.organizationId, orgId));
      const none = await press(path, "payment", ONE);
      await connectStripeAgain();
      expect([none.status, /No card was charged/.test(none.text)]).toEqual([409, true]);
      expect(stripe.sessions.size).toBe(0);
    });
  });

  it("disconnecting Stripe turns the link off and closes the card page", async () => {
    await db.update(schema.notes).set({ paymentLinkId: null }).where(orm.eq(schema.notes.organizationId, orgId));
    const id = await makeNote();
    const path = pathOf(await link(id));
    const page = cardPage(await press(path, "catch_up", ALL));
    const res = await as(request(app).post("/api/stripe/connect/disconnect").send({}));
    await connectStripeAgain();
    expect(res.body).toEqual({ success: true, paymentLinksStillOn: 0, paymentLinksChecked: true });
    expect(stripe.sessions.get(page.id)!.status).toBe("expired");
    expect((await open(path)).status).toBe(404);
  });

  it("autopay turns the choice off before it asks the bank", async () => {
    const id = await makeNote();
    const path = pathOf(await link(id));
    const { closeLinkForAutopay } = await import("../../server/services/borrower/notePaymentLink");
    const held = (await noteRow(id)).paymentLinkId!;
    expect(await closeLinkForAutopay({ organizationId: orgId, noteId: id, mandateAccountId: account, paymentLinkId: held })).toBe("off");
    expect((await open(path)).status).toBe(404);
  });

  it("a note given another borrower, or deleted, is not shown to the one who has the link", async () => {
    const [other] = await db.insert(schema.leads).values({ organizationId: orgId, firstName: "New", lastName: "Borrower" } as never).returning();
    const id = await makeNote();
    const path = pathOf(await link(id));
    await db.update(schema.notes).set({ borrowerId: other.id }).where(orm.eq(schema.notes.id, id));
    expect((await open(path)).status).toBe(404);
    const theirs = await link(id);
    expect(theirs.body.reused).toBe(false);
    expect((await open(pathOf(theirs))).status).toBe(200);
    await db.update(schema.notes).set({ deletedAt: new Date() }).where(orm.eq(schema.notes.id, id));
    expect((await open(pathOf(theirs))).status).toBe(404);
  });

  it("a code that was not made here opens nothing, and guessing runs out", async () => {
    const id = await makeNote();
    const path = pathOf(await link(id));
    const last = path.at(-1) === "A" ? "B" : "A";
    for (const wrong of [path.slice(0, -1) + last, path.replace(`-${id}-`, `-${id + 1}-`), path.replace(`/${orgId}-`, `/${orgId + 1}-`), `/pay-note/${orgId}-${id}`, `/pay-note/${orgId}-${id}-`, "/pay-note/choice_0_1-1-x"]) {
      const res = await open(wrong);
      expect(res.status, wrong).toBe(404);
      expect(res.text).not.toContain("Lending");
    }
    const answers = [];
    for (let i = 0; i < 60; i++) answers.push((await open(`/pay-note/${orgId}-${id}-${"x".repeat(32)}`)).status);
    expect(answers).toContain(429);
  });

  it("the code is masked in logs", async () => {
    const { redactUrlSecrets } = await import("../../server/utils/urlSecrets");
    const path = pathOf(await link(await makeNote()));
    expect(redactUrlSecrets(`GET ${path}?paid=1 200`)).toBe("GET /pay-note/[redacted]?paid=1 200");
  });
});
