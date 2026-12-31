/**
 * Three ways a customer's payment to US is put right without being asked for
 * (founder decision 2026-12-30), through the real webhook entry point and a
 * REAL database. SYNTHETIC data; Stripe is a fake that holds state in memory,
 * remembers idempotency keys and can fail; email is recorded, not sent.
 *
 *   1. two paid plans at once: the newer is kept, the older ended, and what it
 *      charged for the overlap refunded;
 *   2. a refunded credit purchase takes back the credits that are not used;
 *   3. a charge after a guarantee refund ended the plan is refunded;
 *   4. a charge that two of these reach is refunded once, for the right total,
 *      and leaves the founder nothing that cannot be approved or closed.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, like, sql } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("overlapRefunds.realdb.test.ts");

interface Line { amount: number; period: { start: number; end: number } | null }
interface Sub { id: string; customer: string; status: string; created?: number; start_date?: number; ended_at: number | null; items: { data: unknown[] } }
interface Inv { id: string; customer: string; status: string; amount_paid: number; created: number; billing_reason: string; charge?: string; parent: unknown; lines: { data: Line[]; has_more: boolean } }
interface Ch { id: string; customer: string; amount: number; amount_refunded: number; refunded: boolean; disputed: boolean; paid: boolean; status: string; created: number; payment_intent: string }
interface RefundCall { charge: string; amount?: number; key: string }

const f = vi.hoisted(() => ({
  subs: [] as Sub[],
  invoices: [] as Inv[],
  charges: [] as Ch[],
  /** Every call to refunds.create, also the ones that failed. */
  refundCalls: [] as RefundCall[],
  /** What Stripe did, by idempotency key. */
  refunds: new Map<string, { id: string; charge: string; amount: number }>(),
  cancels: [] as string[],
  fails: {} as Record<string, Error>,
  /** The refund goes out, but its answer never reaches us. */
  refundAnswerLost: false,
  velocityTripped: false,
  sent: [] as Array<{ to: string; subject: string; text: string }>,
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/emailService", () => ({
  emailService: { sendEmail: vi.fn(async (m: { to: string; subject: string; text: string }) => { f.sent.push(m); return { success: true }; }) },
}));
vi.mock("../../server/services/telegramService", async (o) => ({ ...(await o<object>()), telegramService: { sendMessage: vi.fn(), notify: vi.fn() } }));
vi.mock("../../server/services/solene/founderCollab", async (o) => ({
  ...(await o<object>()),
  askFounder: vi.fn(async () => ({ askId: 1, pagerFired: false, pagerEventId: null, deduped: false })),
}));
// The brake counts every organization's refunds, and test files share the database.
vi.mock("../../server/services/refunds/requestGuaranteeRefund", async (o) => ({
  ...(await o<object>()),
  guaranteeRefundVelocity: async () => ({ tripped: f.velocityTripped, count: f.velocityTripped ? 10 : 0, cents: 0 }),
  pageVelocityTrip: async () => undefined,
}));
vi.mock("../../server/stripeClient", async (importOriginal) => {
  const missing = (what: string) => Object.assign(new Error(`No such ${what}`), { code: "resource_missing", statusCode: 404 });
  const guard = (method: string) => { if (f.fails[method]) throw f.fails[method]; };
  const find = <T extends { id: string }>(all: T[], id: string, what: string): T => {
    const x = all.find((y) => y.id === id);
    if (!x) throw missing(what);
    return structuredClone(x);
  };
  const chargeByIntent = (pi: string) => f.charges.find((c) => c.payment_intent === pi);
  const stripe = {
    webhooks: { constructEvent: (payload: Buffer) => JSON.parse(payload.toString()) },
    subscriptions: {
      retrieve: async (id: string) => { guard("subscriptions.retrieve"); return find(f.subs, id, "subscription"); },
      // Like Stripe's, this leaves out the canceled ones.
      list: async (p: { customer: string }) => {
        guard("subscriptions.list");
        return { data: f.subs.filter((s) => s.customer === p.customer && s.status !== "canceled").map((s) => structuredClone(s)), has_more: false };
      },
      cancel: async (id: string) => {
        guard("subscriptions.cancel");
        const s = f.subs.find((x) => x.id === id);
        if (!s || s.status === "canceled") throw missing("subscription");
        s.status = "canceled";
        s.ended_at = Math.floor(Date.now() / 1000);
        f.cancels.push(id);
        return structuredClone(s);
      },
    },
    invoices: {
      list: async (p: { subscription?: string; customer?: string; status?: string }) => {
        guard("invoices.list");
        const subOf = (i: Inv) => (i.parent as { subscription_details: { subscription: string } }).subscription_details.subscription;
        return {
          data: f.invoices.filter((i) => (!p.subscription || subOf(i) === p.subscription) && (!p.customer || i.customer === p.customer) && (!p.status || i.status === p.status)).map((i) => structuredClone(i)),
          has_more: false,
        };
      },
      retrieve: async (id: string) => find(f.invoices, id, "invoice"),
      listLineItems: async (id: string) => ({ data: (f.invoices.find((i) => i.id === id) as unknown as { allLines: Line[] }).allLines, has_more: false }),
    },
    invoicePayments: {
      list: async (p: { invoice?: string; payment?: { payment_intent?: string } }) => {
        const ch = p.invoice ? `ch_${p.invoice.slice(3)}` : undefined;
        const c = f.charges.find((x) => x.id === ch);
        return { data: c ? [{ status: "paid", invoice: p.invoice, payment: { type: "payment_intent", payment_intent: c.payment_intent } }] : [], has_more: false };
      },
    },
    paymentIntents: {
      retrieve: async (id: string, opts?: { expand?: string[] }) => {
        guard("paymentIntents.retrieve");
        const c = chargeByIntent(id);
        return { id, latest_charge: c ? (opts?.expand?.includes("latest_charge") ? structuredClone(c) : c.id) : null };
      },
    },
    charges: {
      retrieve: async (id: string) => { guard("charges.retrieve"); return find(f.charges, id, "charge"); },
      list: async (p: { customer: string }) => ({ data: f.charges.filter((c) => c.customer === p.customer).map((c) => structuredClone(c)), has_more: false }),
    },
    prices: {
      retrieve: async (id: string) => {
        guard("prices.retrieve");
        return { id, product: { metadata: id === "price_other_product" ? {} : { tier: id.includes("scale") ? "scale" : "pro" } } };
      },
    },
    refunds: {
      create: async (p: { charge: string; amount?: number }, opts: { idempotencyKey: string }) => {
        f.refundCalls.push({ ...p, key: opts.idempotencyKey });
        guard("refunds.create");
        const done = f.refunds.get(opts.idempotencyKey);
        if (done) return done;
        const c = f.charges.find((x) => x.id === p.charge);
        if (!c) throw missing("charge");
        const amount = p.amount ?? c.amount - c.amount_refunded;
        if (amount > c.amount - c.amount_refunded) throw Object.assign(new Error("Refund amount is greater than the unrefunded amount"), { type: "StripeInvalidRequestError", statusCode: 400 });
        c.amount_refunded += amount;
        c.refunded = c.amount_refunded === c.amount;
        const refund = { id: `re_${opts.idempotencyKey}`, charge: c.id, amount };
        f.refunds.set(opts.idempotencyKey, refund);
        if (f.refundAnswerLost) throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
        return refund;
      },
    },
  };
  return { ...(await importOriginal<object>()), getUncachableStripeClient: async () => stripe };
});

