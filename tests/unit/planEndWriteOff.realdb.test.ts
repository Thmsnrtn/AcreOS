/**
 * A plan that ends while a bill is unpaid: the bill is written off, the card is
 * not tried again, and the customer is on Free with their data kept (founder
 * decision 2026-12-30). Real database, real cancel route, webhook handlers and
 * dunning sweep; SYNTHETIC data. Stripe is a fake that holds state in memory
 * (no key, no network), and email is recorded instead of sent.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, is, sql } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import type Stripe from "stripe";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("planEndWriteOff.realdb.test.ts");

interface Sub {
  id: string; customer: string; status: string; cancel_at_period_end: boolean; cancel_at: number | null; ended_at: number | null;
  metadata: Record<string, string>; items: { data: unknown[] };
}
interface Bill {
  id: string; subscription: string | null; status: string; billing_reason: string; auto_advance: boolean; created: number;
  amount_due: number; amount_remaining: number; amount_paid: number; currency: string; charge?: string;
  status_transitions: { paid_at: number | null; marked_uncollectible_at: number | null };
}
const f = vi.hoisted(() => ({
  subs: [] as Sub[],
  bills: [] as Bill[],
  /** Method name → the error it throws. */
  fails: {} as Record<string, Error>,
  /** Runs when the method reaches Stripe, before it acts. */
  before: {} as Record<string, () => void>,
  /** Every write: method, object, idempotency key. */
  writes: [] as Array<[string, string, string | undefined]>,
  /** Idempotency key → its first answer, as Stripe keeps it. */
  keys: new Map<string, { error?: Error; value?: unknown }>(),
  sent: [] as Array<{ to: string; subject: string; text: string; html: string }>,
  orgId: 0,
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/emailService", () => ({
  emailService: { sendEmail: vi.fn(async (m: (typeof f.sent)[number]) => (f.sent.push(m), { success: true })) },
}));
vi.mock("../../server/services/smsService", () => ({ smsService: { sendSMS: vi.fn(async () => ({ success: true })) } }));
vi.mock("../../server/services/telegramService", async (o) => ({ ...(await o<object>()), telegramService: { sendMessage: vi.fn(), notify: vi.fn() } }));
type Next = () => void;
vi.mock("../../server/auth", () => ({ isAuthenticated: (_q: unknown, _s: unknown, n: Next) => n() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: async (req: Record<string, unknown>, _s: unknown, n: Next) => {
    const { storage } = await import("../../server/storage");
    Object.assign(req, { organization: await storage.getOrganization(f.orgId), organizationId: f.orgId, user: { id: "u1", email: "o@example.test" } });
    n();
  },
}));
vi.mock("../../server/utils/permissions", async (o) => ({ ...(await o<object>()), requirePermission: () => (_q: unknown, _s: unknown, n: Next) => n() }));
vi.mock("../../server/utils/customerAudit", () => ({ customerAuditFromRequest: vi.fn(), CustomerAuditActions: {} }));
vi.mock("../../server/utils/auditLog", async (o) => ({ ...(await o<object>()), auditFromRequest: vi.fn() }));
vi.mock("../../server/stripeClient", async (importOriginal) => {
  const missing = () => Object.assign(new Error("No such object"), { code: "resource_missing", statusCode: 404 });
  const at = () => Math.floor(Date.now() / 1000);
  const enter = (method: string) => {
    f.before[method]?.();
    if (f.fails[method]) throw f.fails[method];
  };
  const find = <T extends { id: string }>(all: T[], id: string): T => {
    const x = all.find((y) => y.id === id);
    if (!x) throw missing();
    return x;
  };
  const shown = (b: Bill) => ({
    ...b,
    status_transitions: { ...b.status_transitions },
    parent: b.subscription ? { type: "subscription_details", subscription_details: { subscription: b.subscription } } : null,
  });
  const write = async (method: string, id: string, opts: { idempotencyKey?: string } | undefined, act: () => unknown) => {
    const key = opts?.idempotencyKey;
    f.writes.push([method, id, key]);
    const first = key ? f.keys.get(key) : undefined;
    if (first?.error) throw first.error;
    if (first) return first.value;
    try {
      enter(method);
      const value = act();
      if (key) f.keys.set(key, { value });
      return value;
    } catch (error) {
      if (key) f.keys.set(key, { error: error as Error });
      throw error;
    }
  };
  type Opts = { idempotencyKey?: string };
  const stripe = {
    webhooks: { constructEvent: (body: Buffer) => JSON.parse(String(body)) },
    subscriptions: {
      retrieve: async (id: string) => (enter("subscriptions.retrieve"), { ...find(f.subs, id) }),
      list: async (p: { customer: string }) => ({ data: f.subs.filter((s) => s.customer === p.customer), has_more: false }),
      update: async (id: string, p: Partial<Sub>, o?: Opts) => write("subscriptions.update", id, o, () => ({ ...Object.assign(find(f.subs, id), p) })),
      cancel: async (id: string) =>
        write("subscriptions.cancel", id, undefined, () => {
          const s = find(f.subs, id);
          if (s.status === "canceled") throw missing();
          Object.assign(s, { status: "canceled", ended_at: at() });
          // Stripe stops collecting the bills it had finalised.
          for (const b of f.bills) if (b.subscription === id && b.status === "open") b.auto_advance = false;
          return { ...s };
        }),
    },
    invoices: {
      retrieve: async (id: string) => (enter("invoices.retrieve"), shown(find(f.bills, id))),
      list: async (p: { subscription?: string; limit?: number; starting_after?: string }) => {
        enter("invoices.list");
        // One per page, so a reader of the first page only misses the rest.
        const all = f.bills.filter((b) => !p.subscription || b.subscription === p.subscription).sort((a, b) => b.created - a.created);
        const from = p.starting_after ? all.findIndex((b) => b.id === p.starting_after) + 1 : 0;
        return { data: all.slice(from, from + 1).map(shown), has_more: from + 1 < all.length };
      },
      update: async (id: string, p: Partial<Bill>, o?: Opts) => write("invoices.update", id, o, () => shown(Object.assign(find(f.bills, id), p))),
      markUncollectible: async (id: string, _p: object, o?: Opts) =>
        write("invoices.markUncollectible", id, o, () => {
          const b = find(f.bills, id);
          if (b.status !== "open") throw new Error(`You can only mark open invoices uncollectible (${b.status})`);
          b.status = "uncollectible";
          b.status_transitions.marked_uncollectible_at = at();
          // Why the plan is cancelled first: this alone makes Stripe call it paid up again.
          const s = f.subs.find((x) => x.id === b.subscription);
          if (s?.status === "past_due") s.status = "active";
          return shown(b);
        }),
      pay: async (id: string, _p?: object, o?: Opts) =>
        write("invoices.pay", id, o, () => (pay(find(f.bills, id)), shown(find(f.bills, id)))),
      voidInvoice: async (id: string) => write("invoices.voidInvoice", id, undefined, () => ({})),
    },
    prices: { retrieve: async () => ({ product: { metadata: { tier: "pro" } } }) },
    charges: { retrieve: async (id: string) => ({ id, amount: 4900, created: at(), status: "succeeded", paid: true, refunded: false, disputed: false, amount_refunded: 0, payment_intent: "pi_1" }) },
    refunds: { create: async () => ({ id: "re_1" }) },
  };
  const pay = (b: Bill) => Object.assign(b, { status: "paid", amount_paid: b.amount_due, amount_remaining: 0, status_transitions: { ...b.status_transitions, paid_at: at() } });
  return { ...(await importOriginal<object>()), getUncachableStripeClient: async () => stripe };
});

