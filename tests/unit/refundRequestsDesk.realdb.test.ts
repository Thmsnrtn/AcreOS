/**
 * The founder's "Refund requests" list through its real routes and a REAL
 * database: for every kind of request, what the list says is what then
 * happens. A request that offers Approve can be sent; one that does not is
 * refused by the server when approved anyway; and who is emailed, and whether
 * the plan ends, is what the sentence said. SYNTHETIC data; Stripe is a fake
 * and email is recorded, not sent.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import { eq, inArray } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("refundRequestsDesk.realdb.test.ts");

interface Ch { id: string; customer: string; amount: number; amount_refunded: number; refunded: boolean; disputed: boolean; paid: boolean; status: string; created: number; payment_intent: string }
const f = vi.hoisted(() => ({
  charges: [] as Ch[],
  refundCalls: [] as Array<{ charge: string; amount?: number }>,
  createFails: null as Error | null,
  sent: [] as Array<{ to: string; text: string }>,
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (o) => ({
  ...(await o<object>()),
  isAuthenticated: (req: Request, _res: Response, next: NextFunction) => { (req as { user?: unknown }).user = { id: "founder", claims: { sub: "founder" } }; next(); },
  requireFounder: (_req: Request, _res: Response, next: NextFunction) => next(),
}));
vi.mock("../../server/services/emailService", () => ({
  emailService: { sendEmail: vi.fn(async (m: { to: string; text: string }) => { f.sent.push(m); return { success: true }; }) },
}));
vi.mock("../../server/services/telegramService", async (o) => ({ ...(await o<object>()), telegramService: { sendMessage: vi.fn(), notify: vi.fn() } }));
vi.mock("../../server/services/solene/founderCollab", async (o) => ({ ...(await o<object>()), askFounder: vi.fn(async () => ({ askId: 1, pagerFired: false, pagerEventId: null, deduped: false })) }));
vi.mock("../../server/stripeClient", async (o) => {
  const find = (id: string) => {
    const c = f.charges.find((x) => x.id === id);
    if (!c) throw new Error(`No such charge ${id}`);
    return structuredClone(c);
  };
  const stripe = {
    charges: { retrieve: async (id: string) => find(id), list: async (p: { customer: string }) => ({ data: f.charges.filter((c) => c.customer === p.customer), has_more: false }) },
    invoices: { list: async () => ({ data: [], has_more: false }) },
    subscriptions: { cancel: async (id: string) => ({ id, status: "canceled" }), retrieve: async (id: string) => ({ id, status: "canceled" }) },
    refunds: {
      create: async (p: { charge: string; amount?: number }) => {
        if (f.createFails) throw f.createFails;
        f.refundCalls.push(p);
        return { id: `re_${p.charge}` };
      },
    },
  };
  return { ...(await o<object>()), getUncachableStripeClient: async () => stripe };
});

const DAY = 86_400_000;
const tag = `rd${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const orgIds: number[] = [];
const userIds: string[] = [];

async function deps() {
  const [{ db }, schema, { users }] = await Promise.all([import("../../server/db"), import("@shared/schema"), import("@shared/models/auth")]);
  return { db, schema, users };
}
async function makeOrg() {
  const { db, schema, users } = await deps();
  const key = `${tag}-${orgIds.length}`;
  await db.insert(users).values({ id: `${key}-owner`, email: `${key}@example.test` });
  userIds.push(`${key}-owner`);
  const [org] = await db.insert(schema.organizations).values({
    name: `Desk ${key}`, slug: key, ownerId: `${key}-owner`, subscriptionTier: "pro", subscriptionStatus: "active", stripeCustomerId: `cus_${key}`, stripeSubscriptionId: `sub_${key}`,
  }).returning();
  orgIds.push(org.id);
  return org;
}
type Org = Awaited<ReturnType<typeof makeOrg>>;
function charge(org: Org, amount: number, daysAgo: number, over: Partial<Ch> = {}): Ch {
  const id = `ch_${org.slug}_${f.charges.length}`;
  const c: Ch = { id, customer: org.stripeCustomerId!, amount, amount_refunded: 0, refunded: false, disputed: false, paid: true, status: "succeeded", created: Math.floor((Date.now() - daysAgo * DAY) / 1000), payment_intent: `pi_${id}`, ...over };
  f.charges.push(c);
  return c;
}
const asks = async (org: Org) => {
  const { requestGuaranteeRefund } = await import("../../server/services/refunds/requestGuaranteeRefund");
  return requestGuaranteeRefund({ organization: { id: org.id, name: org.name, stripeCustomerId: org.stripeCustomerId, stripeSubscriptionId: org.stripeSubscriptionId }, reason: "not for me" });
};
const owed = async (org: Org, c: Ch, kind: "plan_overlap" | "charged_after_refund") => {
  const { refundUnowedCharge } = await import("../../server/services/refunds/correctionRefund");
  return refundUnowedCharge({ organization: org, charge: c, owedCents: c.amount, correction: { kind, subscriptionId: "sub_old", invoiceId: "in_1" } });
};
const add = async (org: Org, c: Ch | null, over: object) => {
  const { db, schema } = await deps();
  const [row] = await db.insert(schema.refundRequests).values({ organizationId: org.id, stripeChargeId: c?.id ?? null, amountCents: c?.amount ?? 5000, reason: "x", status: "pending", createdAt: new Date(Date.now() - 2 * DAY), ...over }).returning();
  return row;
};
const patch = async (org: Org, set: object) => {
  const { db, schema } = await deps();
  await db.update(schema.refundRequests).set(set).where(eq(schema.refundRequests.organizationId, org.id));
};
const uncertain = () => { f.createFails = Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" }); };
const refused = () => { f.createFails = Object.assign(new Error("try later"), { type: "StripeRateLimitError", statusCode: 429 }); };

interface Item { id: number; organizationId: number; organizationName: string; amountCents: number; stripeChargeId: string | null; overdue: boolean; words: { why: string; said: string | null; waiting: string; error: string | null; choices: Array<{ post: string; outcome?: string; label: string; ask: string }> } }
async function http() {
  const [{ default: request }, { default: express }, { registerFounderCollabRoutes }] = await Promise.all([import("supertest"), import("express"), import("../../server/routes-founder-collab")]);
  const app = express();
  app.use(express.json());
  registerFounderCollabRoutes(app);
  return request(app);
}
const list = async (org: Org): Promise<Item[]> => {
  const res = await (await http()).get("/api/founder/refund-requests");
  expect(res.status).toBe(200);
  return res.body.requests.filter((r: Item) => r.organizationId === org.id);
};
const post = async (id: number, path: string, body: object = {}) => (await http()).post(`/api/founder/refund-requests/${id}/${path}`).send(body);
const tierOf = async (org: Org) => {
  const { db, schema } = await deps();
  return (await db.select().from(schema.organizations).where(eq(schema.organizations.id, org.id)))[0].subscriptionTier;
};
const mail = (org: Org) => f.sent.filter((m) => m.to === `${org.slug}@example.test`);
const INTERNAL = /\bbrake\b|predicate|\b[BE][1-8]\b|\/api\/|undefined|null/i;

/** Each makes one listed request, last in the list; `says` is part of why it waits. */
const kinds: Array<{ name: string; make: (org: Org) => Promise<unknown>; says: string; offers: "approve" | "close" | "wait"; unasked?: boolean }> = [
  { name: "asked too late", make: (o) => { charge(o, 9900, 35); return asks(o); }, says: "more than 30 days", offers: "approve" },
  { name: "a second guarantee refund", make: async (o) => { await add(o, charge(o, 100, 90, { status: "failed" }), { status: "processed", eligibility: {} }); charge(o, 9900, 3); return asks(o); }, says: "already had one refund under our guarantee", offers: "approve" },
  { name: "part refunded", make: (o) => { charge(o, 9900, 3, { amount_refunded: 1000 }); return asks(o); }, says: "already refunded in Stripe", offers: "close" },
  { name: "disputed", make: (o) => { charge(o, 9900, 3, { disputed: true }); return asks(o); }, says: "disputed this payment", offers: "close" },
  { name: "failed before anything moved", make: (o) => { charge(o, 9900, 3); refused(); return asks(o); }, says: "We'll try again on our own", offers: "approve" },
  { name: "retries used up", make: async (o) => { charge(o, 9900, 3); refused(); await asks(o); await patch(o, { attempts: 3 }); }, says: "we stopped trying", offers: "approve" },
  { name: "refunds paused", make: (o) => add(o, charge(o, 9900, 3), { brake: "B7", eligibility: { failed: [], firstCharge: {} } }), says: "10 refunds or $5,000 in 24 hours", offers: "approve" },
  { name: "recorded and never sent", make: (o) => add(o, charge(o, 9900, 3), {}), says: "It hasn't been sent", offers: "approve" },
  { name: "two plans, over $500", make: (o) => owed(o, charge(o, 60_000, 3), "plan_overlap"), says: "over $500", offers: "approve", unasked: true },
  { name: "charged after the plan ended, over $500", make: (o) => owed(o, charge(o, 60_000, 3), "charged_after_refund"), says: "over $500", offers: "approve", unasked: true },
  { name: "owed, but the charge was refunded since", make: async (o) => { const c = charge(o, 60_000, 3); await owed(o, c, "plan_overlap"); await add(o, c, { status: "processed", eligibility: { correction: { kind: "charged_after_refund" } } }); }, says: "one refund per charge", offers: "close", unasked: true },
  { name: "another request for the charge is open", make: async (o) => { const c = charge(o, 9900, 3); await add(o, c, { status: "uncertain" }); await add(o, c, { brake: "B1", createdAt: new Date() }); }, says: "Settle that one first", offers: "wait" },
  { name: "no charge on record", make: (o) => add(o, null, {}), says: "no record of which payment", offers: "close" },
];