const DAY = 86_400;
const tag = `ov${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const nowSec = Math.floor(Date.now() / 1000);
const orgIds: number[] = [];
const userIds: string[] = [];
let eventNo = 0;

async function deps() {
  const [{ db }, schema, { users }, { WebhookHandlers }, corrections, clockMod] = await Promise.all([
    import("../../server/db"),
    import("@shared/schema"),
    import("@shared/models/auth"),
    import("../../server/webhookHandlers"),
    import("../../server/services/refunds/openCorrections"),
    import("../../server/utils/clock"),
  ]);
  return { db, schema, users, WebhookHandlers, ...corrections, ...clockMod };
}

type OrgInsert = typeof import("@shared/schema").organizations.$inferInsert;
async function makeOrg(over: Partial<OrgInsert> = {}) {
  const { db, schema, users } = await deps();
  const key = `${tag}-${orgIds.length}`;
  await db.insert(users).values({ id: `${key}-owner`, email: `${key}@example.test` });
  userIds.push(`${key}-owner`);
  const [org] = await db
    .insert(schema.organizations)
    .values({
      name: `Overlap ${key}`, slug: key, ownerId: `${key}-owner`, subscriptionTier: "pro", subscriptionStatus: "active",
      stripeCustomerId: `cus_${key}`, stripeSubscriptionId: `sub_${key}_a`, ...over,
    })
    .returning();
  orgIds.push(org.id);
  return { id: org.id, key, customer: `cus_${key}`, a: `sub_${key}_a`, b: `sub_${key}_b` };
}
type Made = Awaited<ReturnType<typeof makeOrg>>;

const item = (price = "price_pro", over: object = {}) => ({ price: { id: price, recurring: { interval: "month" }, metadata: {} }, quantity: 1, ...over });
function sub(id: string, customer: string, startedDaysAgo: number, over: Partial<Sub> = {}): Sub {
  const created = nowSec - startedDaysAgo * DAY;
  const s: Sub = { id, customer, status: "active", created, start_date: created, ended_at: null, items: { data: [item()] }, ...over };
  f.subs.push(s);
  return s;
}
/** A paid 30-day invoice of a subscription, and its charge. */
function paid(s: Sub, name: string, cents: number, startedDaysAgo: number, over: Partial<Inv> = {}) {
  const start = nowSec - startedDaysAgo * DAY;
  const inv: Inv = {
    id: `in_${s.id}_${name}`, customer: s.customer, status: "paid", amount_paid: cents, created: start, billing_reason: "subscription_cycle",
    parent: { type: "subscription_details", subscription_details: { subscription: s.id } },
    lines: { data: [{ amount: cents, period: { start, end: start + 30 * DAY } }], has_more: false }, ...over,
  };
  const charge: Ch = {
    id: `ch_${s.id}_${name}`, customer: s.customer, amount: cents, amount_refunded: 0, refunded: false, disputed: false, paid: true,
    status: "succeeded", created: start, payment_intent: `pi_${s.id}_${name}`,
  };
  f.invoices.push(inv);
  f.charges.push(charge);
  return { inv, charge };
}

/** Deliver an event the way Stripe does. The same `id` twice is a redelivery. */
const send = async (type: string, object: unknown, id = `evt_${tag}_${eventNo++}`) => {
  const { WebhookHandlers } = await deps();
  await WebhookHandlers.processWebhook(Buffer.from(JSON.stringify({ id, type, data: { object } })), "sig");
};
const checkoutDone = (o: Made, subscriptionId: string) =>
  ({ id: `cs_${subscriptionId}`, mode: "subscription", customer: o.customer, subscription: subscriptionId, metadata: { organizationId: String(o.id) } });

const row = async (o: Made) => {
  const { db, schema } = await deps();
  return (await db.select().from(schema.organizations).where(eq(schema.organizations.id, o.id)))[0];
};
const requests = async (o: Made) => {
  const { db, schema } = await deps();
  return db.select().from(schema.refundRequests).where(eq(schema.refundRequests.organizationId, o.id)).orderBy(schema.refundRequests.id);
};
const alerts = async (o: Made, type: string) => {
  const { db, schema } = await deps();
  return db.select().from(schema.systemAlerts)
    .where(and(eq(schema.systemAlerts.type, type), sql`(${schema.systemAlerts.metadata}->>'organizationId' = ${String(o.id)} OR ${schema.systemAlerts.organizationId} = ${o.id})`))
    .orderBy(schema.systemAlerts.id);
};
const mailTo = (o: Made) => f.sent.filter((m) => m.to === `${o.key}@example.test`);
const refunded = (o: Made) => f.charges.filter((c) => c.customer === o.customer && c.amount_refunded > 0).map((c) => [c.id, c.amount_refunded]);
/** The refund sweep's part, for one organization of this file, `minutes` from now. */
const sweep = async (o: Made, minutes = 0) => {
  const { settleOpenCorrections, setSimulatedClockOffset } = await deps();
  setSimulatedClockOffset(minutes * 60_000);
  try { return await settleOpenCorrections({ organizationId: o.id, dueOnly: true }); } finally { setSimulatedClockOffset(0); }
};
const timeout = () => Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });

describe.runIf(realDbAvailable)("payments to us that are put right on their own", () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
  const secret = process.env.STRIPE_WEBHOOK_SECRET;

  beforeAll(() => { process.env.STRIPE_WEBHOOK_SECRET = "whsec_test"; });
  beforeEach(() => {
    Object.assign(f, { subs: [], invoices: [], charges: [], refundCalls: [], refunds: new Map(), cancels: [], fails: {}, refundAnswerLost: false, velocityTripped: false, sent: [] });
  });
  afterEach(async () => {
    // Out of the platform-wide refund brake other test files read.
    const { db, schema } = await deps();
    if (orgIds.length) await db.delete(schema.refundRequests).where(inArray(schema.refundRequests.organizationId, orgIds));
  });
  afterAll(async () => {
    if (secret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET;
    else process.env.STRIPE_WEBHOOK_SECRET = secret;
    const { db, schema, users } = await deps();
    const { deleteOrgRows } = await import("../helpers/deleteOrgRows");
    if (orgIds.length) {
      await db.delete(schema.systemAlerts).where(inArray(sql`${schema.systemAlerts.metadata}->>'organizationId'`, orgIds.map(String)));
      await deleteOrgRows(db, orgIds);
      await db.delete(users).where(inArray(users.id, userIds));
    }
    await db.delete(schema.stripeProcessedEvents).where(like(schema.stripeProcessedEvents.stripeEventId, `evt_${tag}%`));
  });

  /** Plan A since ten days, paid for thirty; plan B bought just now. */
  const twoPlans = async (centsA = 4900) => {
    const o = await makeOrg();
    const a = sub(o.a, o.customer, 10);
    const { inv, charge } = paid(a, "1", centsA, 10);
    const b = sub(o.b, o.customer, 0, { items: { data: [item("price_scale")] } });
    const first = paid(b, "1", 14900, 0);
    return { o, a, b, inv, charge, first };
  };

  describe("1. two paid plans at once", () => {
    const settled = async (o: Made, cents: number) => {
      expect(f.cancels).toEqual([o.a]);
      expect(refunded(o)).toEqual([[`ch_${o.a}_1`, cents]]);
      expect(await row(o)).toMatchObject({ stripeSubscriptionId: o.b, subscriptionTier: "scale", subscriptionStatus: "active" });
    };

    it("the checkout: the older is ended, twenty of its thirty days go back, everyone is told once", async () => {
      const { o, a, b, first } = await twoPlans();
      const done = checkoutDone(o, b.id);
      await send("checkout.session.completed", done, `evt_${tag}_same`);
      await settled(o, 3267); // 4900 × 20/30, rounded up
      expect(f.refundCalls).toHaveLength(1);
      const [r] = await requests(o);
      expect(r).toMatchObject({ status: "processed", amountCents: 3267, autoApproved: true, brake: null, stripeChargeId: `ch_${o.a}_1` });
      expect(f.refundCalls[0]).toEqual({ charge: `ch_${o.a}_1`, amount: 3267, key: `refund_request:${r.id}` });

      const mail = mailTo(o).filter((m) => m.subject.includes("refund"));
      expect(mail).toHaveLength(1);
      expect(mail[0].text).toContain("$32.67");
      expect(mail[0].text).toContain("kept the newer one");
      const [alert] = await alerts(o, "second_subscription");
      expect(alert).toMatchObject({ severity: "info", metadata: { state: "settled" } });
      expect(alert.message).toContain("$32.67");
      expect(await alerts(o, "refund_correction_made")).toHaveLength(1);

      // Everything else Stripe sends about it, and all of it again.
      for (let i = 0; i < 2; i++) {
        await send("customer.subscription.created", b);
        await send("invoice.paid", first.inv);
        await send("invoice.payment_succeeded", first.inv);
        await send("customer.subscription.updated", a);
        await send("customer.subscription.deleted", a);
        await send("checkout.session.completed", done);
        await send("checkout.session.completed", done, `evt_${tag}_same`);
      }
      await sweep(o, 60);
      await settled(o, 3267);
      expect(f.refundCalls).toHaveLength(1);
      expect(mailTo(o).filter((m) => m.subject.includes("refund"))).toHaveLength(1);
    });

    it("found by the subscription's own event, with no checkout event", async () => {
      const { o, b } = await twoPlans();
      await send("customer.subscription.created", b);
      await settled(o, 3267);
    });

    it("events at the same moment refund once", async () => {
      const { o, a, b, first } = await twoPlans();
      const all = [
        send("checkout.session.completed", checkoutDone(o, b.id)), send("customer.subscription.created", b), send("customer.subscription.updated", b),
        send("invoice.paid", first.inv), send("customer.subscription.updated", a), sweep(o),
      ];
      await Promise.allSettled(all);
      // Stripe sends again what failed.
      await send("customer.subscription.updated", b);
      await sweep(o, 60);
      await settled(o, 3267);
      expect(f.refundCalls).toHaveLength(1);
      expect(await requests(o)).toHaveLength(1);
    });

    it("late events about the older one do not take the customer back to it", async () => {
      const { o, a, b } = await twoPlans();
      const { db, schema } = await deps();
      await db.update(schema.organizations).set({ stripeSubscriptionId: b.id, subscriptionTier: "scale" }).where(eq(schema.organizations.id, o.id));
      // Each time, a read that only putting it right needs fails: what the event itself wrote stands.
      f.fails = { "subscriptions.list": timeout() };
      await send("customer.subscription.updated", a);
      expect(await row(o)).toMatchObject({ stripeSubscriptionId: b.id, subscriptionTier: "scale" });
      f.fails = { "prices.retrieve": timeout() };
      await send("checkout.session.completed", checkoutDone(o, a.id));
      expect(await row(o)).toMatchObject({ stripeSubscriptionId: b.id, subscriptionTier: "scale" });
      expect(f.cancels).toEqual([]);
      expect(f.refundCalls).toEqual([]); // not ended yet, so not refunded yet
      f.fails = {};
      await sweep(o, 60);
      await settled(o, 3267);
    });

    it("more than $500 is not sent: the older is ended, the founder is asked, and their yes sends it", async () => {
      const { o, b } = await twoPlans(90_000);
      await send("checkout.session.completed", checkoutDone(o, b.id));
      expect(f.cancels).toEqual([o.a]);
      expect(f.refundCalls).toEqual([]);
      const [r] = await requests(o);
      expect(r).toMatchObject({ status: "pending", brake: "B8", autoApproved: false, amountCents: 60_000 });
      const [ask] = await alerts(o, "refund_request");
      expect(ask).toMatchObject({ severity: "critical" });
      expect(ask.message).toContain("over $500");
      expect((await alerts(o, "second_subscription"))[0]).toMatchObject({ severity: "critical", metadata: { state: "to_settle" } });
      expect(mailTo(o).filter((m) => m.subject.includes("refund"))).toEqual([]);
      await sweep(o, 60);
      expect(f.refundCalls).toEqual([]);

      const { approveRefundRequest } = await import("../../server/services/refunds/refundQueue");
      await approveRefundRequest(r.id, "founder");
      expect(refunded(o)).toEqual([[`ch_${o.a}_1`, 60_000]]);
      await sweep(o, 60 * 24);
      expect((await alerts(o, "second_subscription"))[0]).toMatchObject({ severity: "info", metadata: { state: "settled" } });
      expect(f.refundCalls).toHaveLength(1);
      expect(await row(o)).toMatchObject({ stripeSubscriptionId: o.b, subscriptionTier: "scale" }); // a yes does not end the plan
    });

    it("$500 exactly is sent", async () => {
      const { o, b } = await twoPlans(75_000);
      await send("checkout.session.completed", checkoutDone(o, b.id));
      expect(refunded(o)).toEqual([[`ch_${o.a}_1`, 50_000]]);
    });

    it("while refunds are paused, nothing is sent", async () => {
      f.velocityTripped = true;
      const { o, b } = await twoPlans();
      await send("checkout.session.completed", checkoutDone(o, b.id));
      expect(f.refundCalls).toEqual([]);
      expect((await requests(o))[0]).toMatchObject({ status: "pending", brake: "B7" });
    });

    it.each([[1000, 3267], [3000, 1900], [4900, 0]])("$%i cents were already refunded: only what is left can go back", async (before, more) => {
      const { o, b, charge } = await twoPlans();
      charge.amount_refunded = before;
      charge.refunded = before === charge.amount;
      await send("checkout.session.completed", checkoutDone(o, b.id));
      expect(charge.amount_refunded).toBe(before + more);
      expect(f.refundCalls).toHaveLength(more ? 1 : 0);
      expect(f.cancels).toEqual([o.a]);
    });

    it("refunded by a person between working it out and sending it: held for the founder", async () => {
      const { o, b, charge } = await twoPlans();
      f.fails["refunds.create"] = Object.assign(new Error("try later"), { type: "StripeInvalidRequestError", statusCode: 400 });
      await send("checkout.session.completed", checkoutDone(o, b.id));
      f.fails = {};
      charge.amount_refunded = 1000;
      const before = f.refundCalls.length;
      const { approveRefundRequest } = await import("../../server/services/refunds/refundQueue");
      expect(await approveRefundRequest((await requests(o))[0].id, "founder")).toMatchObject({ result: { outcome: "queued", reason: expect.stringContaining(`on charge ${charge.id} in Stripe`) } });
      expect(f.refundCalls).toHaveLength(before);
      expect(charge.amount_refunded).toBe(1000);
    });

    it("every paid invoice that reaches into the overlap counts, each on its own charge", async () => {
      const { o, a, b } = await twoPlans();
      const seats = paid(a, "seats", 2000, 5, { billing_reason: "subscription_update", lines: { data: [{ amount: 2000, period: { start: nowSec - 5 * DAY, end: nowSec + 20 * DAY } }], has_more: false } });
      paid(a, "old", 4900, 40); // over before the newer one started
      a.items.data.push(item("price_seat", { quantity: 3, price: { id: "price_seat", metadata: { type: "seat_addon" } } }));
      await send("checkout.session.completed", checkoutDone(o, b.id));
      expect(refunded(o)).toEqual([[`ch_${o.a}_1`, 3267], [seats.charge.id, 1600]]);
      const [alert] = await alerts(o, "second_subscription");
      expect(alert.message).toContain("3 extra seats");
    });

    it("an invoice with many lines is read to the end", async () => {
      const { o, b, inv } = await twoPlans();
      Object.assign(inv, { allLines: inv.lines.data, lines: { data: [{ amount: 1, period: null }], has_more: true } });
      await send("checkout.session.completed", checkoutDone(o, b.id));
      await settled(o, 3267);
    });

    it.each([
      ["a line does not say what time it is for", (x: Awaited<ReturnType<typeof twoPlans>>) => { x.inv.lines.data[0].period = null; }],
      ["the charge cannot be found", () => { f.charges = f.charges.filter((c) => !c.id.endsWith("_a_1")); }],
    ])("%s: nothing is refunded and the founder is asked", async (_n, spoil) => {
      const x = await twoPlans();
      spoil(x);
      await send("checkout.session.completed", checkoutDone(x.o, x.b.id));
      expect(f.refundCalls).toEqual([]);
      expect(await requests(x.o)).toEqual([]);
      const [alert] = await alerts(x.o, "second_subscription");
      expect(alert).toMatchObject({ severity: "critical", metadata: { state: "needs_founder" } });
      expect(alert.message).toContain(x.inv.id);
    });

    it.each([
      ["Stripe does not say which is newer", (x: Awaited<ReturnType<typeof twoPlans>>) => { delete x.a.created; }],
      ["the other subscription is not one of our plans", (x: Awaited<ReturnType<typeof twoPlans>>) => { x.a.items.data = [item("price_other_product")]; }],
      ["the older one has an unpaid bill", (x: Awaited<ReturnType<typeof twoPlans>>) => { x.a.status = "past_due"; }],
      ["the newer one is not paid yet", (x: Awaited<ReturnType<typeof twoPlans>>) => { x.b.status = "past_due"; }],
    ])("%s: nothing is ended or refunded, and the founder is told", async (_n, spoil) => {
      const x = await twoPlans();
      spoil(x);
      await send("checkout.session.completed", checkoutDone(x.o, x.b.id));
      expect(f.cancels).toEqual([]);
      expect(f.refundCalls).toEqual([]);
      expect((await alerts(x.o, "second_subscription"))[0]).toMatchObject({ severity: "critical" });
    });

    it("the newer one is paid later: it is put right then", async () => {
      const { o, b, first } = await twoPlans();
      b.status = "past_due";
      await send("checkout.session.completed", checkoutDone(o, b.id));
      expect(f.cancels).toEqual([]);
      b.status = "active";
      await send("invoice.paid", first.inv);
      await settled(o, 3267);
    });

    it("Stripe cannot be reached: the event still counts, and the sweep finishes it", async () => {
      const { o, b } = await twoPlans();
      f.fails["subscriptions.cancel"] = timeout();
      await send("checkout.session.completed", checkoutDone(o, b.id));
      expect((await alerts(o, "second_subscription"))[0]).toMatchObject({ severity: "critical", metadata: { state: "to_settle" } });
      f.fails = {};
      expect(await sweep(o)).toEqual({ settled: 0, open: 0 }); // not due yet
      await sweep(o, 11);
      await settled(o, 3267);
    });

    it("the process died after the work was written down: the sweep does it", async () => {
      const { o, b } = await twoPlans();
      const { db, schema, recordSecondSubscription } = await deps();
      await db.transaction((tx) => recordSecondSubscription(tx as never, { organizationId: o.id, subscriptionId: b.id, otherSubscriptionIds: [o.a] }));
      // The pass that died held it.
      await db.update(schema.systemAlerts)
        .set({ metadata: sql`${schema.systemAlerts.metadata} || ${JSON.stringify({ leaseUntil: new Date(Date.now() + 5 * 60_000).toISOString() })}::jsonb` })
        .where(eq(schema.systemAlerts.id, (await alerts(o, "second_subscription"))[0].id));
      await sweep(o);
      expect(f.cancels).toEqual([]);
      await sweep(o, 6);
      await settled(o, 3267);
    });

    it("the process died with the refund written down but not sent: it is sent, once", async () => {
      const { o, b } = await twoPlans();
      const { db, schema } = await deps();
      await db.insert(schema.refundRequests).values({
        organizationId: o.id, stripeChargeId: `ch_${o.a}_1`, amountCents: 3267, reason: "x", status: "pending", autoApproved: true,
        eligibility: { correction: { kind: "plan_overlap", subscriptionId: o.a, invoiceId: `in_${o.a}_1`, refundedBeforeCents: 0 } }, dueAt: new Date(Date.now() + DAY * 1000),
      });
      await send("checkout.session.completed", checkoutDone(o, b.id));
      await settled(o, 3267);
      expect(await requests(o)).toHaveLength(1);
    });

    it("the refund went out but Stripe's answer was lost: never sent again, and the founder is told", async () => {
      f.refundAnswerLost = true;
      const { o, a, b } = await twoPlans();
      await send("checkout.session.completed", checkoutDone(o, b.id));
      f.refundAnswerLost = false;
      expect((await requests(o))[0].status).toBe("uncertain");
      for (let i = 1; i <= 3; i++) {
        await send("customer.subscription.updated", a);
        await sweep(o, i * 400);
      }
      expect(f.refundCalls).toHaveLength(1);
      expect(refunded(o)).toEqual([[`ch_${o.a}_1`, 3267]]);
      const [alert] = await alerts(o, "second_subscription");
      expect(alert.severity).toBe("critical");
      expect(alert.message).toContain("may or may not have gone out");
    });

    it("the refund reaches our books once, for the part that was refunded", async () => {
      const { o, b, charge } = await twoPlans();
      await send("checkout.session.completed", checkoutDone(o, b.id));
      const event = { ...charge, refunds: { data: [{ id: "re_x" }] } };
      await send("charge.refunded", event);
      await send("charge.refunded", event);
      const { db, schema } = await deps();
      const rows = await db.select().from(schema.financialLedger).where(eq(schema.financialLedger.externalEventId, `stripe:refund:${charge.id}:3267`));
      expect(rows).toHaveLength(1);
      expect(Math.abs(rows[0].amountCents)).toBe(3267);
    });

    it("the customer's own guarantee is still theirs", async () => {
      const { o, b } = await twoPlans();
      await send("checkout.session.completed", checkoutDone(o, b.id));
      const { requestGuaranteeRefund } = await import("../../server/services/refunds/requestGuaranteeRefund");
      const org = await row(o);
      await requestGuaranteeRefund({ organization: org as never, userId: org.ownerId, reason: "not for me", actor: { userId: org.ownerId } });
      const rows = await requests(o);
      expect(rows.map((r) => [r.stripeChargeId, r.status])).toEqual([[`ch_${o.a}_1`, "processed"], [`ch_${o.b}_1`, "processed"]]);
      expect(await row(o)).toMatchObject({ subscriptionTier: "free" });
    });

    it("an event about the older one that was read before the newer one was applied does not overwrite it", async () => {
      const { o, a, b } = await twoPlans();
      const { db, schema } = await deps();
      let late: Promise<unknown> = Promise.resolve();
      await db.transaction(async (tx) => {
        await tx.update(schema.organizations).set({ stripeSubscriptionId: b.id, subscriptionTier: "scale" }).where(eq(schema.organizations.id, o.id));
        late = send("customer.subscription.updated", a).then(() => "applied", () => "failed");
        await new Promise((done) => setTimeout(done, 1500));
      });
      expect(await late).toBe("failed"); // so Stripe sends it again
      expect(await row(o)).toMatchObject({ stripeSubscriptionId: b.id, subscriptionTier: "scale" });
      await send("customer.subscription.updated", a);
      await settled(o, 3267);
    });

    it("two processes with the same charge write and send one refund", async () => {
      const { o, charge } = await twoPlans();
      const { refundUnowedCharge } = await import("../../server/services/refunds/correctionRefund");
      const args = { organization: { id: o.id, name: o.key }, charge, owedCents: 3267, correction: { kind: "plan_overlap" as const, subscriptionId: o.a, invoiceId: `in_${o.a}_1` } };
      await Promise.all([refundUnowedCharge(args), refundUnowedCharge(args), refundUnowedCharge(args)]);
      expect(await requests(o)).toHaveLength(1);
      expect(f.refundCalls).toHaveLength(1);
    });

    it("a guarantee refund of a plan from before both of them changes nothing", async () => {
      const { o, b } = await twoPlans();
      const { db, schema } = await deps();
      const past = paid(sub(`${o.a}_past`, o.customer, 90, { status: "canceled", ended_at: nowSec - 80 * DAY }), "1", 4900, 90);
      await db.insert(schema.refundRequests).values({
        organizationId: o.id, stripeChargeId: past.charge.id, amountCents: 4900, reason: "x", status: "processed", autoApproved: true,
        eligibility: {}, processedAt: new Date((nowSec - 80 * DAY) * 1000), dueAt: new Date(),
      });
      await send("checkout.session.completed", checkoutDone(o, b.id));
      await settled(o, 3267);
    });

    it("one plan that replaces another that had ended is left alone", async () => {
      const o = await makeOrg();
      paid(sub(o.a, o.customer, 40, { status: "canceled", ended_at: nowSec - 5 * DAY }), "1", 4900, 20);
      const b = sub(o.b, o.customer, 0);
      await send("checkout.session.completed", checkoutDone(o, b.id));
      await send("customer.subscription.created", b);
      expect(await alerts(o, "second_subscription")).toEqual([]);
      expect(f.refundCalls).toEqual([]);
    });
  });

  describe("3. a charge after a guarantee refund ended the plan", () => {
    /** Plan A was refunded a day ago and ended here; Stripe never cancelled it. */
    const refundedPlan = async (over: Partial<OrgInsert> = {}) => {
      const { db, schema } = await deps();
      const o = await makeOrg({ subscriptionTier: "free", subscriptionStatus: "cancelled", subscriptionEndedAt: new Date(Date.now() - DAY * 1000), ...over });
      const a = sub(o.a, o.customer, 30);
      const first = paid(a, "1", 4900, 30);
      Object.assign(first.charge, { amount_refunded: 4900, refunded: true });
      await db.insert(schema.refundRequests).values({
        organizationId: o.id, stripeChargeId: first.charge.id, amountCents: 4900, reason: "not for me", status: "processed", autoApproved: true,
        eligibility: {}, processedAt: new Date(Date.now() - DAY * 1000), dueAt: new Date(),
      });
      return { o, a, first };
    };

    it("the renewal is refunded in full, the subscription ended, and both are told once", async () => {
      const { o, a } = await refundedPlan();
      const { inv, charge } = paid(a, "2", 4900, 0);
      await send("invoice.paid", inv);
      expect(charge.amount_refunded).toBe(4900);
      expect(f.cancels).toEqual([o.a]);
      expect(mailTo(o)).toHaveLength(1);
      expect(mailTo(o)[0].text).toContain("charged again");
      const [alert] = await alerts(o, "ended_plan_still_billing");
      expect(alert).toMatchObject({ status: "resolved", metadata: { state: "settled" } });
      expect(alert.message).toContain("$49.00");

      await send("invoice.payment_succeeded", inv);
      await send("invoice.paid", inv);
      await send("customer.subscription.updated", { ...a, status: "active" });
      await sweep(o, 60);
      expect(f.refundCalls).toHaveLength(1);
      expect(mailTo(o)).toHaveLength(1);
      expect(await alerts(o, "ended_plan_still_billing")).toHaveLength(1);
      expect(await row(o)).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "cancelled" });
    });

    it("its two paid events at the same moment refund once", async () => {
      const { o, a } = await refundedPlan();
      const { inv, charge } = paid(a, "2", 4900, 0);
      await Promise.allSettled([send("invoice.paid", inv), send("invoice.payment_succeeded", inv), send("customer.subscription.updated", a)]);
      await sweep(o, 60);
      expect(charge.amount_refunded).toBe(4900);
      expect(f.refundCalls).toHaveLength(1);
    });

    it("no charge since the refund: the subscription is ended and nothing is refunded", async () => {
      const { o, a } = await refundedPlan();
      await send("customer.subscription.updated", a);
      expect(f.cancels).toEqual([o.a]);
      expect(f.refundCalls).toEqual([]);
    });

    it("a charge from BEFORE the refund is not touched", async () => {
      const { a } = await refundedPlan();
      const earlier = paid(a, "seats", 2000, 5);
      const { inv, charge } = paid(a, "2", 4900, 0);
      await send("invoice.paid", inv);
      expect([earlier.charge.amount_refunded, charge.amount_refunded]).toEqual([0, 4900]);
    });

    it("more than $500 waits for the founder", async () => {
      const { o, a } = await refundedPlan();
      const { inv } = paid(a, "2", 50_001, 0);
      await send("invoice.paid", inv);
      expect(f.refundCalls).toEqual([]);
      expect(f.cancels).toEqual([o.a]);
      expect((await requests(o))[1]).toMatchObject({ status: "pending", brake: "B8", amountCents: 50_001 });
      expect((await alerts(o, "ended_plan_still_billing"))[0]).toMatchObject({ status: "new", severity: "critical" });
    });

    it("Stripe will not cancel it: the charge goes back anyway, the alert stays, and the sweep tries again", async () => {
      const { o, a } = await refundedPlan();
      const { inv, charge } = paid(a, "2", 4900, 0);
      f.fails["subscriptions.cancel"] = timeout();
      await send("invoice.paid", inv);
      expect(charge.amount_refunded).toBe(4900);
      expect((await alerts(o, "ended_plan_still_billing"))[0]).toMatchObject({ status: "new", severity: "critical" });
      f.fails = {};
      await sweep(o, 60);
      expect(f.cancels).toEqual([o.a]);
      expect((await alerts(o, "ended_plan_still_billing"))[0].status).toBe("resolved");
      expect(f.refundCalls).toHaveLength(1);
    });

    it("they have a new plan since: the old one's charge goes back, the new plan stays", async () => {
      const { o, a } = await refundedPlan({ subscriptionTier: "scale", subscriptionStatus: "active", subscriptionEndedAt: null, stripeSubscriptionId: `sub_${tag}_new` });
      const b = sub(`sub_${tag}_new`, o.customer, 0.5, { items: { data: [item("price_scale")] } });
      const fresh = paid(b, "1", 14900, 0.5);
      const { inv, charge } = paid(a, "2", 4900, 0);
      await send("invoice.paid", inv);
      await send("invoice.paid", fresh.inv);
      expect([charge.amount_refunded, fresh.charge.amount_refunded]).toEqual([4900, 0]);
      expect(await row(o)).toMatchObject({ subscriptionTier: "scale", stripeSubscriptionId: b.id });
      expect(f.cancels).toEqual([o.a]);
    });

    it("Stripe cannot be read: the event fails, and works when it is sent again", async () => {
      const { a } = await refundedPlan();
      const { inv, charge } = paid(a, "2", 4900, 0);
      f.fails["invoices.list"] = timeout();
      await expect(send("invoice.paid", inv, `evt_${tag}_again`)).rejects.toThrow();
      f.fails = {};
      await send("invoice.paid", inv, `evt_${tag}_again`);
      expect(charge.amount_refunded).toBe(4900);
    });

    it("an alert that was left for the founder is taken up again when it happens again", async () => {
      const { o, a } = await refundedPlan();
      const { db, schema } = await deps();
      await db.insert(schema.systemAlerts).values({ organizationId: null, type: "ended_plan_still_billing", severity: "critical", title: "x", message: "x", metadata: { organizationId: o.id, subscriptionId: a.id } });
      const { inv, charge } = paid(a, "2", 4900, 0);
      await send("invoice.paid", inv);
      expect(charge.amount_refunded).toBe(4900);
    });

    it("no event reached us: the dunning sweep finds the charge", async () => {
      const { o, a } = await refundedPlan();
      const { charge } = paid(a, "2", 4900, 0);
      const { dunningService } = await import("../../server/services/dunning");
      const real = dunningService.getEndedPlansToSettle.bind(dunningService);
      const spy = vi.spyOn(dunningService, "getEndedPlansToSettle").mockImplementation(async () => (await real()).filter((x) => x.id === o.id));
      try { await dunningService.settleEndedPlans(); } finally { spy.mockRestore(); }
      await sweep(o);
      expect(charge.amount_refunded).toBe(4900);
      expect(f.cancels).toEqual([o.a]);
    });

    it("a plan that ended without a guarantee refund is not refunded", async () => {
      const o = await makeOrg({ subscriptionTier: "free", subscriptionStatus: "cancelled", subscriptionEndedAt: new Date(Date.now() - DAY * 1000) });
      const { inv, charge } = paid(sub(o.a, o.customer, 30), "2", 4900, 0);
      await send("invoice.paid", inv);
      expect(charge.amount_refunded).toBe(0);
      expect(await alerts(o, "ended_plan_still_billing")).toEqual([]);
    });
  });

  describe("4. one charge that two rules reach is refunded once, for the right total", () => {
    const lasting = (x: ReturnType<typeof paid>, days: number) => {
      const period = x.inv.lines.data[0].period!;
      period.end = period.start + days * DAY;
      return x;
    };
    const queue = async () => import("../../server/services/refunds/refundQueue");
    const waiting = async (o: Made) => (await requests(o)).filter((r) => r.status === "pending");
    const ask = async (o: Made) => {
      const { requestGuaranteeRefund } = await import("../../server/services/refunds/requestGuaranteeRefund");
      const org = await row(o);
      return requestGuaranteeRefund({ organization: org as never, userId: org.ownerId, reason: "not for me", actor: { userId: org.ownerId } });
    };
    const point = async (o: Made, stripeSubscriptionId: string | null) => {
      const { db, schema } = await deps();
      await db.update(schema.organizations).set({ stripeSubscriptionId }).where(eq(schema.organizations.id, o.id));
    };

    /**
     * Plan A was refunded under the guarantee and ended here, but Stripe went
     * on and charged it again (`late`). Then plan B was bought. The overlap
     * covers only part of that charge; all of it is owed back.
     */
    const chargedAgainThenNewPlan = async ({ cents = 4900, refundDaysAgo = 6, chargedDaysAgo = 5, boughtDaysAgo = 4, periodDays = 30 } = {}) => {
      const { db, schema } = await deps();
      const endedAt = new Date((nowSec - refundDaysAgo * DAY) * 1000);
      const o = await makeOrg({ subscriptionTier: "free", subscriptionStatus: "cancelled", subscriptionEndedAt: endedAt });
      const a = sub(o.a, o.customer, 30);
      const first = paid(a, "1", 4900, 30);
      Object.assign(first.charge, { amount_refunded: 4900, refunded: true });
      await db.insert(schema.refundRequests).values({
        organizationId: o.id, stripeChargeId: first.charge.id, amountCents: 4900, reason: "not for me", status: "processed", autoApproved: true,
        eligibility: {}, processedAt: endedAt, dueAt: new Date(),
      });
      const late = lasting(paid(a, "2", cents, chargedDaysAgo), periodDays);
      const b = sub(o.b, o.customer, boughtDaysAgo, { items: { data: [item("price_scale")] } });
      const fresh = paid(b, "1", 14900, boughtDaysAgo);
      return { o, a, b, first, late, fresh };
    };
    type Both = Awaited<ReturnType<typeof chargedAgainThenNewPlan>>;
    const deliver = {
      overlap: (x: Both) => send("checkout.session.completed", checkoutDone(x.o, x.b.id)),
      late: (x: Both) => send("invoice.paid", x.late.inv),
    };
    /** What `requests` holds besides the guarantee refund. */
    const made = async (o: Made) => (await requests(o)).slice(1);
    const wholeOnce = async (x: Both, cents = 4900) => {
      expect(x.late.charge.amount_refunded).toBe(cents);
      expect(x.fresh.charge.amount_refunded).toBe(0);
      expect(f.refunds.size).toBe(1);
      expect((await made(x.o)).map((r) => [r.status, r.amountCents, r.stripeChargeId])).toEqual([["processed", cents, x.late.charge.id]]);
      expect(mailTo(x.o).filter((m) => m.subject.includes("refund"))).toHaveLength(1);
      expect(await row(x.o)).toMatchObject({ stripeSubscriptionId: x.o.b, subscriptionStatus: "active" });
      expect(f.cancels).toEqual([x.o.a]);
    };

    it.each([["overlap", "late"], ["late", "overlap"]] as const)("the %s event first, then the %s one, and all of it again", async (one, two) => {
      const x = await chargedAgainThenNewPlan();
      await deliver[one](x);
      await deliver[two](x);
      await wholeOnce(x);
      for (let i = 1; i <= 2; i++) {
        await deliver[two](x);
        await deliver[one](x);
        await send("customer.subscription.updated", x.a);
        await send("customer.subscription.created", x.b);
        await sweep(x.o, i * 400);
      }
      await wholeOnce(x);
      expect(mailTo(x.o).find((m) => m.subject.includes("refund"))!.text).toContain("charged again");
    });

    it("both events at the same moment, twice", async () => {
      const x = await chargedAgainThenNewPlan();
      for (let i = 0; i < 2; i++) await Promise.allSettled([deliver.overlap(x), deliver.late(x), send("customer.subscription.created", x.b), send("customer.subscription.updated", x.a), sweep(x.o)]);
      await deliver.late(x);
      await sweep(x.o, 60);
      await wholeOnce(x);
    });

    it("the event of the charge never comes, and its period was over before the new plan: it still goes back whole", async () => {
      const x = await chargedAgainThenNewPlan({ refundDaysAgo: 12, chargedDaysAgo: 11, boughtDaysAgo: 2, periodDays: 7 });
      await deliver.overlap(x);
      await wholeOnce(x);
    });

    it.each([
      ["invoices.list", timeout()], ["charges.retrieve", timeout()], ["subscriptions.cancel", timeout()],
      ["refunds.create", Object.assign(new Error("try later"), { type: "StripeRateLimitError", statusCode: 429 })],
    ])("%s fails between the two: the whole goes back once when it works again", async (method, error) => {
      const x = await chargedAgainThenNewPlan();
      f.fails = { [method]: error };
      await deliver.overlap(x);
      await deliver.late(x).catch(() => undefined);
      f.fails = {};
      await deliver.late(x);
      await sweep(x.o, 60);
      // A failed try is tried again by the refund sweep, or sent by the founder.
      for (const r of await waiting(x.o)) expect((await (await queue()).approveRefundRequest(r.id, "founder"))).toMatchObject({ result: { outcome: "processed" } });
      await wholeOnce(x);
    });

    it.each([["overlap", "late"], ["late", "overlap"]] as const)("more than $500, %s first: no part of it is sent alone, one item waits, and a yes sends all of it", async (one, two) => {
      const x = await chargedAgainThenNewPlan({ cents: 60_000, boughtDaysAgo: 1, periodDays: 10 }); // the overlap alone is $360
      await deliver[one](x);
      await deliver[two](x);
      expect(f.refundCalls).toEqual([]);
      const items = await waiting(x.o);
      expect(items.map((r) => [r.brake, r.amountCents])).toEqual([["B8", 60_000]]);
      expect(await (await queue()).approveRefundRequest(items[0].id, "founder")).toMatchObject({ result: { outcome: "processed", amountCents: 60_000 } });
      await sweep(x.o, 400);
      await wholeOnce(x, 60_000);
      for (const type of ["second_subscription", "ended_plan_still_billing"]) for (const a of await alerts(x.o, type)) expect(a.metadata).toMatchObject({ state: "settled" });
    });

    it("while refunds are paused: one item waits, for all of it", async () => {
      f.velocityTripped = true;
      const x = await chargedAgainThenNewPlan();
      await deliver.overlap(x);
      await deliver.late(x);
      expect(f.refundCalls).toEqual([]);
      const items = await waiting(x.o);
      expect(items.map((r) => [r.brake, r.amountCents])).toEqual([["B7", 4900]]);
      await (await queue()).approveRefundRequest(items[0].id, "founder");
      await wholeOnce(x);
    });

    it("the item waits and the founder refunds the charge in Stripe instead: it closes by itself", async () => {
      const x = await chargedAgainThenNewPlan({ cents: 60_000 });
      await deliver.late(x);
      expect(await waiting(x.o)).toHaveLength(1);
      x.late.charge.amount_refunded = 60_000;
      await sweep(x.o, 400);
      expect(await waiting(x.o)).toEqual([]);
      expect((await alerts(x.o, "refund_request")).map((a) => a.status)).toEqual(["resolved"]);
      expect((await alerts(x.o, "ended_plan_still_billing"))[0].status).toBe("resolved");
      expect(f.refundCalls).toEqual([]);
    });

    it("the founder says no: neither rule asks again or sends anything", async () => {
      const x = await chargedAgainThenNewPlan({ cents: 60_000, boughtDaysAgo: 1, periodDays: 10 });
      await deliver.overlap(x);
      const [item1] = await waiting(x.o);
      await (await queue()).denyRefundRequest(item1.id, "founder", "Agreed with the customer.");
      await deliver.late(x);
      await sweep(x.o, 400);
      expect((await made(x.o)).map((r) => [r.status, r.processedBy])).toEqual([["denied", "founder"]]);
      expect(f.refundCalls).toEqual([]);
    });

    it("the charge was read just before another request gave it back: nothing is written or asked", async () => {
      const { o, charge } = await twoPlans();
      const { db, schema } = await deps();
      await db.insert(schema.refundRequests).values({
        organizationId: o.id, stripeChargeId: charge.id, amountCents: 4900, reason: "not for me", status: "processed", autoApproved: true, eligibility: {}, processedAt: new Date(), dueAt: new Date(),
      });
      const { refundUnowedCharge } = await import("../../server/services/refunds/correctionRefund");
      const args = { organization: { id: o.id, name: o.key }, charge, owedCents: 3267, correction: { kind: "plan_overlap" as const, subscriptionId: o.a, invoiceId: `in_${o.a}_1` } };
      expect(await refundUnowedCharge(args)).toMatchObject({ state: "nothing_left" });
      expect(await requests(o)).toHaveLength(1);
    });

    it("only a part was sent before this rule: the stuck item is closed, the founder is told what to refund in Stripe, and it clears itself", async () => {
      const x = await chargedAgainThenNewPlan();
      const { db, schema } = await deps();
      const correction = (kind: string) => ({ correction: { kind, subscriptionId: x.o.a, invoiceId: x.late.inv.id, refundedBeforeCents: 0 } });
      const base = { organizationId: x.o.id, stripeChargeId: x.late.charge.id, reason: "x", dueAt: new Date() };
      await db.insert(schema.refundRequests).values({ ...base, amountCents: 4737, status: "processed", autoApproved: true, processedAt: new Date(), eligibility: correction("plan_overlap") });
      const [stuck] = await db.insert(schema.refundRequests).values({ ...base, amountCents: 163, status: "pending", autoApproved: false, brake: "B1", eligibility: correction("charged_after_refund") }).returning();
      x.late.charge.amount_refunded = 4737;

      // Approving it is refused, and says what to do instead.
      const said = await (await queue()).approveRefundRequest(stuck.id, "founder");
      const reason = (said as { result: { reason: string } }).result.reason;
      expect(reason).toContain("already refunded $47.37 of this charge");
      expect(reason).toContain(`on charge ${x.late.charge.id} in Stripe`);
      // 2026-12-31: it names the page to close it on, where it used to name the route.
      expect(reason).toContain(`close request #${stuck.id} under "Refund requests" on the Decisions page`);
      expect((await alerts(x.o, "refund_request")).at(-1)).toMatchObject({ status: "new", message: expect.stringContaining(reason) });

      await deliver.late(x);
      expect(await waiting(x.o)).toEqual([]);
      expect((await alerts(x.o, "refund_request")).map((a) => a.status)).toEqual(["resolved"]);
      const open = (await alerts(x.o, "ended_plan_still_billing"))[0];
      expect(open).toMatchObject({ status: "new", severity: "critical" });
      expect(open.message).toContain("$1.63 of charge");
      expect(open.message).toContain("Refund the rest in Stripe");
      await sweep(x.o, 60);
      expect(await waiting(x.o)).toEqual([]);
      expect((await alerts(x.o, "ended_plan_still_billing"))[0]).toMatchObject({ status: "new", severity: "critical", message: expect.stringContaining("Refund the rest in Stripe") });

      x.late.charge.amount_refunded = 4900; // done in Stripe
      await sweep(x.o, 400);
      expect((await alerts(x.o, "ended_plan_still_billing"))[0]).toMatchObject({ status: "resolved", severity: "info" });
      expect(f.refundCalls).toEqual([]);
    });

    describe("the customer's own request for the older plan's charge", () => {
      /** They asked too late to be refunded on our own, so it waits; then they bought another plan. */
      const askedThenTwoPlans = async () => {
        const o = await makeOrg();
        const { charge } = lasting(paid(sub(o.a, o.customer, 40), "1", 4900, 40), 60);
        await ask(o);
        const [request] = await waiting(o);
        expect(request).toMatchObject({ brake: "B5", amountCents: 4900 });
        const b = sub(o.b, o.customer, 0, { items: { data: [item("price_scale")] } });
        paid(b, "1", 14900, 0);
        await send("checkout.session.completed", checkoutDone(o, b.id));
        expect(f.refundCalls).toEqual([]);
        expect(await waiting(o)).toHaveLength(1);
        expect((await alerts(o, "second_subscription"))[0]).toMatchObject({ severity: "critical", metadata: { state: "to_settle" } });
        return { o, charge, request };
      };

      it("approved: the whole charge goes back, once, and the overlap adds nothing", async () => {
        const { o, charge, request } = await askedThenTwoPlans();
        expect(await (await queue()).approveRefundRequest(request.id, "founder")).toMatchObject({ result: { outcome: "processed" } });
        await sweep(o, 400);
        expect(charge.amount_refunded).toBe(4900);
        expect(f.refunds.size).toBe(1);
        expect(await waiting(o)).toEqual([]);
      });

      it("denied: the overlap is still owed, and goes back", async () => {
        const { o, charge, request } = await askedThenTwoPlans();
        await (await queue()).denyRefundRequest(request.id, "founder", "Outside the 30 days.");
        await sweep(o, 400);
        expect(charge.amount_refunded).toBe(1634); // 20 of 60 days, rounded up
        expect(f.refunds.size).toBe(1);
        expect((await alerts(o, "second_subscription"))[0]).toMatchObject({ severity: "info", metadata: { state: "settled" } });
      });

      it("asked while the overlap waits for the founder: the whole goes back, and the item closes by itself", async () => {
        const { o, b, charge } = await twoPlans(90_000);
        await send("checkout.session.completed", checkoutDone(o, b.id));
        expect((await waiting(o)).map((r) => r.amountCents)).toEqual([60_000]);
        await point(o, null); // the newer plan has ended since
        await ask(o);
        expect(charge.amount_refunded).toBe(90_000);
        await sweep(o, 400);
        expect(await waiting(o)).toEqual([]);
        expect((await alerts(o, "refund_request")).map((a) => a.status)).toEqual(["resolved"]);
        expect(f.refunds.size).toBe(1);
      });

      it("asked after the overlap went back: the item says what to do in Stripe, and closing it tells the customer what was refunded", async () => {
        const { o, b, charge } = await twoPlans();
        await send("checkout.session.completed", checkoutDone(o, b.id));
        await point(o, null);
        await ask(o);
        const [request] = await waiting(o);
        expect(request.brake).toBe("B3");
        const [alert] = await alerts(o, "refund_request");
        expect(alert.message).toContain(`on charge ${charge.id} in Stripe`);
        // 2026-12-31: it names the page to close it on, where it used to name the route.
        expect(alert.message).toContain(`close this request. Decide request #${request.id} under "Refund requests" on the Decisions page.`);
        expect(await (await queue()).approveRefundRequest(request.id, "founder")).toMatchObject({ result: { outcome: "queued", reason: expect.stringContaining("in Stripe") } });
        charge.amount_refunded = 4900; // done in Stripe
        await (await queue()).denyRefundRequest(request.id, "founder", "Settled.");
        expect(await waiting(o)).toEqual([]);
        expect((await alerts(o, "refund_request")).every((a) => a.status === "resolved")).toBe(true);
        const answer = mailTo(o).find((m) => m.subject === "Your RangeMeridian refund request")!.text;
        expect(answer).toContain("$49.00 of this charge has been refunded");
        expect(answer).not.toContain("not able to refund");
      });
    });

    it("a request whose run died half way can be closed with what Stripe shows, not before an hour", async () => {
      const o = await makeOrg();
      const { charge } = paid(sub(o.a, o.customer, 10), "1", 4900, 10);
      const { db, schema } = await deps();
      const put = async (minutesAgo: number) => (await db.insert(schema.refundRequests).values({
        organizationId: o.id, stripeChargeId: charge.id, amountCents: 3267, reason: "x", status: "processing", autoApproved: true, dueAt: new Date(),
        eligibility: { correction: { kind: "plan_overlap", subscriptionId: o.a, invoiceId: "in_x", refundedBeforeCents: 0 }, execution: { claimedAt: new Date(Date.now() - minutesAgo * 60_000).toISOString() } },
      }).returning())[0].id;
      const { resolveUncertainRefundRequest } = await queue();
      const found = { outcome: "refunded" as const, note: "seen in Stripe", stripeRefundId: "re_x" };
      expect(await resolveUncertainRefundRequest(await put(5), "founder", found)).toMatchObject({ resolved: false, status: "processing" });
      expect(await resolveUncertainRefundRequest(await put(61), "founder", found)).toMatchObject({ resolved: true, status: "processed" });
    });

    it("a plan bought after an old guarantee refund, and ended since, keeps the charges it earned", async () => {
      const { db, schema } = await deps();
      const o = await makeOrg({ subscriptionTier: "free", subscriptionStatus: "canceled", subscriptionEndedAt: new Date() });
      const past = paid(sub(`${o.a}_past`, o.customer, 90, { status: "canceled", ended_at: nowSec - 80 * DAY }), "1", 4900, 90);
      Object.assign(past.charge, { amount_refunded: 4900, refunded: true });
      await db.insert(schema.refundRequests).values({
        organizationId: o.id, stripeChargeId: past.charge.id, amountCents: 4900, reason: "x", status: "processed", autoApproved: true,
        eligibility: {}, processedAt: new Date((nowSec - 80 * DAY) * 1000), dueAt: new Date(),
      });
      const a = sub(o.a, o.customer, 60);
      const used = paid(a, "1", 4900, 60);
      const last = paid(a, "2", 4900, 30);
      await send("invoice.paid", last.inv);
      await sweep(o, 60);
      expect([used.charge.amount_refunded, last.charge.amount_refunded]).toEqual([0, 0]);
    });

    it("seeded random runs: every charge ends at the refund worked out here, and every item can be approved", async () => {
      // mulberry32, so a failing run can be run again.
      let state = 20261231;
      const random = () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const int = (from: number, to: number) => from + Math.floor(random() * (to - from + 1));
      const quarter = (from: number, to: number) => int(from * 4, to * 4) / 4; // whole seconds
      let parts = 0;
      let asked = 0;
      for (let run = 0; run < 60; run++) {
        Object.assign(f, { subs: [], invoices: [], charges: [], refundCalls: [], refunds: new Map(), cancels: [], fails: {}, refundAnswerLost: false, velocityTripped: false, sent: [] });
        const boughtDaysAgo = quarter(0, 5);
        const x = await chargedAgainThenNewPlan({ cents: int(500, 80_000), refundDaysAgo: 8, chargedDaysAgo: quarter(boughtDaysAgo, 7), boughtDaysAgo, periodDays: int(8, 365) });
        // Seats bought before the guarantee refund: only their part of the overlap is owed.
        const seats = lasting(paid(x.a, "seats", int(500, 40_000), quarter(9, 20)), int(5, 40));
        const { start, end } = seats.inv.lines.data[0].period!;
        const left = Math.max(0, end - Math.max(start, x.b.created!));
        const seatsOwed = Number((BigInt(seats.charge.amount) * BigInt(left) + BigInt(end - start) - 1n) / BigInt(end - start));

        const events = [
          () => deliver.overlap(x), () => deliver.late(x), () => send("customer.subscription.created", x.b), () => send("customer.subscription.updated", x.a),
          () => send("invoice.paid", x.fresh.inv), () => send("invoice.paid", seats.inv), () => sweep(x.o, int(0, 900)),
        ];
        for (let step = int(2, 7); step > 0; step--) {
          const failing = ["invoices.list", "charges.retrieve", "subscriptions.cancel", "subscriptions.list", "refunds.create"][int(0, 4)];
          f.fails = random() < 0.35 ? { [failing]: failing === "refunds.create" ? Object.assign(new Error("try later"), { type: "StripeRateLimitError", statusCode: 429 }) : timeout() } : {};
          f.refundAnswerLost = random() < 0.1;
          f.velocityTripped = random() < 0.15;
          await Promise.allSettled(Array.from({ length: int(1, 3) }, () => events[int(0, events.length - 1)]()));
        }
        Object.assign(f, { fails: {}, refundAnswerLost: false, velocityTripped: false });
        const settle = async () => { await deliver.overlap(x); await deliver.late(x); await sweep(x.o, 1000); };
        await settle();
        const { approveRefundRequest, resolveUncertainRefundRequest } = await queue();
        for (const r of (await requests(x.o)).filter((r) => ["pending", "uncertain"].includes(r.status))) {
          asked += 1;
          if (r.status === "uncertain") await resolveUncertainRefundRequest(r.id, "founder", { outcome: "refunded", note: "seen in Stripe" });
          else expect(await approveRefundRequest(r.id, "founder"), `run ${run}`).toMatchObject({ result: { outcome: "processed" } });
        }
        await settle();
        // When the older plan was ended before anything saw the two run together, there is no overlap to put right.
        const pair = await alerts(x.o, "second_subscription");
        const owed = [x.late.charge.amount, pair.length > 0 ? seatsOwed : 0, 0];
        parts += owed[1] > 0 && owed[1] < seats.charge.amount ? 1 : 0;
        const got = [x.late.charge, seats.charge, x.fresh.charge].map((c) => c.amount_refunded);
        expect(got, `run ${run}`).toEqual(owed);
        const sent = owed.filter((n) => n > 0).length;
        expect(f.refunds.size, `run ${run}`).toBe(sent);
        expect((await made(x.o)).map((r) => r.status), `run ${run}`).toEqual(Array(sent).fill("processed"));
        expect(mailTo(x.o).filter((m) => m.subject.includes("refund")), `run ${run}`).toHaveLength(sent);
        for (const a of pair) expect(a.metadata, `run ${run}`).toMatchObject({ state: "settled" });
      }
      expect(parts).toBeGreaterThan(15);
      expect(asked).toBeGreaterThan(10);
    }, 600_000);
  });

  describe("2. a refunded credit purchase", () => {
    const PACK = 666; // credits in the $10 pack (shared/billing/credit-packs.ts)
    const bought = async (o: Made, name = "1", cents = 1000) => {
      const charge: Ch = { id: `ch_${o.key}_c${name}`, customer: o.customer, amount: cents, amount_refunded: 0, refunded: false, disputed: false, paid: true, status: "succeeded", created: nowSec, payment_intent: `pi_${o.key}_c${name}` };
      f.charges.push(charge);
      const session = { id: `cs_${o.key}_c${name}`, mode: "payment", customer: o.customer, payment_status: "paid", payment_intent: charge.payment_intent, metadata: { type: "credit_purchase", organizationId: String(o.id), packId: "pack_10" } };
      return { charge, session };
    };
    const buy = async (o: Made, name = "1") => {
      const x = await bought(o, name);
      await send("checkout.session.completed", x.session);
      return x.charge;
    };
    const refund = async (charge: Ch, toDate: number, id?: string) => {
      charge.amount_refunded = toDate;
      charge.refunded = toDate === charge.amount;
      await send("charge.refunded", structuredClone(charge), id);
    };
    const balance = async (o: Made) => Number((await row(o)).creditBalance);
    const setBalance = async (o: Made, n: number) => {
      const { db, schema } = await deps();
      await db.update(schema.organizations).set({ creditBalance: String(n) }).where(eq(schema.organizations.id, o.id));
    };
    const taken = async (o: Made) => {
      const { db, schema } = await deps();
      return db.select().from(schema.creditTransactions).where(and(eq(schema.creditTransactions.organizationId, o.id), eq(schema.creditTransactions.type, "credit_refund"))).orderBy(schema.creditTransactions.id);
    };

    it("all of it, unused: every credit goes, one row says so, and a repeat does nothing", async () => {
      const o = await makeOrg({ creditBalance: "0" });
      const charge = await buy(o);
      expect(await balance(o)).toBe(PACK);
      await refund(charge, 1000, `evt_${tag}_cr`);
      await refund(charge, 1000, `evt_${tag}_cr`);
      await refund(charge, 1000);
      expect(await balance(o)).toBe(0);
      const rows = await taken(o);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ amountCents: -PACK, balanceAfterCents: 0, stripePaymentIntentId: charge.payment_intent });
      expect(await alerts(o, "refunded_credits_already_used")).toEqual([]);
    });

    it("in parts, and out of order: the matching share, never more than the whole", async () => {
      const o = await makeOrg({ creditBalance: "0" });
      const charge = await buy(o);
      await refund(charge, 500);
      expect(await balance(o)).toBe(PACK - 333);
      await refund(charge, 1000);
      expect(await balance(o)).toBe(0);
      await refund(charge, 500);
      expect((await taken(o)).map((r) => r.amountCents)).toEqual([-333, -(PACK - 333)]);
    });

    it("a share that is not a whole credit is rounded for the customer", async () => {
      const o = await makeOrg({ creditBalance: "0" });
      await refund(await buy(o), 100);
      expect((await taken(o))[0].amountCents).toBe(-66); // 66.6
    });

    it("some were used: what is left goes, never below zero, and the founder reads how many", async () => {
      const o = await makeOrg({ creditBalance: "0" });
      const charge = await buy(o);
      await setBalance(o, 100);
      await refund(charge, 1000);
      await refund(charge, 1000);
      expect(await balance(o)).toBe(0);
      expect((await taken(o)).map((r) => [r.amountCents, r.metadata?.alreadyUsed])).toEqual([[-100, PACK - 100]]);
      const list = await alerts(o, "refunded_credits_already_used");
      expect(list).toHaveLength(1);
      expect(list[0].organizationId).toBeNull(); // the founder's, not the customer's
      expect(list[0].message).toContain(`${PACK - 100} credits had already been used`);
    });

    it("credits that were given for free stay", async () => {
      const o = await makeOrg({ creditBalance: "0" });
      const { creditService } = await import("../../server/services/credits");
      await creditService.addCredits(o.id, 500, "bonus", "courtesy");
      const charge = await buy(o);
      await setBalance(o, 700); // 466 used
      await refund(charge, 1000);
      expect(await balance(o)).toBe(500);
      expect((await taken(o))[0]).toMatchObject({ amountCents: -200, metadata: { alreadyUsed: PACK - 200 } });
    });

    it("the refund arrived before the purchase", async () => {
      const o = await makeOrg({ creditBalance: "0" });
      const { charge, session } = await bought(o);
      await refund(charge, 1000);
      expect(await taken(o)).toEqual([]);
      await send("checkout.session.completed", session);
      expect(await balance(o)).toBe(0);
      await refund(charge, 1000);
      expect(await taken(o)).toHaveLength(1);
    });

    it("a mail recharge and an automatic top-up are purchases too", async () => {
      const o = await makeOrg({ creditBalance: "0" });
      const mail = await bought(o, "mail");
      await send("checkout.session.completed", { ...mail.session, amount_total: 1000, amount_subtotal: 1000, metadata: { type: "mail_credit_recharge", organizationId: String(o.id) } });
      const { creditService } = await import("../../server/services/credits");
      const top = await bought(o, "top");
      await creditService.addCredits(o.id, 400, "topup", "auto", { paymentIntentId: top.charge.payment_intent });
      expect(await balance(o)).toBe(PACK + 400);
      await refund(mail.charge, 1000);
      expect(await balance(o)).toBe(400);
      await refund(top.charge, 1000);
      expect(await balance(o)).toBe(0);
    });

    it("the autopilot's own refund had already taken them", async () => {
      const o = await makeOrg({ creditBalance: "0" });
      const charge = await buy(o);
      const { db, schema } = await deps();
      await db.insert(schema.creditTransactions).values({ organizationId: o.id, type: "purchase_refund", amountCents: -PACK, balanceAfterCents: 0, description: "x", stripePaymentIntentId: charge.payment_intent });
      await setBalance(o, 50); // bought since
      await refund(charge, 1000);
      expect(await balance(o)).toBe(50);
    });

    it("two events at the same moment take them once", async () => {
      const o = await makeOrg({ creditBalance: "0" });
      const charge = await buy(o);
      await buy(o, "2");
      charge.amount_refunded = 1000;
      const { db } = await deps();
      const { takeBackRefundedCredits } = await import("../../server/services/refunds/refundedCredits");
      const org = await row(o);
      let both: Promise<unknown> = Promise.resolve();
      // Both are under way while the balance is held, then let go together.
      await db.transaction(async (tx) => {
        await tx.execute(sql`SELECT id FROM organizations WHERE id = ${o.id} FOR NO KEY UPDATE`);
        both = Promise.all([takeBackRefundedCredits(org, charge as never), takeBackRefundedCredits(org, charge as never)]);
        await new Promise((done) => setTimeout(done, 1500));
      });
      await both;
      expect(await balance(o)).toBe(PACK);
      expect(await taken(o)).toHaveLength(1);
    });

    it("a refunded plan charge takes no credits", async () => {
      const o = await makeOrg({ creditBalance: "0" });
      await buy(o);
      const { charge } = paid(sub(o.a, o.customer, 1), "1", 4900, 1);
      await refund(charge, 4900);
      expect(await balance(o)).toBe(PACK);
    });
  });
});
