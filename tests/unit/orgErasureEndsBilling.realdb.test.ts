/**
 * Founder ruling 17 (2026-12-21): erasing an organization cancels its Stripe
 * subscription FIRST, and if that fails nothing is erased.
 *
 * The defect: deleteOrganization made no Stripe call at all, so a paying
 * customer who asked to be deleted was charged again next month with no
 * account left to sign in to.
 *
 * The REAL deleteOrganization, erasure route, DSAR erasure and Stripe webhook
 * run here on real Postgres with real rows. Stripe is a fake holding state in
 * memory (no key, no network): it answers from that state, so "still live
 * afterwards" is something the code has to read, not something a mock asserts.
 * Every Stripe write, stored-object delete and SQL delete goes into ONE
 * recorded sequence, which is what proves the order.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import Stripe from "stripe";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("orgErasureEndsBilling.realdb.test.ts");

interface Sub { id: string; customer: string; status: string; items: { data: never[] }; comment?: string }
interface Fake {
  configured: boolean;
  /** Stripe method name → the error it throws. */
  fails: Record<string, Error>;
  /** A cancel Stripe answers 200 to but does not carry out. */
  cancelIsANoOp: boolean;
  /** Runs once, when the first DELETE reaches the database. */
  onFirstDelete: (() => Promise<void>) | null;
  customers: Record<string, { deleted?: boolean }>;
  subs: Sub[];
  schedules: Array<{ id: string; customer: string; status: string }>;
  sessions: Array<{ id: string; customer: string; status: string }>;
  items: Array<{ id: string; customer: string; amount: number; currency: string }>;
  invoices: Array<{ id: string; customer: string; status: string; auto_advance: boolean; amount_due: number; currency: string }>;
  objects: string[];
  sequence: string[];
  /** Every request, reads included, with its options argument. */
  requests: Array<{ method: string; args: unknown[] }>;
}
const f = vi.hoisted(() => ({}) as Fake);
const h = vi.hoisted(() => ({ sendEmail: vi.fn(async () => ({ success: true })) }));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/emailService", () => ({ emailService: { sendEmail: h.sendEmail } }));
vi.mock("../../server/services/documentStore", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  documentStoreConfigured: () => true,
  deleteAllOrgObjects: async () => {
    f.sequence.push("documents.delete");
    const n = f.objects.length;
    f.objects = [];
    return { objectsDeleted: n };
  },
}));

const missing = (what: string) => Object.assign(new Error(`No such ${what}`), { code: "resource_missing", statusCode: 404 });
const page = <T extends { id: string }>(all: T[], params: { starting_after?: string; limit?: number }) => {
  // Two per page whatever was asked, so a reader that stops at page one is caught.
  const from = params.starting_after ? all.findIndex((x) => x.id === params.starting_after) + 1 : 0;
  return { data: all.slice(from, from + 2), has_more: from + 2 < all.length };
};

