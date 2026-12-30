/**
 * A plan that has ended is not chased or charged again — against a REAL
 * database. SYNTHETIC data; Stripe is a fake that holds state in memory (no
 * key, no network), and email and texts are recorded instead of sent.
 *
 * The defects (2026-12-28): a plan that ended while a payment was overdue kept
 * its dunning clock, so the sweep went on emailing, charging and restricting a
 * Free account and moved its end date; a guarantee refund took a Stripe
 * timeout for "already cancelled"; the last dunning step said "cancelled"
 * while Stripe went on billing; two open checkout pages could both be paid;
 * and a late Stripe event was believed though no longer true.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import { eq, inArray, sql } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("planEndsForGood.realdb.test.ts");

interface Sub { id: string; customer: string; status: string; items: { data: unknown[] } }
interface Invoice { id: string; status: string; amount_paid: number; subscription: string; billing_reason: string; created: number; amount_due: number; amount_remaining: number; currency: string }
interface Session { id: string; customer: string; status: string; mode: string; created: number }
const f = vi.hoisted(() => ({
  subs: [] as Sub[],
  invoices: [] as Invoice[],
  sessions: [] as Session[],
  charge: null as null | { id: string; amount: number; created: number; subscription: string },
  /** Method name → the error it throws. */
  fails: {} as Record<string, Error>,
  /** The card is declined until this is true. */
  cardWorks: false,
  configured: true,
  /** Runs while a cancellation is on its way to Stripe. */
  onCancel: null as null | (() => Promise<void>),
  nextSession: 0,
  calls: [] as string[],
  sent: [] as Array<{ to: string; subject: string; text: string }>,
  texts: 0,
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/emailService", () => ({
  emailService: {
    sendEmail: vi.fn(async (m: { to: string; subject: string; text: string }) => {
      f.sent.push(m);
      return { success: true };
    }),
  },
}));
vi.mock("../../server/services/smsService", () => ({
  smsService: { sendSMS: vi.fn(async () => ({ success: true, n: ++f.texts })) },
}));
vi.mock("../../server/services/telegramService", async (o) => ({ ...(await o<object>()), telegramService: { sendMessage: vi.fn(), notify: vi.fn() } }));
vi.mock("../../server/stripeClient", async (importOriginal) => {
  const missing = (what: string) => Object.assign(new Error(`No such ${what}`), { code: "resource_missing", statusCode: 404 });
  const call = <A extends unknown[], R>(method: string, fn: (...a: A) => R) => async (...a: A): Promise<R> => {
    f.calls.push(`${method} ${typeof a[0] === "string" ? a[0] : ""}`.trim());
    if (f.fails[method]) throw f.fails[method];
    return fn(...a);
  };
  const find = <T extends { id: string }>(all: T[], id: string, what: string): T => {
    const x = all.find((y) => y.id === id);
    if (!x) throw missing(what);
    return x;
  };
  const withParent = (i: Invoice) => ({ ...i, parent: { type: "subscription_details", subscription_details: { subscription: i.subscription } } });
  const stripe = {
    subscriptions: {
      retrieve: call("subscriptions.retrieve", (id: string) => ({ ...find(f.subs, id, "subscription") })),
      list: call("subscriptions.list", (p: { customer: string }) => ({ data: f.subs.filter((s) => s.customer === p.customer), has_more: false })),
      cancel: call("subscriptions.cancel", async (id: string) => {
        await f.onCancel?.();
        const s = find(f.subs, id, "subscription");
        if (s.status === "canceled") throw missing("subscription");
        s.status = "canceled";
        return { ...s };
      }),
    },
    invoices: {
      retrieve: call("invoices.retrieve", (id: string) => withParent(find(f.invoices, id, "invoice"))),
      update: call("invoices.update", (id: string) => withParent(find(f.invoices, id, "invoice"))),
      list: call("invoices.list", (p: { subscription?: string }) => ({
        data: p.subscription ? f.invoices.filter((i) => i.subscription === p.subscription).map(withParent) : f.charge ? [{ id: "in_first", created: f.charge.created, status: "paid", amount_paid: f.charge.amount, subscription: f.charge.subscription }] : [],
        has_more: false,
      })),
      pay: call("invoices.pay", (id: string) => {
        const i = find(f.invoices, id, "invoice");
        if (i.status === "paid") throw Object.assign(new Error("Invoice is already paid"), { code: "invoice_already_paid" });
        if (!f.cardWorks) throw new Error("Your card was declined.");
        i.status = "paid";
        return { ...i };
      }),
      voidInvoice: call("invoices.voidInvoice", () => ({})),
      markUncollectible: call("invoices.markUncollectible", (id: string) => {
        const i = find(f.invoices, id, "invoice");
        if (i.status !== "open") throw new Error(`This invoice is ${i.status}`);
        i.status = "uncollectible";
        return withParent(i);
      }),
    },
    prices: { retrieve: call("prices.retrieve", () => ({ product: { metadata: { tier: "pro" } } })) },
    checkout: {
      sessions: {
        create: call("checkout.sessions.create", (p: { customer: string; mode: string }) => {
          const s = { id: `cs_${f.nextSession++}`, customer: p.customer, status: "open", mode: p.mode, created: 2_000_000_000 + f.nextSession, url: "https://checkout.test" };
          f.sessions.push(s);
          return s;
        }),
        list: call("checkout.sessions.list", (p: { customer: string; status: string }) => ({ data: f.sessions.filter((s) => s.customer === p.customer && s.status === p.status), has_more: false })),
        retrieve: call("checkout.sessions.retrieve", (id: string) => find(f.sessions, id, "session")),
        expire: call("checkout.sessions.expire", (id: string) => {
          const s = find(f.sessions, id, "session");
          s.status = "expired";
          return s;
        }),
      },
    },
    charges: {
      list: async () => ({ data: f.charge ? [{ ...f.charge, status: "succeeded", paid: true, refunded: false, disputed: false, amount_refunded: 0, payment_intent: "pi_1" }] : [], has_more: false }),
      retrieve: async () => ({ ...f.charge, status: "succeeded", paid: true, refunded: false, disputed: false, amount_refunded: 0, payment_intent: "pi_1" }),
    },
    invoicePayments: { list: async () => ({ data: [{ status: "paid", payment: { type: "payment_intent", payment_intent: "pi_1" } }] }) },
    paymentIntents: { retrieve: async () => ({ latest_charge: f.charge?.id }) },
    refunds: { create: call("refunds.create", () => ({ id: `re_${f.charge?.id}` })) },
  };
  return {
    ...(await importOriginal<object>()),
    getUncachableStripeClient: async () => {
      if (!f.configured) throw new Error("STRIPE_SECRET_KEY is not set");
      return stripe;
    },
  };
});