describe.runIf(realDbAvailable)("the founder's refund requests", () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
  beforeEach(() => { Object.assign(f, { charges: [], refundCalls: [], createFails: null, sent: [] }); });
  afterAll(async () => {
    if (!orgIds.length) return;
    const { db, users } = await deps();
    const { deleteOrgRows } = await import("../helpers/deleteOrgRows");
    await deleteOrgRows(db, orgIds);
    await db.delete(users).where(inArray(users.id, userIds));
  });

  describe.each(kinds)("$name", ({ make, says, offers, unasked }) => {
    const setUp = async () => {
      const org = await makeOrg();
      await make(org);
      f.createFails = null;
      f.sent = [];
      const item = (await list(org)).at(-1)!;
      return { org, item };
    };

    it("says why it waits, and approving does what the list says it does", async () => {
      const { org, item } = await setUp();
      expect(item).toMatchObject({ organizationName: org.name });
      expect(item.words.waiting).toContain(says);
      expect(item.words.said === null).toBe(Boolean(unasked));
      expect(JSON.stringify([item.words.why, item.words.waiting, item.words.choices.map((c) => [c.label, c.ask])])).not.toMatch(INTERNAL);
      const approve = item.words.choices.find((c) => c.post === "approve");
      expect(Boolean(approve)).toBe(offers === "approve");
      const res = await post(item.id, "approve");
      if (approve) {
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(f.refundCalls).toHaveLength(1);
        expect(approve.ask).toContain("we email them");
        expect(mail(org)).toHaveLength(1);
        expect(approve.ask.includes("any paid plan they have ends")).toBe(!unasked);
        expect(await tierOf(org)).toBe(unasked ? "pro" : "free");
        expect((await list(org)).some((r) => r.id === item.id)).toBe(false);
      } else {
        expect(res.status).toBe(409);
        expect(res.body.message).toMatch(/^Nothing was sent/);
        expect(res.body.message).not.toMatch(INTERNAL);
        expect(f.refundCalls).toEqual([]);
        expect((await list(org)).find((r) => r.id === item.id)?.words.choices.map((c) => c.post)).toEqual(["deny"]);
      }
    });

    it("denying emails the reason exactly when the list says so", async () => {
      const { org, item } = await setUp();
      const deny = item.words.choices.find((c) => c.post === "deny")!;
      expect(deny.label).toBe(offers === "close" ? "Close request" : "Deny");
      expect((await post(item.id, "deny")).status).toBe(400);
      expect((await post(item.id, "deny", { reason: "Because of the date" })).status).toBe(200);
      const said = deny.ask.includes("We email the customer your reason");
      expect(said).toBe(!unasked);
      expect(mail(org).filter((m) => m.text.includes("Because of the date"))).toHaveLength(said ? 1 : 0);
      expect(mail(org)).toHaveLength(said ? 1 : 0);
      expect(f.refundCalls).toEqual([]);
      expect(await tierOf(org)).toBe("pro");
      // Twice: refused, in plain words.
      const again = await post(item.id, "deny", { reason: "again" });
      expect([again.status, again.body.message]).toEqual([409, "Nothing was changed. This one was already closed."]);
    });
  });

  describe.each([
    { name: "asked for, no answer from Stripe", unasked: false, make: async (o: Org) => { charge(o, 9900, 3); uncertain(); await asks(o); } },
    { name: "owed, sent but not saved", unasked: true, make: async (o: Org) => { await add(o, charge(o, 9900, 3), { status: "uncertain", brake: "B6", stripeRefundId: "re_7", eligibility: { correction: { kind: "plan_overlap" } } }); } },
    { name: "stuck for two hours", unasked: false, make: async (o: Org) => { await add(o, charge(o, 9900, 3), { status: "processing", eligibility: { execution: { claimedAt: new Date(Date.now() - 2 * 3_600_000).toISOString() } } }); } },
  ])("outcome unknown: $name", ({ unasked, make }) => {
    const setUp = async () => {
      const org = await makeOrg();
      await make(org);
      f.createFails = null;
      const [item] = await list(org);
      expect(item.words.choices.map((c) => [c.post, c.outcome])).toEqual([["resolve-uncertain", "refunded"], ["resolve-uncertain", "not_refunded"]]);
      expect(item.words.waiting).not.toMatch(INTERNAL);
      return { org, item };
    };

    it("Stripe shows it was refunded: closed, emailed, and the plan ends only if the list says so", async () => {
      const { org, item } = await setUp();
      expect((await post(item.id, "resolve-uncertain", { outcome: "refunded", reason: "" })).body).toMatchObject({ ok: true, status: "processed", followUpErrors: [] });
      expect(f.refundCalls).toEqual([]);
      expect(mail(org)).toHaveLength(1);
      expect(item.words.waiting.includes("end any paid plan they have")).toBe(!unasked);
      expect(await tierOf(org)).toBe(unasked ? "pro" : "free");
      expect(await list(org)).toEqual([]);
    });

    it("Stripe shows it wasn't: back for a decision, nothing sent or emailed, and no old error is shown", async () => {
      const { org, item } = await setUp();
      expect((await post(item.id, "resolve-uncertain", { outcome: "not_refunded" })).status).toBe(200);
      expect(f.refundCalls).toEqual([]);
      expect(mail(org)).toEqual([]);
      const [back] = await list(org);
      expect(back.words).toMatchObject({ waiting: "Stripe was checked and showed this had not gone out, so it needs your decision again.", error: null });
      expect(back.words.choices.map((c) => c.post)).toEqual(["approve", "deny"]);
    });
  });

  it("overdue only past the decision deadline", async () => {
    const org = await makeOrg();
    await add(org, charge(org, 100, 3), { dueAt: new Date(Date.now() - 60_000) });
    await add(org, charge(org, 100, 3), { dueAt: new Date(Date.now() + 60_000), createdAt: new Date() });
    expect((await list(org)).map((r) => r.overdue)).toEqual([true, false]);
  });

  it("the alerts and the overdue question name the page, never a route or a code", async () => {
    const { db, schema } = await deps();
    const { askFounder } = await import("../../server/services/solene/founderCollab");
    const { runRefundSlaSweep } = await import("../../server/services/refunds/refundQueue");
    vi.mocked(askFounder).mockClear();
    const orgs: Org[] = [];
    for (const k of kinds.filter((x) => ["asked too late", "part refunded", "two plans, over $500"].includes(x.name))) {
      const org = await makeOrg();
      await k.make(org);
      await patch(org, { dueAt: new Date(Date.now() - 2 * DAY) });
      orgs.push(org);
    }
    const lost = await makeOrg();
    charge(lost, 9900, 3);
    uncertain();
    await asks(lost);
    const stuck = await makeOrg();
    await add(stuck, charge(stuck, 9900, 3), { status: "processing" });
    await runRefundSlaSweep();
    const ids = [...orgs, lost, stuck].map((o) => o.id);
    const alerts = await db.select().from(schema.systemAlerts).where(inArray(schema.systemAlerts.organizationId, ids));
    expect(new Set(alerts.map((a) => a.type))).toEqual(new Set(["refund_request", "refund_uncertain", "refund_stuck"]));
    for (const id of ids) expect(alerts.filter((a) => a.organizationId === id).length, `org ${id}`).toBeGreaterThan(0);
    const questions = vi.mocked(askFounder).mock.calls.map(([q]) => q.questionBody).filter((q) => ids.some((id) => q.includes(`#${id}`)));
    expect(questions).toHaveLength(4); // three overdue, one unknown
    for (const said of [...alerts.map((a) => a.message), ...questions]) expect(said).toContain('under "Refund requests" on the Decisions page');
    for (const said of [...alerts.map((a) => `${a.title} ${a.message}`), ...questions]) expect(said).not.toMatch(/\bbrake\b|predicate|\b[BE][1-8]\b|\/api\//i);
  });
});