function fakeStripe() {
  const call = <A extends unknown[], R>(method: string, fn: (...a: A) => R) => async (...a: A): Promise<R> => {
    f.requests.push({ method, args: a });
    if (f.fails[method]) throw f.fails[method];
    return fn(...a);
  };
  const wrote = (what: string) => f.sequence.push(`stripe.${what}`);
  type P = { customer: string; status?: string; starting_after?: string };
  return {
    webhooks: new Stripe("sk_test_never_used").webhooks,
    customers: {
      retrieve: call("customers.retrieve", (id: string) => {
        if (!f.customers[id]) throw missing(`customer: '${id}'`);
        return { id, ...f.customers[id] };
      }),
    },
    subscriptions: {
      list: call("subscriptions.list", (p: P) => page(f.subs.filter((s) => s.customer === p.customer), p)),
      retrieve: call("subscriptions.retrieve", (id: string) => {
        const s = f.subs.find((x) => x.id === id);
        if (!s) throw missing(`subscription: '${id}'`);
        return s;
      }),
      cancel: call("subscriptions.cancel", (id: string, p: { cancellation_details?: { comment?: string } }) => {
        const s = f.subs.find((x) => x.id === id);
        if (!s || s.status === "canceled") throw missing(`subscription: '${id}'`);
        wrote(`subscriptions.cancel ${id}`);
        if (!f.cancelIsANoOp) s.status = "canceled";
        s.comment = p.cancellation_details?.comment;
        return { ...s, status: "canceled" };
      }),
    },
    subscriptionSchedules: {
      list: call("subscriptionSchedules.list", (p: P) => page(f.schedules.filter((s) => s.customer === p.customer), p)),
      cancel: call("subscriptionSchedules.cancel", (id: string) => {
        const s = f.schedules.find((x) => x.id === id)!;
        wrote(`subscriptionSchedules.cancel ${id}`);
        s.status = "canceled";
        return s;
      }),
    },
    checkout: {
      sessions: {
        list: call("checkout.sessions.list", (p: P) => page(f.sessions.filter((s) => s.customer === p.customer && s.status === p.status), p)),
        retrieve: call("checkout.sessions.retrieve", (id: string) => f.sessions.find((x) => x.id === id)!),
        expire: call("checkout.sessions.expire", (id: string) => {
          const s = f.sessions.find((x) => x.id === id)!;
          wrote(`checkout.sessions.expire ${id}`);
          s.status = "expired";
          return s;
        }),
      },
    },
    invoiceItems: {
      list: call("invoiceItems.list", (p: P) => page(f.items.filter((s) => s.customer === p.customer), p)),
      del: call("invoiceItems.del", (id: string) => {
        wrote(`invoiceItems.del ${id}`);
        f.items = f.items.filter((x) => x.id !== id);
        return { id, deleted: true };
      }),
    },
    invoices: {
      list: call("invoices.list", (p: P) => page(f.invoices.filter((s) => s.customer === p.customer && s.status === p.status), p)),
      update: call("invoices.update", (id: string, p: { auto_advance: boolean }) => {
        const i = f.invoices.find((x) => x.id === id)!;
        wrote(`invoices.update ${id}`);
        i.auto_advance = p.auto_advance;
        return i;
      }),
    },
  };
}
vi.mock("../../server/stripeClient", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  getUncachableStripeClient: async () => {
    if (!f.configured) throw new Error("STRIPE_SECRET_KEY environment variable is not set");
    return fakeStripe();
  },
}));