const DAY = 86_400_000;
const tag = `wo${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const orgIds: number[] = [];
const userIds: string[] = [];
const down = () => Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
const nowSec = () => Math.floor(Date.now() / 1000);

async function deps() {
  const [{ db }, schema, { users }, { dunningService }, { WebhookHandlers }, { storage }, { setSimulatedClockOffset }] = await Promise.all([
    import("../../server/db"), import("@shared/schema"), import("@shared/models/auth"), import("../../server/services/dunning"),
    import("../../server/webhookHandlers"), import("../../server/storage"), import("../../server/utils/clock"),
  ]);
  return { db, schema, users, dunningService, WebhookHandlers, storage, setSimulatedClockOffset };
}

async function makeOrg() {
  const { db, schema, users } = await deps();
  const key = `${tag}-${orgIds.length}`;
  await db.insert(users).values({ id: `${key}-owner`, email: `${key}@example.test` });
  userIds.push(`${key}-owner`);
  const [org] = await db.insert(schema.organizations).values({
    name: `Write off ${key}`, slug: key, ownerId: `${key}-owner`, subscriptionTier: "pro", subscriptionStatus: "active",
    stripeCustomerId: `cus_${key}`, stripeSubscriptionId: `sub_${key}`,
  }).returning();
  orgIds.push(org.id);
  return { id: org.id, key, customer: `cus_${key}`, sub: `sub_${key}`, bill: `in_${key}` };
}
type Made = Awaited<ReturnType<typeof makeOrg>>;

const addSub = (o: Made, status: string, over: Partial<Sub> = {}): Sub => {
  const s: Sub = {
    id: o.sub, customer: o.customer, status, cancel_at_period_end: false, cancel_at: null, ended_at: null, metadata: {},
    items: { data: [{ current_period_start: nowSec() - 86_400, current_period_end: nowSec() + 29 * 86_400, price: { id: "price_pro", recurring: { interval: "month" } } }] },
    ...over,
  };
  f.subs.push(s);
  return s;
};
const addBill = (id: string, subscription: string | null, status: string, over: Partial<Bill> = {}): Bill => {
  const paid = status === "paid";
  const b: Bill = {
    id, subscription, status, billing_reason: "subscription_cycle", auto_advance: status === "open" || status === "draft", created: nowSec() - 3600,
    amount_due: 4900, amount_remaining: paid ? 0 : 4900, amount_paid: paid ? 4900 : 0, currency: "usd",
    status_transitions: { paid_at: paid ? nowSec() - 3600 : null, marked_uncollectible_at: null }, ...over,
  };
  f.bills.push(b);
  return b;
};
const payNow = (b: Bill) => Object.assign(b, { status: "paid", amount_paid: b.amount_due, amount_remaining: 0, status_transitions: { ...b.status_transitions, paid_at: nowSec() } });
const asEvent = (b: Bill, o: Made) =>
  ({ ...b, customer: o.customer, attempt_count: 1, lines: { data: [] }, parent: b.subscription ? { type: "subscription_details", subscription_details: { subscription: b.subscription } } : null }) as unknown as Stripe.Invoice;

/** Behind on payment for real: Stripe says past_due and our dunning has started. */
async function behind() {
  const o = await makeOrg();
  const s = addSub(o, "past_due");
  const b = addBill(o.bill, o.sub, "open");
  const { WebhookHandlers } = await deps();
  await WebhookHandlers.processPaymentFailed(asEvent(b, o));
  expect((await row(o.id)).dunningStage).toBe("grace_period");
  f.sent = [];
  return { o, s, b };
}

const row = async (id: number) => {
  const { db, schema } = await deps();
  return (await db.select().from(schema.organizations).where(eq(schema.organizations.id, id)))[0];
};
const writeOffRows = async (id: number) => {
  const { db, schema } = await deps();
  return db.select().from(schema.dunningEvents).where(and(eq(schema.dunningEvents.organizationId, id), eq(schema.dunningEvents.eventType, "plan_end_write_off")));
};
const openDunning = async (id: number) => {
  const { db, schema } = await deps();
  return db.select().from(schema.dunningEvents).where(and(eq(schema.dunningEvents.organizationId, id), inArray(schema.dunningEvents.status, ["pending", "scheduled_retry"])));
};
const founderAlerts = async (id: number, type = "paid_after_plan_ended") => {
  const { db, schema } = await deps();
  return db.select().from(schema.systemAlerts).where(sql`${schema.systemAlerts.type} = ${type} AND ${schema.systemAlerts.organizationId} IS NULL AND ${schema.systemAlerts.metadata}->>'organizationId' = ${String(id)}`);
};
const logRows = async (id: number) => {
  const { db, schema } = await deps();
  return db.select().from(schema.systemActivity).where(and(eq(schema.systemActivity.orgId, id), eq(schema.systemActivity.action, "bill_written_off")));
};
const ends = async (id: number) => {
  const { db, schema } = await deps();
  const all = await db.select().from(schema.subscriptionHistory).where(and(eq(schema.subscriptionHistory.organizationId, id), eq(schema.subscriptionHistory.eventType, "canceled")));
  return all.filter((h) => (h.metadata as { source?: string } | null)?.source === "webhook:customer.subscription.deleted");
};
const wrote = (method: string) => f.writes.filter(([m]) => m === method).map(([, id]) => id);
const mail = (o: Made) => f.sent.filter((m) => m.to === `${o.key}@example.test` && /cancelled/i.test(m.subject));

/** The sweep, `days` from now, over this file's organizations only: test files share the database. */
const sweepAt = async (days: number) => {
  const { dunningService, setSimulatedClockOffset, storage } = await deps();
  setSimulatedClockOffset(days * DAY);
  const mine = <T extends { id: number }>(all: T[]) => all.filter((o) => orgIds.includes(o.id));
  const inDunning = storage.getOrganizationsInDunning.bind(storage);
  const toSettle = dunningService.getEndedPlansToSettle.bind(dunningService);
  const pending = dunningService.getPendingWriteOffs.bind(dunningService);
  const spies = [
    vi.spyOn(storage, "getOrganizationsInDunning").mockImplementation(async () => mine(await inDunning())),
    vi.spyOn(dunningService, "getEndedPlansToSettle").mockImplementation(async () => mine(await toSettle())),
    vi.spyOn(dunningService, "getPendingWriteOffs").mockImplementation(async () => (await pending()).filter((w) => orgIds.includes(w.organizationId))),
  ];
  try {
    await dunningService.processScheduledTasks();
    for (const spy of spies) expect(spy).toHaveBeenCalled();
  } finally {
    for (const spy of spies) spy.mockRestore();
    setSimulatedClockOffset(0);
  }
};

const events = {
  deleted: async (s: Sub) => (await deps()).WebhookHandlers.processSubscriptionCancelled({ ...s } as never),
  updated: async (s: Sub) => (await deps()).WebhookHandlers.processSubscriptionUpdated({ ...s } as never),
  paid: async (b: Bill, o: Made) => {
    const { WebhookHandlers } = await deps();
    await WebhookHandlers.processPaymentSucceeded(asEvent(b, o));
    await WebhookHandlers.processInvoicePaid(asEvent(b, o));
  },
};
const endAtStripe = (s: Sub) => Object.assign(s, { status: "canceled", ended_at: nowSec() });

type Handler = (req: unknown, res: unknown, next: () => void) => unknown;
const routes = new Map<string, Handler[]>();
async function call(key: string, o: Made, body: unknown = {}) {
  if (!routes.size) {
    const { registerBillingRoutes } = await import("../../server/routes-billing");
    const add = (method: string) => (p: string, ...hs: Handler[]) => routes.set(`${method} ${p}`, hs);
    registerBillingRoutes({ get: add("GET"), post: add("POST"), use() {}, put() {}, patch() {}, delete() {} } as never);
  }
  f.orgId = o.id;
  const req = { body, headers: {}, query: {}, params: {}, protocol: "https", get: () => "app.test", ip: "1.1.1.1", socket: {} };
  const out = { status: 200, body: {} as Record<string, any> };
  const res = { status(c: number) { out.status = c; return res; }, json(b: Record<string, unknown>) { out.body = b; return res; }, setHeader() {} };
  for (const h of routes.get(key) ?? expect.fail(`${key} is not registered`)) {
    let next = false;
    await h(req, res, () => { next = true; });
    if (!next) break;
  }
  return out;
}
const cancel = (o: Made) => call("POST /api/subscription/cancel", o);
const outlook = async (o: Made) => (await call("GET /api/subscription/cancellation-context", o)).body.ending;

async function expectWrittenOff(o: Made, b: Bill) {
  expect(await row(o.id)).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "cancelled", dunningStage: "cancelled", dunningStartedAt: null, stripeSubscriptionId: null });
  expect(b).toMatchObject({ status: "uncollectible", auto_advance: false });
  expect((await writeOffRows(o.id)).map((r) => [r.status, r.resolutionType, r.amountDueCents, r.stripeInvoiceId])).toEqual([["resolved", "written_off", 4900, b.id]]);
  expect(await openDunning(o.id)).toEqual([]);
  expect((await logRows(o.id)).map((l) => l.summary)).toEqual(["Unpaid plan bill of $49.00 written off: the plan ended before it was paid"]);
  expect(await founderAlerts(o.id)).toEqual([]);
}

describe.runIf(realDbAvailable)("a plan that ends with a bill unpaid", () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
  beforeEach(() => {
    Object.assign(f, { subs: [], bills: [], fails: {}, before: {}, writes: [], keys: new Map(), sent: [] });
  });
  afterAll(async () => {
    const { db, schema, users } = await deps();
    const { deleteOrgRows } = await import("../helpers/deleteOrgRows");
    if (!orgIds.length) return;
    await db.delete(schema.systemAlerts).where(inArray(sql`${schema.systemAlerts.metadata}->>'organizationId'`, orgIds.map(String)));
    await db.delete(schema.systemActivity).where(inArray(schema.systemActivity.orgId, orgIds));
    await deleteOrgRows(db, orgIds);
    await db.delete(schema.stripeProcessedEvents).where(sql`${schema.stripeProcessedEvents.stripeEventId} LIKE ${`evt_${tag}%`}`);
    await db.delete(users).where(inArray(users.id, userIds));
  });

  describe("the customer cancels", () => {
    it("behind on payment: told first, ends now, written off, on Free, one email that says so", async () => {
      const { o, s, b } = await behind();
      expect(await outlook(o)).toEqual({ when: "now", unpaidCents: 4900 });
      const r = await cancel(o);
      expect(r).toEqual({ status: 200, body: { cancelled: true, endsAt: null, endedNow: true, writtenOffCents: 4900, paidAtTheLastMoment: false } });
      expect(s.status).toBe("canceled");
      await expectWrittenOff(o, b);
      expect(mail(o)).toHaveLength(1);
      expect(mail(o)[0].text).toContain("Your unpaid bill of $49.00 was written off. You won't be charged for it.");

      // Stripe's own events for it follow, late and twice, and the sweeps go on.
      f.sent = [];
      for (let i = 0; i < 2; i++) {
        await events.updated(s);
        await events.deleted(s);
      }
      for (const day of [1, 3, 7, 14, 25]) await sweepAt(day);
      await expectWrittenOff(o, b);
      expect(await ends(o.id)).toHaveLength(1);
      expect(f.sent.filter((m) => m.to.startsWith(`${o.key}@`))).toEqual([]);
      expect(wrote("invoices.markUncollectible")).toEqual([b.id]);
      expect(wrote("invoices.pay")).toEqual([]);
      // Every write to a bill can be repeated safely.
      expect(f.writes.filter(([m, , key]) => m.startsWith("invoices.") && !key)).toEqual([]);
    });

    it("the subscription is ended before the bill is written off", async () => {
      const { o } = await behind();
      await cancel(o);
      const order = f.writes.map(([m]) => m);
      expect(order.indexOf("subscriptions.cancel")).toBeGreaterThan(-1);
      expect(order.indexOf("subscriptions.cancel")).toBeLessThan(order.indexOf("invoices.markUncollectible"));
    });

    it("paid up: exactly as before, until the period ends, and then nothing is written off", async () => {
      const o = await makeOrg();
      const s = addSub(o, "active");
      addBill(o.bill, o.sub, "paid");
      expect(await outlook(o)).toEqual({ when: "period_end", unpaidCents: null });
      const r = await cancel(o);
      expect(r.body).toEqual({ cancelled: true, endsAt: expect.stringMatching(/^\d{4}-/) });
      await events.updated(s);
      expect(s).toMatchObject({ status: "active", cancel_at_period_end: true });
      expect(await row(o.id)).toMatchObject({ subscriptionTier: "pro", subscriptionStatus: "active" });

      endAtStripe(s);
      await events.deleted(s);
      expect(await row(o.id)).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "cancelled" });
      expect(await writeOffRows(o.id)).toEqual([]);
      expect(await logRows(o.id)).toEqual([]);
      expect(f.writes.filter(([m]) => m.startsWith("invoices."))).toEqual([]);
      expect(mail(o)[0].text).not.toMatch(/written off/);
    });

    it("a paid period with a failed bill for a change in the middle of it: they keep what they paid for", async () => {
      const o = await makeOrg();
      const s = addSub(o, "past_due");
      addBill(`${o.bill}_year`, o.sub, "paid", { created: nowSec() - 90 * 86_400 });
      const change = addBill(o.bill, o.sub, "open", { billing_reason: "subscription_update", amount_due: 2000, amount_remaining: 2000 });
      expect(await outlook(o)).toEqual({ when: "period_end", unpaidCents: 2000 });
      const r = await cancel(o);
      expect(r.body.endedNow).toBeUndefined();
      await events.updated(s);
      expect(s.status).toBe("past_due");
      expect(change.status).toBe("open");
      // When it does end, that bill is written off like any other.
      endAtStripe(s);
      await events.deleted(s);
      expect(change.status).toBe("uncollectible");
    });

    it("in Stripe's billing portal, by flag or by date: ended when we hear of it", async () => {
      for (const how of [{ cancel_at_period_end: true }, { cancel_at: nowSec() + 86_400 }]) {
        const { o, s, b } = await behind();
        Object.assign(s, how);
        await events.updated(s);
        expect(s.status).toBe("canceled");
        await expectWrittenOff(o, b);
      }
    });

    it("a period-end date the founder set is left alone", async () => {
      const { o, s, b } = await behind();
      Object.assign(s, { cancel_at_period_end: true, metadata: { atlas_cancel_reason: "agreed by phone" } });
      await events.updated(s);
      expect(s.status).toBe("past_due");
      expect(b.status).toBe("open");
      expect((await row(o.id)).subscriptionTier).toBe("pro");
    });

    it("Stripe can't say what cancelling would do: the dialog is told that, not a guess", async () => {
      const { o } = await behind();
      f.fails["subscriptions.retrieve"] = down();
      expect(await outlook(o)).toEqual({ when: "unknown", unpaidCents: null });
    });
  });

  describe("the plan ends without the customer", () => {
    it("Stripe's retries ran out, so it cancels and leaves the bill open: its message writes it off, once", async () => {
      const { o, s, b } = await behind();
      const { db, schema, WebhookHandlers } = await deps();
      const [lead] = await db.insert(schema.leads).values({ organizationId: o.id, firstName: "Kept", lastName: "Lead" }).returning();
      vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_test");
      const deliver = (n: number) =>
        WebhookHandlers.processWebhook(Buffer.from(JSON.stringify({ id: `evt_${o.key}_${n}`, type: "customer.subscription.deleted", data: { object: s } })), "sig");
      endAtStripe(s);
      expect(b).toMatchObject({ status: "open", auto_advance: true }); // still collectible
      try {
        await deliver(1);
        await expectWrittenOff(o, b);
        const writes = f.writes.length;
        await deliver(1); // the same message again
        await deliver(2); // and one more about the same end
        for (const day of [1, 3, 7, 21]) await sweepAt(day);
        expect(f.writes).toHaveLength(writes);
      } finally {
        vi.unstubAllEnvs();
      }
      await expectWrittenOff(o, b);
      expect(wrote("invoices.markUncollectible")).toEqual([b.id]);
      expect(wrote("invoices.pay")).toEqual([]);
      expect(await ends(o.id)).toHaveLength(1);
      expect(mail(o)).toHaveLength(1);
      expect(await db.select().from(schema.leads).where(eq(schema.leads.organizationId, o.id))).toEqual([lead]);
    });

    it("the retries ran out: our own last step ends it and writes it off", async () => {
      const { o, s, b } = await behind();
      f.fails["invoices.pay"] = new Error("Your card was declined.");
      await sweepAt(23);
      expect(s.status).toBe("canceled");
      await expectWrittenOff(o, b);
      // Stripe's event afterwards: on record once, and nothing written off twice.
      await events.deleted(s);
      await events.deleted(s);
      expect(await ends(o.id)).toHaveLength(1);
      expect(wrote("invoices.markUncollectible")).toEqual([b.id]);
      // The alert that says the plan ended is still there for the founder.
      const { db, schema } = await deps();
      const alerts = await db.select().from(schema.systemAlerts).where(and(eq(schema.systemAlerts.organizationId, o.id), eq(schema.systemAlerts.type, "revenue_at_risk")));
      expect(alerts.filter((a) => a.status === "new").map((a) => a.message).join()).toMatch(/cancelled due to non-payment/i);
    });

    it.each(["deleted", "updated"] as const)("ended from Stripe's side (%s): the same, once, however often it is told", async (event) => {
      const { o, s, b } = await behind();
      endAtStripe(s);
      await Promise.all([events[event](s), events[event](s)]);
      await events[event](s);
      expect(b.status).toBe("uncollectible");
      expect((await writeOffRows(o.id)).map((r) => [r.status, r.amountDueCents])).toEqual([["resolved", 4900]]);
      expect(await logRows(o.id)).toHaveLength(1);
      expect(await row(o.id)).toMatchObject({ subscriptionTier: "free", dunningStage: "cancelled" });
      expect(await openDunning(o.id)).toEqual([]);
    });

    it("a failed-payment event that arrives after the end chases nobody", async () => {
      const { o, s, b } = await behind();
      const late = asEvent({ ...b }, o);
      endAtStripe(s);
      await events.deleted(s);
      f.sent = [];
      await (await deps()).WebhookHandlers.processPaymentFailed(late);
      expect(await openDunning(o.id)).toEqual([]);
      expect(f.sent).toEqual([]);
    });
  });

  it("touches only the open bills of the subscription that ended", async () => {
    const { o, s, b } = await behind();
    const others = [
      addBill(`${o.bill}_old`, o.sub, "paid", { created: nowSec() - 40 * 86_400 }),
      addBill(`${o.bill}_void`, o.sub, "void"),
      addBill(`${o.bill}_other`, `${o.sub}_other`, "open"),
      addBill(`${o.bill}_pack`, null, "open", { billing_reason: "manual" }),
    ];
    const second = addBill(`${o.bill}_2`, o.sub, "open", { created: nowSec() - 32 * 86_400, amount_due: 1000, amount_remaining: 700, amount_paid: 0 });
    const draft = addBill(`${o.bill}_draft`, o.sub, "draft", { billing_reason: "subscription_update" });
    const before = structuredClone(others);
    endAtStripe(s);
    await events.deleted(s);
    expect(others).toEqual(before);
    expect([b.status, second.status]).toEqual(["uncollectible", "uncollectible"]);
    expect(draft).toMatchObject({ status: "draft", auto_advance: false });
    expect((await writeOffRows(o.id))[0].amountDueCents).toBe(5600);
    expect(new Set(f.writes.map(([, id]) => id))).toEqual(new Set([b.id, second.id, draft.id]));
  });

  it("the end of an old subscription writes off its own bill and leaves the new plan alone", async () => {
    const { o, s, b } = await behind();
    const { storage } = await deps();
    await storage.updateOrganization(o.id, { stripeSubscriptionId: `${o.sub}_new`, dunningStage: "none", dunningStartedAt: null });
    const fresh = addBill(`${o.bill}_new`, `${o.sub}_new`, "open");
    endAtStripe(s);
    await events.deleted(s);
    expect(b.status).toBe("uncollectible");
    expect(fresh.status).toBe("open");
    expect(await row(o.id)).toMatchObject({ subscriptionTier: "pro", stripeSubscriptionId: `${o.sub}_new` });
    expect(await openDunning(o.id)).toEqual([]);
    expect(mail(o)).toEqual([]);
  });

  describe("Stripe fails", () => {
    it.each(["invoices.markUncollectible", "invoices.update", "invoices.list"])("%s: on Free at once, and the sweep finishes it", async (method) => {
      const { o, s, b } = await behind();
      if (method === "invoices.list") addBill(`${o.bill}_old`, o.sub, "paid", { created: 1 });
      f.fails[method] = down();
      endAtStripe(s);
      await events.deleted(s);
      expect(await row(o.id)).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "cancelled", stripeSubscriptionId: null });
      expect((await writeOffRows(o.id)).map((r) => r.status)).toEqual(["write_off_pending"]);
      expect(await logRows(o.id)).toEqual([]);
      expect(mail(o)[0].text).not.toMatch(/written off/); // not said until it is true
      await sweepAt(0.25);
      expect(b.status).toBe("open");
      // Stripe is back. It answers an old idempotency key with the old failure.
      f.fails = {};
      await sweepAt(0.5);
      await expectWrittenOff(o, b);
      const n = f.writes.length;
      await sweepAt(0.75);
      expect(f.writes).toHaveLength(n);
    });

    it("the cancellation itself is not confirmed: nothing is written off while the plan may still run", async () => {
      const { o, s, b } = await behind();
      f.fails["subscriptions.cancel"] = down();
      expect((await cancel(o)).status).toBeGreaterThanOrEqual(400);
      expect(b.status).toBe("open");
      expect((await row(o.id)).subscriptionTier).toBe("pro");
      // The event our own request caused finishes it.
      f.fails = {};
      await events.updated(s);
      await expectWrittenOff(o, b);
    });

    it("a message says it ended but Stripe still has it running: the bill is left open", async () => {
      const { o, s, b } = await behind();
      await events.deleted({ ...s, status: "canceled" });
      expect(b.status).toBe("open");
      expect((await writeOffRows(o.id)).map((r) => r.status)).toEqual(["write_off_pending"]);
      endAtStripe(s);
      await sweepAt(0.25);
      expect(b.status).toBe("uncollectible");
    });

    it("the founder's retry button does not charge it while the write-off waits", async () => {
      const { o, s } = await behind();
      const [event] = await openDunning(o.id);
      f.fails["invoices.markUncollectible"] = down();
      endAtStripe(s);
      await events.deleted(s);
      expect(await (await deps()).dunningService.retryPayment(event.id)).toMatchObject({ success: false });
      expect(wrote("invoices.pay")).toEqual([]);
    });

    it("a write-off that landed although the answer was lost is not a failure", async () => {
      const { o, s, b } = await behind();
      f.before["invoices.markUncollectible"] = () => {
        Object.assign(b, { status: "uncollectible" });
        b.status_transitions.marked_uncollectible_at = nowSec();
        throw down();
      };
      endAtStripe(s);
      await events.deleted(s);
      await expectWrittenOff(o, b);
    });
  });

  describe("the card clears at the same moment", () => {
    it.each<[string, string]>([
      ["just before the subscription is cancelled", "subscriptions.cancel"],
      ["just before the write-off", "invoices.markUncollectible"],
    ])("%s: the customer is told, and the founder once", async (_name, method) => {
      const { o, s, b } = await behind();
      f.before[method] = () => { if (b.status === "open") payNow(b); };
      const r = await cancel(o);
      expect(r.body).toMatchObject({ endedNow: true, writtenOffCents: 0, paidAtTheLastMoment: true });
      expect(b.status).toBe("paid");
      expect((await row(o.id)).subscriptionTier).toBe("free");
      expect(await logRows(o.id)).toEqual([]);
      for (let i = 0; i < 2; i++) await events.paid(b, o);
      await events.deleted(s);
      await sweepAt(1);
      const alerts = await founderAlerts(o.id);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ severity: "critical", status: "new" });
      expect(alerts[0].message).toContain("$49.00 was collected");
      expect(alerts[0].message).toContain("nothing was refunded");
      expect((await row(o.id)).subscriptionTier).toBe("free");
    });

    it("the payment event comes first, before anything about the end: still told, once", async () => {
      const { o, s, b } = await behind();
      endAtStripe(s);
      s.ended_at = nowSec() - 60;
      payNow(b);
      await events.paid(b, o);
      await events.deleted(s);
      expect(await founderAlerts(o.id)).toHaveLength(1);
    });

    it.each(["processInvoicePaid", "processPaymentSucceeded"] as const)("either of Stripe's two payment events is enough (%s)", async (handler) => {
      const { o, s, b } = await behind();
      endAtStripe(s);
      await events.deleted(s);
      payNow(b);
      await (await deps()).WebhookHandlers[handler](asEvent(b, o));
      expect(await founderAlerts(o.id)).toHaveLength(1);
    });

    it("a written-off bill paid later is not lost sight of", async () => {
      const { o, s, b } = await behind();
      endAtStripe(s);
      await events.deleted(s);
      await expectWrittenOff(o, b);
      payNow(b);
      await Promise.all([events.paid(b, o), events.paid(b, o)]);
      expect(await founderAlerts(o.id)).toHaveLength(1);
      expect((await row(o.id)).subscriptionTier).toBe("free");
    });

    it("after a guarantee refund the late payment is given back on its own: one alert, not the one that asks the founder", async () => {
      const { o, s, b } = await behind();
      const { db, schema } = await deps();
      addBill(`${o.bill}_first`, o.sub, "paid", { charge: "ch_first" });
      await db.insert(schema.refundRequests).values({
        organizationId: o.id, stripeChargeId: "ch_first", amountCents: 4900, reason: "not for me", status: "processed", autoApproved: true,
        eligibility: {}, processedAt: new Date(Date.now() - DAY), dueAt: new Date(),
      });
      endAtStripe(s);
      await events.deleted(s);
      Object.assign(payNow(b), { charge: "ch_late" });
      await events.paid(b, o);
      expect(await founderAlerts(o.id)).toEqual([]);
      expect((await founderAlerts(o.id, "ended_plan_still_billing")).map((x) => x.metadata?.state)).toEqual(["to_settle"]);
    });

    it("a payment made while the plan still ran raises nothing", async () => {
      const o = await makeOrg();
      const s = addSub(o, "active");
      const b = addBill(o.bill, o.sub, "paid");
      endAtStripe(s);
      await events.deleted(s);
      await events.paid(b, o);
      expect(await founderAlerts(o.id)).toEqual([]);
    });
  });

  it("nobody can charge the card for a written-off bill: not our retry, not the founder's button", async () => {
    const { o, s, b } = await behind();
    const [event] = await openDunning(o.id);
    endAtStripe(s);
    await events.deleted(s);
    const { dunningService } = await deps();
    expect(await dunningService.retryPayment(event.id)).toMatchObject({ success: false, message: expect.stringContaining("written off") });
    const { payInvoice } = await import("../../server/services/platformBilling");
    const { getUncachableStripeClient } = await import("../../server/stripeClient");
    await expect(payInvoice(await getUncachableStripeClient(), b.id)).rejects.toThrow(/written off/);
    expect(wrote("invoices.pay")).toEqual([]);
  });

  it("they subscribe again: a clean start, and a later failure is a first failure", async () => {
    const { o } = await behind();
    await cancel(o);
    const again = addSub(o, "active", { id: `${o.sub}_2` });
    await events.updated(again);
    expect(await row(o.id)).toMatchObject({ subscriptionTier: "pro", subscriptionStatus: "active", stripeSubscriptionId: again.id, dunningStage: "none", dunningStartedAt: null, lastPaymentFailedAt: null });
    const next = addBill(`${o.bill}_2`, again.id, "paid");
    await events.paid(next, o);
    expect(await founderAlerts(o.id)).toEqual([]);
    const failed = addBill(`${o.bill}_3`, again.id, "open");
    await (await deps()).WebhookHandlers.processPaymentFailed(asEvent(failed, o));
    expect(await row(o.id)).toMatchObject({ dunningStage: "grace_period", subscriptionTier: "pro" });
    await sweepAt(0.1);
    expect(failed.status).toBe("open");
    expect((await row(o.id)).subscriptionTier).toBe("pro");
  });

  it("a write-off books no income and no loss", async () => {
    const { o, s } = await behind();
    const { db, schema } = await deps();
    const booked = async () => {
      const names = Object.values(schema as Record<string, unknown>)
        .filter((t): t is PgTable => is(t, PgTable))
        .map((t) => getTableConfig(t))
        .filter((t) => /(ledger|journal|revenue|gl_)/.test(t.name) && t.columns.some((c) => c.name === "organization_id"))
        .map((t) => t.name);
      expect(names).toEqual(expect.arrayContaining(["financial_ledger", "account_ledger_entries"]));
      const counts = await Promise.all(names.map((n) => db.execute(sql`SELECT count(*)::int AS n FROM ${sql.identifier(n)} WHERE organization_id::text = ${String(o.id)}`)));
      return Object.fromEntries(names.map((n, i) => [n, (counts[i].rows[0] as { n: number }).n]));
    };
    const before = await booked();
    endAtStripe(s);
    await events.deleted(s);
    expect(await booked()).toEqual(before);
  });
});