const DAY = 24 * 60 * 60 * 1000;
const tag = `pe${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const orgIds: number[] = [];
const userIds: string[] = [];
const timeout = () => Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });

async function deps() {
  const [{ db }, schema, { users }, { dunningService }, { WebhookHandlers }, { storage }, { setSimulatedClockOffset, clock }] = await Promise.all([
    import("../../server/db"),
    import("@shared/schema"),
    import("@shared/models/auth"),
    import("../../server/services/dunning"),
    import("../../server/webhookHandlers"),
    import("../../server/storage"),
    import("../../server/utils/clock"),
  ]);
  return { db, schema, users, dunningService, WebhookHandlers, storage, setSimulatedClockOffset, clock };
}

type OrgInsert = typeof import("@shared/schema").organizations.$inferInsert;
async function makeOrg(over: Partial<OrgInsert> = {}) {
  const { db, schema, users } = await deps();
  const key = `${tag}-${orgIds.length}`;
  const ownerId = `${key}-owner`;
  await db.insert(users).values({ id: ownerId, email: `${key}@example.test` });
  userIds.push(ownerId);
  const [org] = await db
    .insert(schema.organizations)
    .values({
      name: `Plan end ${key}`,
      slug: key,
      ownerId,
      subscriptionTier: "pro",
      subscriptionStatus: "active",
      stripeCustomerId: `cus_${key}`,
      stripeSubscriptionId: `sub_${key}`,
      settings: { companyPhone: "+15125550100" },
      ...over,
    })
    .returning();
  orgIds.push(org.id);
  return { ...org, key, customer: `cus_${key}`, sub: `sub_${key}`, invoice: `in_${key}` };
}
type Made = Awaited<ReturnType<typeof makeOrg>>;

const subscription = (id: string, customer: string, status: string): Sub => {
  const s = { id, customer, status, items: { data: [{ price: { id: "price_pro", recurring: { interval: "month" } } }] } };
  f.subs.push(s);
  return s;
};
const invoice = (id: string, status = "open") => {
  const i = {
    id, status, amount_paid: status === "paid" ? 4900 : 0, subscription: id.replace(/^in_/, "sub_"), billing_reason: "subscription_cycle",
    created: 1, amount_due: 4900, amount_remaining: status === "paid" ? 0 : 4900, currency: "usd",
  };
  f.invoices.push(i);
  return i;
};
const row = async (id: number) => {
  const { db, schema } = await deps();
  return (await db.select().from(schema.organizations).where(eq(schema.organizations.id, id)))[0];
};
const events = async (id: number) => {
  const { db, schema } = await deps();
  return db.select().from(schema.dunningEvents).where(eq(schema.dunningEvents.organizationId, id));
};
const platformAlerts = async (type: string, id: number) => {
  const { db, schema } = await deps();
  return db
    .select()
    .from(schema.systemAlerts)
    .where(sql`${schema.systemAlerts.type} = ${type} AND ${schema.systemAlerts.organizationId} IS NULL AND ${schema.systemAlerts.metadata}->>'organizationId' = ${String(id)}`);
};
/**
 * The sweep, `days` after now. The lists it works from are the real
 * queries, cut down to this file's organizations: test files share the
 * database, and a sweep against this fake Stripe would settle theirs too.
 */
const sweepAt = async (days: number) => {
  const { dunningService, setSimulatedClockOffset, storage } = await deps();
  setSimulatedClockOffset(days * DAY);
  const mine = <T extends { id: number }>(all: T[]) => all.filter((o) => orgIds.includes(o.id));
  const inDunning = storage.getOrganizationsInDunning.bind(storage);
  const toSettle = dunningService.getEndedPlansToSettle.bind(dunningService);
  const toWriteOff = dunningService.getPendingWriteOffs.bind(dunningService);
  const spies = [
    vi.spyOn(storage, "getOrganizationsInDunning").mockImplementation(async () => mine(await inDunning())),
    vi.spyOn(dunningService, "getEndedPlansToSettle").mockImplementation(async () => mine(await toSettle())),
    vi.spyOn(dunningService, "getPendingWriteOffs").mockImplementation(async () => (await toWriteOff()).filter((w) => orgIds.includes(w.organizationId))),
  ];
  try {
    await dunningService.processScheduledTasks();
    for (const spy of spies) expect(spy).toHaveBeenCalled();
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
};
const failPayment = async (o: Made) => {
  const { WebhookHandlers } = await deps();
  await WebhookHandlers.processPaymentFailed({
    id: o.invoice, customer: o.customer, amount_due: 4900, attempt_count: 1,
    parent: { type: "subscription_details", subscription_details: { subscription: o.sub } },
  } as never);
};
const updated = async (s: Sub, status = s.status) => {
  const { WebhookHandlers } = await deps();
  await WebhookHandlers.processSubscriptionUpdated({ ...s, status } as never);
};
const deleted = async (s: Sub) => {
  const { WebhookHandlers } = await deps();
  s.status = "canceled";
  await WebhookHandlers.processSubscriptionCancelled({ ...s } as never);
};
/** Emails to this organization's owner. */
const mail = (o: Made) => f.sent.filter((m) => m.to === `${o.key}@example.test`);
/** Calls that named one of this organization's Stripe objects. */
const stripeCalls = (o: Made, method: string) => f.calls.filter((c) => c === `${method} ${o.sub}` || c === `${method} ${o.invoice}`);
const mayWrite = async (id: number) => {
  const { dunningAccessGate } = await import("../../server/middleware/dunningAccessGate");
  const next = vi.fn();
  const res = { status: vi.fn().mockReturnThis(), json: vi.fn().mockReturnThis() };
  dunningAccessGate({ method: "POST", path: "/api/leads", organization: await row(id) } as unknown as Request, res as unknown as Response, next);
  return next.mock.calls.length === 1;
};

describe.runIf(realDbAvailable)("a plan that has ended is not chased or charged again", () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

  beforeEach(() => {
    Object.assign(f, { subs: [], invoices: [], sessions: [], charge: null, fails: {}, cardWorks: false, configured: true, onCancel: null, calls: [], sent: [], texts: 0 });
  });
  afterEach(async () => {
    const { db, schema, setSimulatedClockOffset } = await deps();
    setSimulatedClockOffset(0);
    // Each test's organizations are out of the next test's sweeps.
    if (orgIds.length) {
      await db
        .update(schema.organizations)
        .set({ dunningStage: "none", dunningStartedAt: null, subscriptionStatus: "active", stripeSubscriptionId: null, subscriptionEndedAt: null })
        .where(inArray(schema.organizations.id, orgIds));
    }
  });
  afterAll(async () => {
    const { db, schema, users } = await deps();
    const { deleteOrgRows } = await import("../helpers/deleteOrgRows");
    if (orgIds.length) {
      await db.delete(schema.systemAlerts).where(inArray(sql`${schema.systemAlerts.metadata}->>'organizationId'`, orgIds.map(String)));
      await deleteOrgRows(db, orgIds);
      await db.delete(users).where(inArray(users.id, userIds));
    }
  });

  describe("1. the plan ends while a payment is overdue", () => {
    it("thirty days of sweeps: no charge, no message, writes allowed, and the end date does not move", async () => {
      const o = await makeOrg();
      const s = subscription(o.sub, o.customer, "past_due");
      invoice(o.invoice);
      await failPayment(o);
      expect((await row(o.id)).dunningStage).toBe("grace_period"); // the setup is a real dunning
      expect(mail(o)).toHaveLength(1);

      await deleted(s);
      const end = (await row(o.id)).subscriptionEndedAt;
      expect(end).toBeInstanceOf(Date);
      expect(await row(o.id)).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "cancelled", dunningStage: "cancelled", dunningStartedAt: null });
      expect((await events(o.id)).map((e) => [e.eventType, e.status, e.resolutionType, e.nextRetryAt]).sort()).toEqual([
        ["payment_failed", "resolved", "subscription_cancelled", null],
        ["plan_end_write_off", "resolved", "written_off", null],
      ]);
      const mailBefore = mail(o).length;
      f.cardWorks = true; // a retry would take the money

      for (let day = 1; day <= 30; day++) {
        await sweepAt(day);
        expect(await row(o.id), `day ${day}`).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "cancelled", dunningStage: "cancelled", subscriptionEndedAt: end });
        expect(await mayWrite(o.id), `day ${day}`).toBe(true);
      }
      expect(mail(o)).toHaveLength(mailBefore);
      expect(f.texts).toBe(0);
      expect(stripeCalls(o, "invoices.pay")).toEqual([]);
      // Founder decision 2026-12-30: the old bill is written off, once. It is not voided.
      expect(f.invoices.find((i) => i.id === o.invoice)?.status).toBe("uncollectible");
      expect(f.calls.filter((c) => /void|markUncollectible/.test(c))).toEqual([`invoices.markUncollectible ${o.invoice}`]);
    });

    it.each([
      ["still labelled cancelled, clock left behind", { subscriptionStatus: "cancelled", dunningStage: "cancelled" }],
      ["read-only since day 8", { subscriptionStatus: "cancelled", dunningStage: "restricted" }],
      ["read-only, the clock already gone", { subscriptionStatus: "cancelled", dunningStage: "restricted", dunningStartedAt: null }],
      ["relabelled suspended by the old sweep", { subscriptionStatus: "suspended", dunningStage: "suspended" }],
    ])("an organization already stuck recovers at the next sweep: %s", async (_name, stuck) => {
      const { db, schema } = await deps();
      const end = new Date(Date.now() - 9 * DAY);
      const started = new Date(Date.now() - 10 * DAY);
      const o = await makeOrg({ dunningStartedAt: started, ...stuck, subscriptionTier: "free", stripeSubscriptionId: null, subscriptionEndedAt: end });
      invoice(o.invoice);
      await db.insert(schema.dunningEvents).values({
        organizationId: o.id, stripeInvoiceId: o.invoice, eventType: "payment_failed", attemptNumber: 1, status: "pending", amountDueCents: 4900, notificationsSent: [], createdAt: started,
      });
      f.cardWorks = true;

      for (const day of [0, 1, 6, 13, 21]) await sweepAt(day);

      expect(await row(o.id)).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "cancelled", dunningStage: "cancelled", dunningStartedAt: null, subscriptionEndedAt: end });
      expect((await events(o.id)).map((e) => e.status)).toEqual(["resolved"]);
      expect(await mayWrite(o.id)).toBe(true);
      expect(mail(o)).toEqual([]);
      expect(stripeCalls(o, "invoices.pay")).toEqual([]);
    });

    it("stuck, with a subscription Stripe will not confirm is over: not chased meanwhile, settled later", async () => {
      const { db, schema } = await deps();
      const end = new Date(Date.now() - 9 * DAY);
      const o = await makeOrg({ subscriptionTier: "free", subscriptionStatus: "cancelled", dunningStage: "warning", subscriptionEndedAt: end, dunningStartedAt: new Date(Date.now() - 10 * DAY) });
      subscription(o.sub, o.customer, "past_due");
      invoice(o.invoice);
      await db.insert(schema.dunningEvents).values({ organizationId: o.id, stripeInvoiceId: o.invoice, eventType: "payment_failed", attemptNumber: 1, status: "pending", amountDueCents: 4900 });
      f.cardWorks = true;
      f.fails["subscriptions.cancel"] = timeout();
      await sweepAt(0);
      expect(await row(o.id)).toMatchObject({ dunningStage: "warning", subscriptionEndedAt: end, stripeSubscriptionId: o.sub });
      expect(stripeCalls(o, "invoices.pay")).toEqual([]);
      delete f.fails["subscriptions.cancel"];
      await sweepAt(0.25);
      expect(await row(o.id)).toMatchObject({ dunningStage: "cancelled", dunningStartedAt: null, subscriptionEndedAt: end, stripeSubscriptionId: null });
    });

    it("a plan that ends through an update, not a deletion, ends its dunning too", async () => {
      const o = await makeOrg();
      const s = subscription(o.sub, o.customer, "past_due");
      invoice(o.invoice);
      await failPayment(o);
      s.status = "canceled";
      await updated(s);
      expect(await row(o.id)).toMatchObject({ subscriptionStatus: "cancelled", dunningStage: "cancelled", dunningStartedAt: null });
      expect((await events(o.id)).map((e) => e.status)).toEqual(["resolved", "resolved"]);
    });

    it("a payment failure that arrives after the end starts nothing", async () => {
      const o = await makeOrg({ subscriptionTier: "free", subscriptionStatus: "cancelled", dunningStage: "cancelled", stripeSubscriptionId: null, subscriptionEndedAt: new Date() });
      invoice(o.invoice);
      await failPayment(o);
      expect(await row(o.id)).toMatchObject({ dunningStage: "cancelled", dunningStartedAt: null });
      expect(await events(o.id)).toEqual([]);
      expect(mail(o)).toEqual([]);
    });

    it("the old invoice paid after the end is money received, not a plan: no 'fully active' email", async () => {
      // 2026-12-30: `handlePaymentRecovered` was the second way in here. Only a
      // lender's own Stripe account ever called it, so it is gone.
      const { dunningService } = await deps();
      const o = await makeOrg({ subscriptionTier: "free", subscriptionStatus: "cancelled", dunningStage: "cancelled", stripeSubscriptionId: null, subscriptionEndedAt: new Date() });
      await dunningService.handlePaymentSucceeded(o.id, o.invoice, 4900);
      expect(await row(o.id)).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "cancelled" });
      expect(mail(o)).toEqual([]);
    });

    it("a plan that is only behind on payment is still chased and still charged (control)", async () => {
      const o = await makeOrg();
      subscription(o.sub, o.customer, "past_due");
      invoice(o.invoice);
      await failPayment(o);
      await sweepAt(1.1);
      expect(stripeCalls(o, "invoices.pay")).toHaveLength(1);
      await sweepAt(9);
      expect(await row(o.id)).toMatchObject({ dunningStage: "restricted", subscriptionTier: "pro" });
      expect(await mayWrite(o.id)).toBe(false);
    });
  });

  describe("3. a guarantee refund whose cancellation Stripe does not confirm", () => {
    async function refund(o: Made) {
      f.charge = { id: `ch_${o.key}`, amount: 9900, created: Math.floor((Date.now() - 5 * DAY) / 1000), subscription: o.sub };
      const { requestGuaranteeRefund } = await import("../../server/services/refunds/requestGuaranteeRefund");
      const r = await requestGuaranteeRefund({
        organization: { id: o.id, name: o.name, stripeCustomerId: o.customer, stripeSubscriptionId: o.sub },
        userId: `${o.key}-owner`,
        reason: "not for me",
      } as never);
      expect(r).toMatchObject({ kind: "recorded", status: "processed" });
    }
    const followUps = async (id: number) => {
      const { db, schema } = await deps();
      return (await db.select().from(schema.systemAlerts).where(eq(schema.systemAlerts.type, "refund_followup_incomplete"))).filter(
        (a) => a.organizationId === id || (a.metadata as { organizationId?: number } | null)?.organizationId === id,
      );
    };

    it("a timeout keeps the id and alerts; a renewal does not put them back on Pro; the sweep ends it", async () => {
      const o = await makeOrg();
      const s = subscription(o.sub, o.customer, "active");
      f.fails["subscriptions.cancel"] = timeout();
      await refund(o);

      const after = await row(o.id);
      expect(after).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "cancelled", stripeSubscriptionId: o.sub });
      const alerts = await followUps(o.id);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ severity: "critical" });
      expect(alerts[0].message).toContain(o.sub);

      // The renewal, delivered twice: still Free, one critical alert.
      await updated(s);
      await updated(s);
      expect(await row(o.id)).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "cancelled", stripeSubscriptionId: o.sub });
      expect((await platformAlerts("ended_plan_still_billing", o.id)).map((a) => a.severity)).toEqual(["critical"]);

      await sweepAt(0.25); // Stripe is still down
      expect((await row(o.id)).stripeSubscriptionId).toBe(o.sub);
      delete f.fails["subscriptions.cancel"];
      await sweepAt(0.5);
      expect(s.status).toBe("canceled");
      expect(await row(o.id)).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "cancelled", stripeSubscriptionId: null, subscriptionEndedAt: after.subscriptionEndedAt });
    });

    it("a confirmed cancellation, and one Stripe says is already gone, clear the id with no alert", async () => {
      for (const status of ["active", "canceled"]) {
        const o = await makeOrg();
        const s = subscription(o.sub, o.customer, status);
        await refund(o);
        expect(await row(o.id), status).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "cancelled", stripeSubscriptionId: null });
        expect(s.status).toBe("canceled");
        expect(await followUps(o.id), status).toEqual([]);
      }
    });

    // Founder decision 2026-12-30: the bill that is still unpaid is written off.
    it("a later bill still unpaid is written off, at once or once Stripe confirms the end", async () => {
      for (const confirmed of [true, false]) {
        const o = await makeOrg();
        subscription(o.sub, o.customer, "past_due");
        const later = invoice(o.invoice);
        if (!confirmed) f.fails["subscriptions.cancel"] = timeout();
        await refund(o);
        expect(later.status).toBe(confirmed ? "uncollectible" : "open");
        f.fails = {};
        await sweepAt(0.25);
        expect(later.status).toBe("uncollectible");
        expect((await row(o.id)).subscriptionTier).toBe("free");
      }
    });

    it("a refund after the plan had ended does not move the end date, and ends the dunning", async () => {
      const end = new Date(Date.now() - 3 * DAY);
      const o = await makeOrg({ subscriptionStatus: "cancelled", subscriptionEndedAt: end, dunningStage: "restricted", dunningStartedAt: new Date(Date.now() - 9 * DAY) });
      subscription(o.sub, o.customer, "canceled");
      const { db, schema } = await deps();
      await db.insert(schema.dunningEvents).values({ organizationId: o.id, stripeInvoiceId: o.invoice, eventType: "payment_failed", attemptNumber: 1, status: "scheduled_retry", amountDueCents: 4900 });
      await refund(o);
      expect(await row(o.id)).toMatchObject({ subscriptionEndedAt: end, dunningStage: "cancelled", dunningStartedAt: null });
      expect((await events(o.id)).map((e) => e.status)).toEqual(["resolved"]);
    });
  });

  describe("4. the last dunning step", () => {
    async function overdue(over: Partial<OrgInsert> = {}) {
      const o = await makeOrg({ subscriptionTier: "free", subscriptionStatus: "suspended", dunningStage: "suspended", dunningStartedAt: new Date(Date.now() - 22.5 * DAY), ...over });
      const { db, schema } = await deps();
      await db.insert(schema.dunningEvents).values({ organizationId: o.id, stripeInvoiceId: o.invoice, eventType: "payment_failed", attemptNumber: 1, status: "pending", amountDueCents: 4900 });
      return { o, s: subscription(o.sub, o.customer, "past_due"), i: invoice(o.invoice) };
    }
    const saidCancelled = async (id: number) => {
      const { db, schema } = await deps();
      return (await db.select().from(schema.systemAlerts).where(eq(schema.systemAlerts.organizationId, id))).filter((a) => /cancelled due to non-payment/i.test(a.message));
    };

    // 2026-12-30: the invoice used to be left open; the founder decided it is written off.
    it("cancels at Stripe, then says so, and writes the invoice off", async () => {
      const { o, s, i } = await overdue();
      await sweepAt(0);
      expect(s.status).toBe("canceled");
      const after = await row(o.id);
      expect(after).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "cancelled", stripeSubscriptionId: null, dunningStage: "cancelled", dunningStartedAt: null });
      expect(after.subscriptionEndedAt).toBeInstanceOf(Date);
      expect((await events(o.id)).map((e) => e.status)).toEqual(["resolved", "resolved"]);
      expect(await saidCancelled(o.id)).toHaveLength(1);
      expect(i.status).toBe("uncollectible");

      // Stripe's own deletion event, later: same end date.
      const { setSimulatedClockOffset } = await deps();
      setSimulatedClockOffset(2 * DAY);
      await deleted(s);
      expect((await row(o.id)).subscriptionEndedAt).toEqual(after.subscriptionEndedAt);
      expect(mail(o).map((m) => m.text).join()).not.toMatch(/RangeMeridian free subscription/);
    });

    it("Stripe unreachable: nothing changes and nothing is said, and the next sweep finishes it", async () => {
      const { o, s } = await overdue();
      const before = await row(o.id);
      f.fails["subscriptions.cancel"] = timeout();
      await sweepAt(0);
      expect(await row(o.id)).toEqual(before);
      expect(await saidCancelled(o.id)).toEqual([]);
      expect(mail(o)).toEqual([]);
      delete f.fails["subscriptions.cancel"];
      await sweepAt(0.25);
      expect(s.status).toBe("canceled");
      expect(await row(o.id)).toMatchObject({ subscriptionStatus: "cancelled", stripeSubscriptionId: null });
    });

    it("a new subscription bought while the old one is being cancelled is left alone", async () => {
      const { db, schema } = await deps();
      const { o } = await overdue();
      f.onCancel = async () => {
        await db
          .update(schema.organizations)
          .set({ stripeSubscriptionId: `${o.sub}_new`, subscriptionStatus: "active", subscriptionTier: "pro" })
          .where(eq(schema.organizations.id, o.id));
      };
      await sweepAt(0);
      expect(await row(o.id)).toMatchObject({ subscriptionTier: "pro", subscriptionStatus: "active", stripeSubscriptionId: `${o.sub}_new`, subscriptionEndedAt: null });
      expect(await saidCancelled(o.id)).toEqual([]);
    });

    it("a subscription Stripe no longer has counts as ended", async () => {
      const { o } = await overdue();
      f.subs = [];
      await sweepAt(0);
      expect(await row(o.id)).toMatchObject({ subscriptionStatus: "cancelled", stripeSubscriptionId: null });
    });

    it("Stripe not configured: our row is cancelled as before, and keeps the id", async () => {
      const { o } = await overdue();
      f.configured = false;
      await sweepAt(0);
      const first = await row(o.id);
      expect(first).toMatchObject({ subscriptionStatus: "cancelled", stripeSubscriptionId: o.sub, dunningStartedAt: null });
      await sweepAt(1);
      expect((await row(o.id)).subscriptionEndedAt).toEqual(first.subscriptionEndedAt);
    });

    it.each([
      ["found by the charge attempt", true],
      ["found by the last step itself", false],
    ])("a customer who has paid is not cancelled, the plan is put back: %s", async (_name, seenByRetry) => {
      const { o, s, i } = await overdue();
      s.status = "active";
      i.status = "paid";
      if (seenByRetry === false) {
        // The charge attempts are used up, so only the last step can find out.
        const { db, schema } = await deps();
        const notificationsSent = [1, 3, 7].map((d) => ({ type: `auto_retry_d${d}`, sentAt: "2026-01-01T00:00:00Z", channel: "stripe" }));
        await db.update(schema.dunningEvents).set({ notificationsSent }).where(eq(schema.dunningEvents.organizationId, o.id));
      }
      await sweepAt(0);
      expect(s.status).toBe("active");
      expect(await row(o.id)).toMatchObject({ subscriptionTier: "pro", subscriptionStatus: "active", stripeSubscriptionId: o.sub, dunningStage: "none", dunningStartedAt: null });
      expect((await events(o.id)).map((e) => e.resolutionType)).toEqual(["auto_recovered"]);
    });
  });

  describe("5. two checkout pages", () => {
    const checkout = async (customer: string) => {
      const { stripeService } = await import("../../server/stripeService");
      return stripeService.createCheckoutSession(customer, "price_pro", "https://a.test/s", "https://a.test/c", { organizationId: "1" });
    };
    const statuses = () => Object.fromEntries(f.sessions.map((s) => [s.id, s.status]));

    it("a new plan checkout closes the customer's older plan page, and nothing else", async () => {
      f.nextSession = 0;
      const first = await checkout("cus_a");
      f.sessions.push(
        { id: "cs_credits", customer: "cus_a", status: "open", mode: "payment", created: 1 },
        { id: "cs_other", customer: "cus_b", status: "open", mode: "subscription", created: 1 },
      );
      const second = await checkout("cus_a");
      expect(statuses()).toEqual({ [first.id]: "expired", cs_credits: "open", cs_other: "open", [second.id]: "open" });
    });

    it("a page handed out again (a double-click) does not close a newer one", async () => {
      const { expireOlderPlanCheckouts } = await import("../../server/services/platformBilling");
      const { getUncachableStripeClient } = await import("../../server/stripeClient");
      const first = await checkout("cus_d");
      const second = await checkout("cus_d");
      f.sessions.forEach((x) => (x.status = "open"));
      await expireOlderPlanCheckouts(await getUncachableStripeClient(), "cus_d", first);
      expect(statuses()).toEqual({ [first.id]: "open", [second.id]: "open" });
    });

    it("if the older page cannot be closed, no second page is handed out", async () => {
      await checkout("cus_c");
      f.fails["checkout.sessions.expire"] = timeout();
      await expect(checkout("cus_c")).rejects.toThrow(/timed out/);
    });

    const complete = async (o: Made, subscriptionId: string) => {
      const { WebhookHandlers } = await deps();
      await WebhookHandlers.processSubscriptionCheckoutCompleted({
        id: `cs_${subscriptionId}`, customer: o.customer, subscription: subscriptionId, metadata: { organizationId: String(o.id) },
      } as never);
    };

    // 2026-12-30: two paid plans are now put right on their own (overlapRefunds.realdb.test.ts).
    // These fake subscriptions carry no start date, so which is newer is not known: still the founder's.
    it("both paid, and Stripe does not say which is newer: one critical founder alert names both; nothing is cancelled or refunded", async () => {
      const o = await makeOrg();
      subscription(o.sub, o.customer, "active");
      subscription(`${o.sub}_2`, o.customer, "active");
      await complete(o, `${o.sub}_2`);
      const alerts = await platformAlerts("second_subscription", o.id);
      expect(alerts).toHaveLength(1);
      expect(alerts[0].severity).toBe("critical");
      expect(alerts[0].message).toContain(`${o.sub}_2`);
      expect(alerts[0].metadata).toMatchObject({ subscriptionId: `${o.sub}_2`, otherSubscriptionIds: [o.sub] });
      expect(f.subs.map((s) => s.status)).toEqual(["active", "active"]);
      expect(f.calls.filter((c) => /cancel|refund/.test(c))).toEqual([]);
    });

    it("Stripe cannot be read: the customer is provisioned, and the subscription on our row still raises the alert", async () => {
      const o = await makeOrg();
      f.fails["subscriptions.list"] = timeout();
      await complete(o, `${o.sub}_2`);
      expect((await row(o.id)).stripeSubscriptionId).toBe(`${o.sub}_2`);
      expect(await platformAlerts("second_subscription", o.id)).toHaveLength(1);
    });

    it("a first plan, and one that replaces a plan that ended, raise nothing", async () => {
      const o = await makeOrg({ subscriptionTier: "free", subscriptionStatus: "cancelled", subscriptionEndedAt: new Date() });
      subscription(o.sub, o.customer, "canceled");
      const s = subscription(`${o.sub}_2`, o.customer, "active");
      await complete(o, s.id);
      await updated(s);
      expect(await row(o.id)).toMatchObject({ subscriptionTier: "pro", subscriptionStatus: "active", stripeSubscriptionId: s.id });
      expect(await platformAlerts("second_subscription", o.id)).toEqual([]);
    });
  });

  describe("6. a late Stripe event", () => {
    it.each(["paid", "void"])("a payment failure whose invoice is now %s starts no dunning", async (status) => {
      const o = await makeOrg();
      invoice(o.invoice, status);
      await failPayment(o);
      expect((await row(o.id)).dunningStage ?? "none").toBe("none");
      expect(await events(o.id)).toEqual([]);
      expect(mail(o)).toEqual([]);
    });

    it("if the invoice cannot be read the event fails, so Stripe sends it again", async () => {
      const o = await makeOrg();
      invoice(o.invoice);
      f.fails["invoices.retrieve"] = timeout();
      await expect(failPayment(o)).rejects.toThrow(/timed out/);
      expect(await events(o.id)).toEqual([]);
      delete f.fails["invoices.retrieve"];
      await failPayment(o);
      expect((await row(o.id)).dunningStage).toBe("grace_period");
    });

    it("the automatic retry finds the invoice already paid: recovered, not a failed charge", async () => {
      const o = await makeOrg();
      subscription(o.sub, o.customer, "past_due");
      const i = invoice(o.invoice);
      await failPayment(o);
      i.status = "paid";
      await sweepAt(1.1);
      expect(await row(o.id)).toMatchObject({ dunningStage: "none", dunningStartedAt: null });
      expect((await events(o.id)).map((e) => [e.status, e.resolutionType, e.retryCount ?? 0])).toEqual([["resolved", "auto_recovered", 0]]);
    });

    it("an 'active' update that arrives after the plan ended does not hand the plan back", async () => {
      const o = await makeOrg();
      const s = subscription(o.sub, o.customer, "active");
      await deleted(s);
      const ended = await row(o.id);
      await updated(s, "active");
      expect(await row(o.id)).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "cancelled", stripeSubscriptionId: null, subscriptionEndedAt: ended.subscriptionEndedAt });
    });

    it("if the subscription cannot be read the event fails, so Stripe sends it again", async () => {
      const o = await makeOrg({ subscriptionTier: "starter" });
      const s = subscription(o.sub, o.customer, "active");
      f.fails["subscriptions.retrieve"] = timeout();
      await expect(updated(s)).rejects.toThrow(/timed out/);
      expect((await row(o.id)).subscriptionTier).toBe("starter");
      delete f.fails["subscriptions.retrieve"];
      await updated(s);
      expect((await row(o.id)).subscriptionTier).toBe("pro");
    });

    it("a subscription whose first payment is unfinished sells nothing", async () => {
      const o = await makeOrg({ subscriptionTier: "free", subscriptionStatus: "active", stripeSubscriptionId: null });
      await updated(subscription(o.sub, o.customer, "incomplete"));
      expect((await row(o.id)).subscriptionTier).toBe("free");
    });

    it("a past-due update does not give a suspended organization its plan back; paying does", async () => {
      const o = await makeOrg({ subscriptionTier: "free", subscriptionStatus: "suspended", dunningStage: "suspended", dunningStartedAt: new Date(Date.now() - 16 * DAY) });
      const s = subscription(o.sub, o.customer, "past_due");
      await updated(s);
      expect(await row(o.id)).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "suspended" });
      s.status = "active";
      await updated(s);
      expect(await row(o.id)).toMatchObject({ subscriptionTier: "pro", subscriptionStatus: "active" });
    });
  });

  describe("5. the payment comes through", () => {
    /** Two of ours (one already acknowledged), and two that are the lender's own business. */
    async function withAlerts(o: Made) {
      const { db, schema, dunningService } = await deps();
      await dunningService.createRevenueAtRiskAlert(o.id, 4900, "first failure");
      await db.update(schema.systemAlerts).set({ status: "acknowledged" }).where(eq(schema.systemAlerts.organizationId, o.id));
      await dunningService.createRevenueAtRiskAlert(o.id, 4900, "second failure");
      await db.insert(schema.systemAlerts).values([
        { organizationId: o.id, type: "note_overdue", alertType: "revenue_at_risk", severity: "critical", title: "1 Note Past Maturity", message: "a borrower's loan", status: "new" },
        { organizationId: o.id, type: "revenue_at_risk", alertType: "revenue_at_risk", severity: "warning", title: "Another writer's", message: "not about a payment to us", status: "new" },
      ]);
    }
    const alerts = async (o: Made) => {
      const { db, schema } = await deps();
      const rows = await db.select().from(schema.systemAlerts).where(eq(schema.systemAlerts.organizationId, o.id));
      return Object.fromEntries(rows.map((a) => [a.message, a.status]));
    };
    const closed = { "first failure": "resolved", "second failure": "resolved", "a borrower's loan": "new", "not about a payment to us": "new" };
    const open = { ...closed, "first failure": "acknowledged", "second failure": "new" };

    it.each<[string, (o: Made, eventId: number) => Promise<unknown>]>([
      ["Stripe says the invoice was paid", async (o) => (await deps()).dunningService.handlePaymentSucceeded(o.id, o.invoice, 4900)],
      ["our own retry takes it", async () => { f.cardWorks = true; await sweepAt(1.1); }],
      ["Stripe had it paid all along", async (o) => { f.invoices = []; f.subs.find((s) => s.id === o.sub)!.status = "active"; await sweepAt(23); }],
      ["the founder retries the card", async (_o, id) => { f.cardWorks = true; await (await deps()).dunningService.retryPayment(id); }],
      ["the founder closes the case", async (_o, id) => (await deps()).dunningService.resolveCase(id)],
      ["the founder cancels the case", async (_o, id) => (await deps()).dunningService.cancelCase(id)],
    ])("%s: our alerts about it close, the lender's own stay, and so do another customer's", async (_name, pay) => {
      const [o, other] = [await makeOrg(), await makeOrg()];
      subscription(o.sub, o.customer, "past_due");
      invoice(o.invoice);
      await failPayment(o);
      await withAlerts(o);
      await withAlerts(other);
      expect(await alerts(o)).toEqual(open); // the setup is what it says
      await pay(o, (await events(o.id))[0].id);
      expect((await row(o.id)).dunningStage).toBe("none");
      expect(await alerts(o)).toMatchObject(closed);
      expect(await alerts(other)).toEqual(open);
    });

    it("a payment that was taken stays taken when the alerts cannot be closed", async () => {
      const { db, schema } = await deps();
      const o = await makeOrg();
      subscription(o.sub, o.customer, "past_due");
      invoice(o.invoice);
      await failPayment(o);
      const update = db.update.bind(db);
      const spy = vi.spyOn(db, "update").mockImplementation(((t: Parameters<typeof update>[0]) => {
        if (t === schema.systemAlerts) throw new Error("the alert table is locked");
        return update(t);
      }) as typeof db.update);
      try {
        f.cardWorks = true;
        const { dunningService } = await deps();
        expect(await dunningService.retryPayment((await events(o.id))[0].id)).toMatchObject({ success: true });
      } finally {
        spy.mockRestore();
      }
      expect((await events(o.id)).map((e) => [e.status, e.resolutionType])).toEqual([["resolved", "manual_payment"]]);
      expect((await row(o.id)).dunningStage).toBe("none");
    });

    it("an invoice on a lender's own Stripe account changes nothing about the plan they buy from us", async () => {
      const { stripeConnectService } = await import("../../server/services/stripeConnect");
      const o = await makeOrg();
      subscription(o.sub, o.customer, "past_due");
      invoice(o.invoice);
      await failPayment(o);
      const before = [await row(o.id), await events(o.id)];
      for (const type of ["invoice.paid", "invoice.payment_failed"]) {
        await stripeConnectService.handleWebhookEvent({
          id: `evt_${o.key}_${type}`, type, account: "acct_lender",
          data: { object: { id: "in_theirs", customer: o.customer, amount_due: 100, amount_paid: 100, attempt_count: 1 } },
        } as unknown as Parameters<typeof stripeConnectService.handleWebhookEvent>[0]);
      }
      expect([await row(o.id), await events(o.id)]).toEqual(before);
    });
  });
});