const tag = `eeb-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const orgIds: number[] = [];
const userIds: string[] = [];
let n = 0;

const mods = async () => ({
  ...(await import("../../server/db")),
  ...(await import("drizzle-orm")),
  S: await import("@shared/schema"),
  ...(await import("../../server/services/orgDeletion")),
  ...(await import("../../server/services/orgErasureBilling")),
  ...(await import("../../server/services/gdprService")),
  ...(await import("../../server/webhookHandlers")),
});

/** An org on a paid plan with two leads and two stored documents. */
async function seedOrg(over: Record<string, unknown> = {}) {
  const { db, S } = await mods();
  const t = `${tag}-${++n}`;
  const cus = `cus_${t}`;
  const sub = `sub_${t}`;
  const [org] = await db
    .insert(S.organizations)
    .values({ name: t, slug: t, ownerId: `${t}-o`, subscriptionTier: "pro", subscriptionStatus: "active", stripeCustomerId: cus, stripeSubscriptionId: sub, ...over })
    .returning();
  orgIds.push(org.id);
  await db.insert(S.leads).values([1, 2].map((i) => ({ organizationId: org.id, firstName: `L${i}`, lastName: t })));
  f.customers[cus] = {};
  f.subs.push({ id: sub, customer: cus, status: "active", items: { data: [] } });
  f.objects = [`org/${org.id}/a.pdf`, `org/${org.id}/b.jpg`];
  return { id: org.id, name: t, cus, sub };
}

/** Everything the org owns, exactly as stored. */
async function snapshot(orgId: number) {
  const { db, S, eq } = await mods();
  return {
    org: await db.select().from(S.organizations).where(eq(S.organizations.id, orgId)),
    leads: await db.select().from(S.leads).where(eq(S.leads.organizationId, orgId)).orderBy(S.leads.id),
    objects: [...f.objects],
  };
}
async function audits(orgId: number): Promise<Array<{ action: string; metadata: Record<string, unknown> }>> {
  const { db, sql } = await mods();
  const r = await db.execute(sql`SELECT action, metadata FROM audit_events WHERE target_type = 'organization' AND target_id = ${String(orgId)} ORDER BY seq`);
  return (r as unknown as { rows: Array<{ action: string; metadata: Record<string, unknown> }> }).rows;
}
const stripeWrites = () => f.sequence.filter((s) => s.startsWith("stripe."));

/** Deliver an event to the real webhook with a real signature. */
async function deliver(type: string, object: Record<string, unknown>) {
  const { WebhookHandlers } = await mods();
  const id = `evt_${tag}_${++n}`;
  const payload = JSON.stringify({ id, object: "event", type, data: { object } });
  const secret = "whsec_test_only";
  process.env.STRIPE_WEBHOOK_SECRET = secret;
  const header = new Stripe("sk_test_never_used").webhooks.generateTestHeaderString({ payload, secret });
  await WebhookHandlers.processWebhook(Buffer.from(payload), header);
  return id;
}

describe.runIf(realDbAvailable)("erasing an organization ends its billing first (ruling 17)", () => {
  beforeEach(async () => {
    Object.assign(f, {
      configured: true, fails: {}, cancelIsANoOp: false, onFirstDelete: null, customers: {}, subs: [], schedules: [],
      sessions: [], items: [], invoices: [], objects: [], sequence: [], requests: [],
    } satisfies Fake);
    h.sendEmail.mockClear();
    const { db } = await mods();
    vi.restoreAllMocks();
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const real = db.execute.bind(db);
    vi.spyOn(db, "execute").mockImplementation((async (q: Parameters<typeof real>[0]) => {
      const text = typeof q === "string" ? q : new PgDialect().sqlToQuery(q as never).sql;
      const m = text.match(/DELETE FROM "?([a-z0-9_]+)"?/i);
      if (m) {
        const hook = f.onFirstDelete;
        f.onFirstDelete = null;
        if (hook) await hook();
        f.sequence.push(`sql.delete ${m[1]}`);
      }
      return real(q);
    }) as never);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    const { db, pool, S, inArray, like } = await mods();
    if (orgIds.length) {
      for (const t of [S.leads, S.teamMembers, S.subscriptionEvents, S.subscriptionHistory, S.legalHolds]) {
        await db.delete(t).where(inArray(t.organizationId, orgIds)).catch(() => undefined);
      }
      await db.delete(S.organizations).where(inArray(S.organizations.id, orgIds)).catch(() => undefined);
    }
    if (userIds.length) await db.delete(S.users).where(inArray(S.users.id, userIds)).catch(() => undefined);
    await db.delete(S.stripeProcessedEvents).where(like(S.stripeProcessedEvents.stripeEventId, `evt_${tag}%`));
    await db.delete(S.systemAlerts).where(like(S.systemAlerts.message, `%${tag}%`));
    await pool.end();
  });

  it("cancels, then deletes: every Stripe write comes before the first stored object or row is deleted", async () => {
    const { deleteOrganization } = await mods();
    const org = await seedOrg();
    const result = await deleteOrganization(org.id, { actorUserId: "founder" });

    const firstDelete = f.sequence.findIndex((s) => !s.startsWith("stripe."));
    expect(f.sequence[0]).toBe(`stripe.subscriptions.cancel ${org.sub}`);
    expect(f.sequence[firstDelete]).toBe("documents.delete");
    expect(f.sequence.slice(firstDelete).filter((s) => s.startsWith("stripe."))).toEqual([]);
    expect(f.sequence.at(-1)).toBe("sql.delete organizations");
    expect(f.subs[0].status).toBe("canceled");
    expect(result.orgRowDeleted).toBe(true);
    expect(result.residualTables).toEqual([]);
    expect(result.billing).toMatchObject({ customerId: org.cus, subscriptionsCancelled: [org.sub] });
    expect(result.operatorFollowUps.join(" ")).toMatch(/kept.*No refund or proration/);
    expect((await snapshot(org.id)).leads).toEqual([]);
    expect((await audits(org.id)).filter((a) => a.action === "org_erasure.billing_ended")).toEqual([
      { action: "org_erasure.billing_ended", metadata: expect.objectContaining({ customerId: org.cus, subscriptionsCancelled: [org.sub] }) },
    ]);
  });

  it("no refund, proration or final invoice, and never a connected account", async () => {
    const { deleteOrganization } = await mods();
    const org = await seedOrg();
    f.schedules.push({ id: "sched_1", customer: org.cus, status: "active" });
    await deleteOrganization(org.id);
    const cancels = f.requests.filter((r) => r.method.endsWith(".cancel"));
    expect(cancels.map((c) => c.method).sort()).toEqual(["subscriptionSchedules.cancel", "subscriptions.cancel"]);
    for (const c of cancels) expect(c.args[1]).toMatchObject({ invoice_now: false, prorate: false });
    expect(f.requests.length).toBeGreaterThan(5);
    expect(JSON.stringify(f.requests)).not.toMatch(/stripeAccount/);
  });

  it("ends EVERY subscription that can still bill the customer, whatever its status and however many pages", async () => {
    const { deleteOrganization } = await mods();
    const org = await seedOrg();
    const others = ["trialing", "past_due", "unpaid", "incomplete", "paused", "a_status_stripe_adds_later"].map((status, i) => ({ id: `sub_o${i}`, customer: org.cus, status, items: { data: [] as never[] } }));
    const terminal = ["canceled", "incomplete_expired"].map((status, i) => ({ id: `sub_t${i}`, customer: org.cus, status, items: { data: [] as never[] } }));
    f.subs.push(...terminal, ...others);
    f.schedules.push({ id: "sched_future", customer: org.cus, status: "not_started" });
    f.sessions.push({ id: "cs_open", customer: org.cus, status: "open" });
    f.items.push({ id: "ii_seat", customer: org.cus, amount: 1900, currency: "usd" }, { id: "ii_credit", customer: org.cus, amount: -500, currency: "usd" });
    f.invoices.push(
      { id: "in_open", customer: org.cus, status: "open", auto_advance: true, amount_due: 9900, currency: "usd" },
      { id: "in_draft", customer: org.cus, status: "draft", auto_advance: true, amount_due: 9900, currency: "usd" },
      { id: "in_off", customer: org.cus, status: "open", auto_advance: false, amount_due: 100, currency: "usd" },
    );
    const result = await deleteOrganization(org.id);
    expect(result.billing).toEqual({
      customerId: org.cus,
      subscriptionsCancelled: [org.sub, ...others.map((o) => o.id)],
      schedulesCancelled: ["sched_future"],
      checkoutSessionsExpired: ["cs_open"],
      pendingChargesRemoved: [{ id: "ii_seat", amountCents: 1900, currency: "usd" }],
      invoiceCollectionStopped: [
        { id: "in_draft", amountDueCents: 9900, currency: "usd" },
        { id: "in_open", amountDueCents: 9900, currency: "usd" },
      ],
    });
    // The open checkout goes first: finishing it would open a new subscription.
    expect(f.sequence[0]).toBe("stripe.checkout.sessions.expire cs_open");
    expect(f.items.map((i) => i.id)).toEqual(["ii_credit"]);
    expect(result.orgRowDeleted).toBe(true);
  });

  const stripeDown = new Error("connect ETIMEDOUT");
  const REFUSALS: Array<{ name: string; reason: string; arrange: (org: { cus: string; sub: string }) => void }> = [
    { name: "Stripe refuses the cancellation", reason: "BILLING_NOT_ENDED", arrange: () => { f.fails["subscriptions.cancel"] = new Error("card_error"); } },
    { name: "Stripe says yes but the subscription is still live", reason: "BILLING_NOT_ENDED", arrange: () => { f.cancelIsANoOp = true; } },
    { name: "Stripe is not configured", reason: "STRIPE_NOT_CONFIGURED", arrange: () => { f.configured = false; } },
    { name: "the customer cannot be read", reason: "STRIPE_UNREADABLE", arrange: () => { f.fails["customers.retrieve"] = stripeDown; } },
    { name: "Stripe has no such customer (the wrong key reads the same)", reason: "STRIPE_UNREADABLE", arrange: (o) => { delete f.customers[o.cus]; } },
    { name: "the subscriptions cannot be read", reason: "STRIPE_UNREADABLE", arrange: () => { f.fails["subscriptions.list"] = stripeDown; } },
    { name: "the schedules cannot be read", reason: "STRIPE_UNREADABLE", arrange: () => { f.fails["subscriptionSchedules.list"] = stripeDown; } },
    { name: "an open checkout cannot be closed", reason: "BILLING_NOT_ENDED", arrange: (o) => { f.sessions.push({ id: "cs_x", customer: o.cus, status: "open" }); f.fails["checkout.sessions.expire"] = stripeDown; } },
    { name: "an unpaid invoice keeps collecting", reason: "BILLING_NOT_ENDED", arrange: (o) => { f.invoices.push({ id: "in_x", customer: o.cus, status: "open", auto_advance: true, amount_due: 9900, currency: "usd" }); f.fails["invoices.update"] = stripeDown; } },
    { name: "a pending charge cannot be removed", reason: "BILLING_NOT_ENDED", arrange: (o) => { f.items.push({ id: "ii_x", customer: o.cus, amount: 1900, currency: "usd" }); f.fails["invoiceItems.del"] = stripeDown; } },
  ];
  it.each(REFUSALS)("$name: refused, every row and stored object survives, and the refusal is audited", async ({ reason, arrange }) => {
    const { deleteOrganization } = await mods();
    const org = await seedOrg();
    arrange(org);
    const before = await snapshot(org.id);
    expect(before.leads).toHaveLength(2);
    await expect(deleteOrganization(org.id)).rejects.toMatchObject({ name: "OrgErasureBillingError", reason, dataAlreadyDeleted: false });
    expect(f.sequence.filter((s) => !s.startsWith("stripe."))).toEqual([]);
    expect(await snapshot(org.id)).toEqual(before);
    const rows = await audits(org.id);
    expect(rows.map((r) => r.action)).toEqual(["org_erasure.refused_billing_not_ended"]);
    expect(rows[0].metadata).toMatchObject({ reason });
  });

  it("re-run after a failure finishes: what was cancelled stays cancelled, then the org is erased", async () => {
    const { deleteOrganization } = await mods();
    const org = await seedOrg();
    f.subs.push({ id: "sub_second", customer: org.cus, status: "active", items: { data: [] } });
    f.fails["subscriptionSchedules.list"] = stripeDown;
    await expect(deleteOrganization(org.id)).rejects.toMatchObject({ reason: "STRIPE_UNREADABLE" });
    expect(f.subs.every((s) => s.status === "canceled")).toBe(true);
    f.fails = {};
    f.sequence = [];
    const result = await deleteOrganization(org.id);
    expect(stripeWrites()).toEqual([]);
    expect(result.orgRowDeleted).toBe(true);
  });

  it("a subscription cancelled between the read and the cancel counts as done", async () => {
    const { deleteOrganization } = await mods();
    const org = await seedOrg();
    // The cancel answers "no such subscription", as Stripe does for an ended one.
    f.fails["subscriptions.cancel"] = missing("subscription");
    const list = f.subs;
    let reads = 0;
    Object.defineProperty(list[0], "status", { get: () => (++reads > 2 ? "canceled" : "active"), configurable: true });
    const result = await deleteOrganization(org.id);
    expect(result.orgRowDeleted).toBe(true);
    expect(result.billing?.subscriptionsCancelled).toEqual([]);
  });

  it("'no such subscription' on the cancel does not count as done while Stripe still lists it live", async () => {
    const { deleteOrganization } = await mods();
    const org = await seedOrg();
    f.fails["subscriptions.cancel"] = missing("subscription");
    await expect(deleteOrganization(org.id)).rejects.toMatchObject({ reason: "BILLING_NOT_ENDED" });
    expect((await snapshot(org.id)).leads).toHaveLength(2);
  });

  it("an org with no Stripe customer and no subscription is erased without Stripe, even unconfigured", async () => {
    const { deleteOrganization } = await mods();
    const org = await seedOrg({ stripeCustomerId: null, stripeSubscriptionId: null, subscriptionTier: "free" });
    f.configured = false;
    const result = await deleteOrganization(org.id);
    expect(result.orgRowDeleted).toBe(true);
    expect(result.billing).toBeNull();
    expect(result.operatorFollowUps).toEqual([]);
    expect(f.requests).toEqual([]);
  });

  it("a stored subscription with no stored customer is still found and cancelled", async () => {
    const { deleteOrganization } = await mods();
    const org = await seedOrg({ stripeCustomerId: null });
    await deleteOrganization(org.id);
    expect(f.subs[0].status).toBe("canceled");
  });

  it("another org on the same Stripe customer: refused, and nothing on Stripe is changed", async () => {
    const { deleteOrganization } = await mods();
    const org = await seedOrg();
    const other = await seedOrg({ stripeCustomerId: org.cus, stripeSubscriptionId: null });
    const before = await snapshot(org.id);
    await expect(deleteOrganization(org.id)).rejects.toMatchObject({ reason: "STRIPE_CUSTOMER_SHARED" });
    expect(stripeWrites()).toEqual([]);
    expect(await snapshot(org.id)).toEqual(before);
    expect(other.id).not.toBe(org.id);
  });

  it("a legal hold refuses BEFORE anything is cancelled", async () => {
    const { deleteOrganization, db, S } = await mods();
    const org = await seedOrg();
    await db.insert(S.legalHolds).values({ organizationId: org.id, scope: "org_wide", caseRef: `CASE-${tag}`, reason: "test", placedByUserId: "founder" } as never);
    await expect(deleteOrganization(org.id)).rejects.toMatchObject({ code: "LEGAL_HOLD_ACTIVE" });
    expect(f.requests).toEqual([]);
    expect(f.subs[0].status).toBe("active");
  });

  it("a later step fails after the cancellation: the surviving org no longer shows a paid plan", async () => {
    const { deleteOrganization } = await mods();
    const org = await seedOrg();
    f.onFirstDelete = async () => { throw new Error("connection lost"); };
    await expect(deleteOrganization(org.id)).rejects.toThrow(/connection lost|failed with a non-FK error/);
    const [row] = (await snapshot(org.id)).org;
    expect(row).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "cancelled", stripeSubscriptionId: null, stripeCustomerId: org.cus });
    expect(row.subscriptionEndedAt).not.toBeNull();
    expect((await deleteOrganization(org.id)).orgRowDeleted).toBe(true);
  });

  it.each([
    ["running", "past_due", null],
    ["already over", "cancelled", new Date("2026-06-01T00:00:00Z")],
  ])("an overdue organization whose plan is %s is out of dunning before anything is deleted, and an end date it had is kept", async (_name, subscriptionStatus, endedAt) => {
    const { deleteOrganization, db, S, eq } = await mods();
    const org = await seedOrg({ subscriptionStatus, subscriptionEndedAt: endedAt, dunningStage: "warning", dunningStartedAt: new Date() });
    await db.insert(S.dunningEvents).values({ organizationId: org.id, stripeInvoiceId: `in_${org.sub}`, eventType: "payment_failed", attemptNumber: 1, status: "pending", amountDueCents: 4900 });
    let row: typeof S.organizations.$inferSelect | undefined;
    let statuses: string[] = [];
    f.onFirstDelete = async () => {
      [row] = await db.select().from(S.organizations).where(eq(S.organizations.id, org.id));
      statuses = (await db.select().from(S.dunningEvents).where(eq(S.dunningEvents.organizationId, org.id))).map((e) => e.status);
    };
    await deleteOrganization(org.id);
    expect(row).toMatchObject({ subscriptionStatus: "cancelled", dunningStage: "cancelled", dunningStartedAt: null, subscriptionEndedAt: endedAt ?? expect.any(Date) });
    expect(statuses).toEqual(["resolved"]);
  });

  describe("a checkout that finishes while the rows are being swept", () => {
    const lateCheckout = (org: { id: number; cus: string }) => async () => {
      const { db, S, eq } = await mods();
      f.subs.push({ id: "sub_late", customer: org.cus, status: "active", items: { data: [] } });
      await db.update(S.organizations).set({ stripeSubscriptionId: "sub_late" }).where(eq(S.organizations.id, org.id));
    };
    it("its subscription is cancelled too, before the org row goes", async () => {
      const { deleteOrganization } = await mods();
      const org = await seedOrg();
      f.onFirstDelete = lateCheckout(org);
      const result = await deleteOrganization(org.id);
      expect(result.billing?.subscriptionsCancelled).toEqual([org.sub, "sub_late"]);
      expect(f.sequence.indexOf("stripe.subscriptions.cancel sub_late")).toBeLessThan(f.sequence.indexOf("sql.delete organizations"));
      expect(result.orgRowDeleted).toBe(true);
    });
    it("and if that one cannot be cancelled the org row is kept, and the answer does not claim nothing was deleted", async () => {
      const { deleteOrganization, orgErasureBillingRefusalCopy } = await mods();
      const org = await seedOrg();
      const late = lateCheckout(org);
      f.onFirstDelete = async () => { await late(); f.fails["subscriptions.cancel"] = stripeDown; };
      const err = await deleteOrganization(org.id).then(() => null, (e) => e);
      expect(err).toMatchObject({ name: "OrgErasureBillingError", dataAlreadyDeleted: true });
      expect(orgErasureBillingRefusalCopy(err)).not.toMatch(/none of its data was deleted/i);
      expect((await snapshot(org.id)).org).toHaveLength(1);
    });
  });

  describe("the erasure route", () => {
    async function erase(org: { id: number; name: string }) {
      const { registerAdminRoutes } = await import("../../server/routes-admin");
      type H = (req: unknown, res: unknown) => Promise<unknown>;
      let handler: H | undefined;
      const rec: Record<string, unknown> = {};
      for (const m of ["get", "post", "put", "patch", "delete", "use", "all"]) {
        rec[m] = (p: unknown, ...args: unknown[]) => {
          if (m === "post" && p === "/api/admin/organizations/:id/delete") handler = args.at(-1) as H;
          return rec;
        };
      }
      registerAdminRoutes(rec as never);
      const out = { status: 200, body: {} as Record<string, unknown> };
      const res = { status(c: number) { out.status = c; return res; }, json(b: Record<string, unknown>) { out.body = b; return res; }, setHeader: () => res, headersSent: false };
      await handler!({ params: { id: String(org.id) }, body: { confirmName: org.name }, headers: {}, user: { id: "founder" }, get: () => undefined }, res);
      return out;
    }
    it("answers 409 with the reason and never Stripe's own words; nothing is deleted", async () => {
      const org = await seedOrg();
      f.fails["subscriptions.cancel"] = new Error("SENTINEL-raw-stripe-text");
      const out = await erase(org);
      expect(out.status).toBe(409);
      expect(out.body.message).toMatch(/not erased and none of its data was deleted/);
      expect(out.body.details).toMatchObject({ code: "ORG_ERASURE_BILLING_NOT_ENDED", reason: "BILLING_NOT_ENDED", stripeObjectId: org.sub });
      expect(JSON.stringify(out.body)).not.toContain("SENTINEL");
      expect((await snapshot(org.id)).leads).toHaveLength(2);
    });
    it("a clean run says what was cancelled and what is left for the founder", async () => {
      const org = await seedOrg();
      const out = await erase(org);
      expect(out.body).toMatchObject({ success: true, billing: { subscriptionsCancelled: [org.sub] } });
      expect(out.body.operatorFollowUps).toHaveLength(2);
    });
  });

  describe("Stripe webhooks around an erasure", () => {
    const COUNTED = ["subscriptionHistory", "subscriptionEvents", "dunningEvents", "creditTransactions"] as const;
    const rowsFor = async (orgId: number) => {
      const { db, S, eq } = await mods();
      let total = (await db.select().from(S.organizations).where(eq(S.organizations.id, orgId))).length;
      for (const t of COUNTED) total += (await db.select().from(S[t]).where(eq(S[t].organizationId, orgId))).length;
      return total;
    };

    it("after the org is gone, every billing event is acknowledged and brings nothing back", async () => {
      const { deleteOrganization, db, S, like } = await mods();
      const org = await seedOrg();
      await deleteOrganization(org.id);
      const sub = { id: org.sub, object: "subscription", customer: org.cus, status: "canceled", items: { data: [] }, cancellation_details: { comment: "acreos:org_erasure" } };
      const invoice = { id: "in_gone", object: "invoice", customer: org.cus, amount_due: 9900, amount_paid: 9900, attempt_count: 1, lines: { data: [] } };
      const charge = { id: "ch_gone", object: "charge", customer: org.cus, amount: 9900, amount_refunded: 9900, refunds: { data: [] } };
      const events: Array<[string, Record<string, unknown>]> = [
        ["customer.subscription.deleted", sub],
        ["customer.subscription.updated", sub],
        ["customer.subscription.created", sub],
        ["customer.subscription.paused", sub],
        ["customer.subscription.resumed", sub],
        ["customer.subscription.trial_will_end", sub],
        ["invoice.payment_failed", invoice],
        ["invoice.payment_succeeded", invoice],
        ["invoice.paid", invoice],
        ["invoice.upcoming", invoice],
        ["charge.succeeded", charge],
        ["charge.refunded", charge],
      ];
      const delivered: string[] = [];
      for (const [type, object] of events) delivered.push(await deliver(type, object));
      expect(await rowsFor(org.id)).toBe(0);
      // Acknowledged, not released for a retry.
      const claims = await db.select().from(S.stripeProcessedEvents).where(like(S.stripeProcessedEvents.stripeEventId, `evt_${tag}%`));
      for (const id of delivered) expect(claims.map((c) => c.stripeEventId)).toContain(id);
      expect(h.sendEmail).not.toHaveBeenCalled();
    });

    it.each([
      ["a subscription checkout", { mode: "subscription", subscription: "sub_ghost" }, {}],
      ["a credit pack", { mode: "payment", payment_status: "paid" }, { type: "credit_purchase", packId: "starter" }],
      ["a mail-credit recharge", { mode: "payment", payment_status: "paid", amount_subtotal: 2000, amount_total: 2000 }, { type: "mail_credit_recharge" }],
    ])("%s that completes for an erased org is acknowledged and raised to the founder, not retried for days", async (_name, session, metadata) => {
      const { deleteOrganization, db, S, eq } = await mods();
      const org = await seedOrg();
      await deleteOrganization(org.id);
      const sessionId = `cs_${tag}_${++n}`;
      await deliver("checkout.session.completed", { id: sessionId, object: "checkout.session", customer: org.cus, ...session, metadata: { organizationId: String(org.id), ...metadata } });
      expect(await rowsFor(org.id)).toBe(0);
      const alerts = (await db.select().from(S.systemAlerts).where(eq(S.systemAlerts.type, "erased_org_charged"))).filter((a) => a.message.includes(sessionId));
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({ severity: "critical", organizationId: null });
    });

    it("the cancellation's own event, arriving while the org is still being deleted, writes no history and sends no 'your data is preserved' email", async () => {
      const org = await seedOrg();
      const [before] = (await snapshot(org.id)).org;
      const event = (comment: string | null) => ({ id: org.sub, object: "subscription", customer: org.cus, status: "canceled", items: { data: [] }, cancellation_details: { comment } });
      await deliver("customer.subscription.deleted", event("acreos:org_erasure"));
      expect(await rowsFor(org.id)).toBe(1);
      expect((await snapshot(org.id)).org[0]).toEqual(before);
      // An ordinary cancellation still downgrades the org.
      await deliver("customer.subscription.deleted", event(null));
      expect((await snapshot(org.id)).org[0]).toMatchObject({ subscriptionTier: "free", subscriptionStatus: "cancelled" });
      // Org, event and history, and (2026-12-30) the note to write off what is
      // unpaid: it waits, because this fake Stripe still has the subscription running.
      expect(await rowsFor(org.id)).toBe(4);
    });

    it("the marker the webhook reads is the one the erasure stamps", async () => {
      const { deleteOrganization } = await mods();
      const org = await seedOrg();
      await deleteOrganization(org.id);
      expect(f.subs[0].comment).toBe("acreos:org_erasure");
    });
  });

  describe("erasing the PERSON who owns the organization", () => {
    async function seedOwner(over: Record<string, unknown> = {}) {
      const { db, S } = await mods();
      const [user] = await db.insert(S.users).values({ email: `${tag}-${++n}@example.test`, firstName: "Owner", lastName: "Person" }).returning();
      userIds.push(user.id);
      const org = await seedOrg({ ownerId: user.id, ...over });
      const subject = { kind: "user" as const, userId: user.id, email: user.email!, organizationIds: [org.id] };
      const read = async () => {
        const { eq } = await mods();
        return (await db.select().from(S.users).where(eq(S.users.id, user.id)))[0];
      };
      return { user, org, subject, read };
    }

    it("refused while the subscription is live, with what to do; the person is untouched and nothing is cancelled", async () => {
      const { eraseDsarSubject } = await mods();
      const o = await seedOwner();
      const err = await eraseDsarSubject(o.subject).then(() => null, (e) => e);
      expect(err).toMatchObject({ name: "DsarErasureRefusedError", reason: "OWNS_ORG_WITH_LIVE_BILLING", details: { organizations: [{ organizationId: o.org.id, subscriptionIds: [o.org.sub] }] } });
      expect(err.message).toMatch(/erase the organization/i);
      expect(await o.read()).toEqual(o.user);
      expect(f.subs[0].status).toBe("active");
    });

    it("refused when Stripe cannot say whether it is live", async () => {
      const { eraseDsarSubject } = await mods();
      const o = await seedOwner();
      f.configured = false;
      await expect(eraseDsarSubject(o.subject)).rejects.toMatchObject({ reason: "OWNED_ORG_BILLING_UNCONFIRMED" });
      expect(await o.read()).toEqual(o.user);
    });

    it("once the organization is erased, the person can be", async () => {
      const { eraseDsarSubject, deleteOrganization } = await mods();
      const o = await seedOwner();
      await deleteOrganization(o.org.id);
      await eraseDsarSubject(o.subject);
      expect((await o.read()).email).toMatch(/@gdpr-deleted\.invalid$/);
    });

    it("an owner whose subscription has ended is erased, and the kept Stripe customer is named", async () => {
      const { eraseDsarSubject } = await mods();
      const o = await seedOwner();
      f.subs[0].status = "canceled";
      const result = await eraseDsarSubject(o.subject);
      expect((await o.read()).email).toMatch(/@gdpr-deleted\.invalid$/);
      expect(result.operatorFollowUps.join(" ")).toContain(o.org.cus);
    });

    it("a member who is not the owner is erased without asking Stripe", async () => {
      const { eraseDsarSubject, db, S } = await mods();
      const org = await seedOrg();
      const [user] = await db.insert(S.users).values({ email: `${tag}-m${++n}@example.test`, firstName: "M" }).returning();
      userIds.push(user.id);
      await db.insert(S.teamMembers).values({ organizationId: org.id, userId: user.id, role: "member" } as never);
      await eraseDsarSubject({ kind: "user", userId: user.id, email: user.email!, organizationIds: [org.id] });
      expect(f.requests).toEqual([]);
    });
  });
});
