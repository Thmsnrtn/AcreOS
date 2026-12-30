/**
 * Connecting Stripe again after disconnecting it, through the routes Settings
 * calls, on a real database, with Stripe kept in memory.
 *
 * Before: "Connect Stripe" after a disconnect always made a new Stripe account,
 * so every borrower's autopay authorization and past payment stayed on the old
 * one. And the second time the same account was disconnected, nobody was told
 * autopay had stopped.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { FakeConnectStripe } from "../helpers/fakeConnectStripe";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("stripeReconnect.realdb.test.ts");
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
  isAuthenticated: (req: Request, _res: Response, next: NextFunction) => {
    const id = req.header("x-test-user");
    (req as unknown as { user: unknown }).user = { id, email: `${id}@reconnect.test` };
    next();
  },
}));

const DAY = 24 * 60 * 60 * 1000;
const STOPPED = "autopay_stopped_stripe_disconnected";

describe.runIf(realDbAvailable)("connecting Stripe again (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });
  const tag = `src${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let stripe: FakeConnectStripe;
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let ach: typeof import("../../shared/schema/ach-autopay");
  let d: typeof import("drizzle-orm");
  let storage: typeof import("../../server/storage").storage;
  let notices: typeof import("../../server/services/lenderStripeNotices");
  const orgs: number[] = [];
  let n = 0;
  /** This test's lender, and the account they had. */
  let me = { id: 0, owner: "" };
  let OLD = "";

  const makeOrg = async () => {
    const owner = `${tag}-${++n}`;
    const [org] = await db.insert(schema.organizations).values({ name: `Lender ${owner}`, slug: owner, ownerId: owner, timezone: "UTC" }).returning();
    await db.insert(schema.teamMembers).values({ organizationId: org.id, userId: owner, role: "owner", isActive: true });
    orgs.push(org.id);
    return { id: org.id, owner };
  };
  const post = (path: string, body: object = {}, user = me.owner) => request(app).post(`/api/stripe/connect/${path}`).set("x-test-user", user).send(body);
  const get = (path: string, user = me.owner) => request(app).get(`/api/stripe/connect/${path}`).set("x-test-user", user);
  const former = async (user = me.owner) => (await get("former", user)).body.accounts as Array<Record<string, unknown> & { id: number }>;
  const connectedTo = async (org = me.id) => (await storage.getOrganizationIntegration(org, "stripe_connect"))?.credentials?.stripeConnectAccountId ?? null;
  const connect = (accountId: string, org = me.id) =>
    storage.upsertOrganizationIntegration({ organizationId: org, provider: "stripe_connect", isEnabled: true, credentials: { stripeConnectAccountId: accountId } });
  const connections = () =>
    db.select().from(schema.organizationIntegrations).where(d.and(d.eq(schema.organizationIntegrations.organizationId, me.id), d.eq(schema.organizationIntegrations.provider, "stripe_connect")));
  const told = () =>
    db.select().from(schema.systemAlerts).where(d.and(d.eq(schema.systemAlerts.organizationId, me.id), d.eq(schema.systemAlerts.type, STOPPED))).orderBy(schema.systemAlerts.id);

  /** An open note whose borrower authorized `accountId`. */
  const autopayNote = async (accountId: string, over: Partial<typeof schema.notes.$inferInsert> = {}, status: "active" | "revoked" = "active") => {
    const next = new Date(Date.now() + 10 * DAY);
    const [note] = await db.insert(schema.notes).values({
      organizationId: me.id, originalPrincipal: "20000.00", currentBalance: "10000.00", interestRate: "6.00", termMonths: 60, monthlyPayment: "500.00",
      startDate: new Date(Date.now() - 400 * DAY), firstPaymentDate: new Date(Date.now() - 370 * DAY), nextPaymentDate: next, status: "active",
      atrExemptionCode: "legacy", autoPayEnabled: true, ...over,
    }).returning();
    await db.insert(ach.achMandates).values({
      organizationId: me.id, noteId: note.id, status, processorAccountId: accountId, processorCustomerId: "cus_1", processorPaymentMethodId: "pm_1",
      authorizationText: "I authorize", authorizationTextVersion: "2026-07-29.v1", agreedAt: new Date(), agreedByEmail: "bo@example.test",
      maxAmountCents: 60_000, scheduleDescription: "monthly",
    });
    return note.id;
  };

  beforeAll(async () => {
    const express = (await import("express")).default;
    d = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ach = await import("../../shared/schema/ach-autopay");
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    notices = await import("../../server/services/lenderStripeNotices");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-billing")).registerBillingRoutes(app);
  });

  beforeEach(async () => {
    stripe = new FakeConnectStripe();
    seam.stripe = stripe;
    me = await makeOrg();
    OLD = `acct_${tag}${n}wxyz`;
    await connect(OLD);
  });

  afterAll(async () => {
    // audit_log is hash-chained and stays; its organization then stays as an empty shell.
    await deleteOrgRows(db, orgs).catch(() => undefined);
  });

  it("offers the account they had, by the name Stripe gives it, and connects that same one", async () => {
    stripe.accountSays.set(OLD, { settings: { dashboard: { display_name: "Mesa Land Notes" } }, business_profile: { name: "Mesa" } });
    await autopayNote(OLD);
    expect(await former(), "nothing to offer while connected").toEqual([]);
    expect((await post("disconnect")).status).toBe(200);

    const [offer, ...more] = await former();
    expect(more).toEqual([]);
    expect(offer).toEqual({
      id: expect.any(Number), name: "Mesa Land Notes", last4: "wxyz", state: "available", needsInformation: false, autopay: { on: 1, dueNow: 0, staysOff: 0 },
    });
    const res = await post("reconnect", { formerAccount: offer.id });
    expect([res.status, res.body]).toEqual([200, { last4: "wxyz", autopay: { on: 1, dueNow: 0, staysOff: 0 }, needsInformation: false, onboardingUrl: null }]);
    expect(await connectedTo()).toBe(OLD);
    expect((await get("status")).body).toMatchObject({ isConnected: true, accountId: OLD, chargesEnabled: true });
    expect((await storage.getOrganizationIntegration(me.id, "stripe_connect"))?.settings).toMatchObject({ stripeConnectOnboardingComplete: true, stripeConnectChargesEnabled: true });
    expect(await former()).toEqual([]);
    // Stripe's events find this organization by the account again.
    expect((await storage.findOrganizationIntegrationByCredential("stripe_connect", "stripeConnectAccountId", OLD))?.organizationId).toBe(me.id);
    expect(stripe.accountsMade).toEqual([]);
    expect(stripe.onboarding).toEqual([]);
    const logged = (await storage.getAuditLogs(me.id, { entityType: "stripe_connect_account" })).filter((r) => (r.changes as { fields?: string[] } | null)?.fields?.includes("reconnected"));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ userId: me.owner, metadata: { stripeAccountId: OLD, notesOnAutopay: 1 } });
  });

  it("a second click changes nothing, and two at once leave one connection", async () => {
    await post("disconnect");
    const [{ id }] = await former();
    const both = await Promise.all([post("reconnect", { formerAccount: id }), post("reconnect", { formerAccount: id })]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect((await post("reconnect", { formerAccount: id })).status).toBe(200);
    expect(await connections()).toHaveLength(1);
    const logged = (await storage.getAuditLogs(me.id, { entityType: "stripe_connect_account" })).filter((r) => (r.changes as { fields?: string[] } | null)?.fields?.includes("reconnected"));
    expect(logged).toHaveLength(1);
  });

  it("when Stripe still needs information, its page opens for that same account, and the connection stands if it can't", async () => {
    stripe.accountSays.set(OLD, { requirements: { currently_due: ["external_account"] } });
    await post("disconnect");
    const [offer] = await former();
    expect(offer).toMatchObject({ state: "available", needsInformation: true });
    const res = await post("reconnect", { formerAccount: offer.id });
    expect(res.body).toMatchObject({ needsInformation: true, onboardingUrl: `https://connect.example/${OLD}` });
    expect(stripe.onboarding).toEqual([OLD]);

    await post("disconnect");
    stripe.accountLinks.create = async () => {
      throw new Error("not now");
    };
    const again = await post("reconnect", { formerAccount: offer.id });
    expect([again.status, again.body.needsInformation, again.body.onboardingUrl]).toEqual([200, true, null]);
    expect(await connectedTo()).toBe(OLD);
  });

  it("an account Stripe says is gone is refused with a reason, and a different one can be connected", async () => {
    await post("disconnect");
    const [{ id }] = await former();
    stripe.accountSays.set(OLD, "gone");
    expect((await former())[0]).toMatchObject({ id, state: "gone", name: null });
    const res = await post("reconnect", { formerAccount: id });
    expect([res.status, res.body.details]).toEqual([409, { reason: "gone" }]);
    expect(res.body.message).toContain("no longer exists");
    expect(await connectedTo()).toBeNull();

    const made = await post("link", { differentAccount: true });
    expect(made.status).toBe(200);
    expect(await connectedTo()).toBe(stripe.accountsMade[0].id);
    expect(made.body.accountId).not.toBe(OLD);
  });

  it("Stripe not answering is not the account being gone: nothing changes, and it stays on offer", async () => {
    await post("disconnect");
    stripe.accountSays.set(OLD, "down");
    const [offer] = await former();
    expect(offer).toMatchObject({ state: "unknown", name: null });
    const res = await post("reconnect", { formerAccount: offer.id });
    expect(res.status).toBe(503);
    expect(res.body.message).toContain("nothing was changed");
    expect(await connectedTo()).toBeNull();
  });

  it("another organization's record is not found, whoever's account it names", async () => {
    await post("disconnect");
    const [{ id }] = await former();
    const other = await makeOrg();
    expect(await former(other.owner)).toEqual([]);
    const res = await post("reconnect", { formerAccount: id }, other.owner);
    expect(res.status).toBe(404);
    expect(await connectedTo(other.id)).toBeNull();
    expect(stripe.accountsLookedUp.filter((a) => a !== OLD)).toEqual([]);
  });

  it("an account id from the browser is never taken", async () => {
    await post("disconnect");
    const [{ id }] = await former();
    const wanted = `acct_${tag}_wanted`;
    for (const body of [{}, { formerAccount: OLD }, { formerAccount: String(id) }, { accountId: wanted }, { formerAccount: id, accountId: wanted }, { formerAccount: id, stripeConnectAccountId: wanted }]) {
      expect((await post("reconnect", body)).status, JSON.stringify(body)).toBe(422);
    }
    // Any other row of theirs is not a former account.
    const [row] = await db.insert(schema.organizationIntegrations).values({ organizationId: me.id, provider: "webhooks", credentials: { stripeConnectAccountId: wanted } }).returning();
    expect((await post("reconnect", { formerAccount: row.id })).status).toBe(404);
    expect(await connectedTo()).toBeNull();
    expect(stripe.accountsLookedUp).not.toContain(wanted);
    expect((await former())[0]).not.toHaveProperty("accountId");
  });

  it("an account another organization has now is refused and explained, even if they connect it at the last moment", async () => {
    await post("disconnect");
    const [{ id }] = await former();
    const other = await makeOrg();
    // Taken while Stripe was being asked.
    const ask = stripe.accounts.retrieve;
    stripe.accounts.retrieve = async (accountId: string) => {
      await connect(OLD, other.id);
      return ask(accountId);
    };
    const late = await post("reconnect", { formerAccount: id });
    expect([late.status, late.body.details]).toEqual([409, { reason: "connected_elsewhere" }]);
    stripe.accounts.retrieve = ask;

    stripe.accountsLookedUp = [];
    expect((await former())[0]).toMatchObject({ state: "connected_elsewhere", name: null });
    const res = await post("reconnect", { formerAccount: id });
    expect([res.status, res.body.details]).toEqual([409, { reason: "connected_elsewhere" }]);
    expect(res.body.message).toContain("another organization");
    expect(stripe.accountsLookedUp).toEqual([]);
    expect([await connectedTo(), await connectedTo(other.id)]).toEqual([null, OLD]);
  });

  it("two organizations that both had it: only one gets it back", async () => {
    await post("disconnect");
    const other = await makeOrg();
    await connect(OLD, other.id);
    await post("disconnect", {}, other.owner);
    const [mine] = await former();
    const [theirs] = await former(other.owner);
    const both = await Promise.all([post("reconnect", { formerAccount: mine.id }), post("reconnect", { formerAccount: theirs.id }, other.owner)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect([await connectedTo(), await connectedTo(other.id)].filter(Boolean)).toEqual([OLD]);
  });

  it("a different account is made only when they ask for one, and the old one is refused while it is connected", async () => {
    await post("disconnect");
    const [{ id }] = await former();
    // A page opened before the disconnect still shows the plain button.
    const stale = await post("link");
    expect([stale.status, stale.body.details]).toEqual([409, { reason: "had_an_account_before" }]);
    expect(stripe.accountsMade).toEqual([]);

    const two = await Promise.all([post("link", { differentAccount: true }), post("link", { differentAccount: true })]);
    expect(two.map((r) => r.status)).toEqual([200, 200]);
    expect(stripe.accountsMade).toHaveLength(1);
    const NEW = stripe.accountsMade[0].id;
    expect((await connections()).map((r) => r.credentials?.stripeConnectAccountId)).toEqual([NEW]);
    const refused = await post("reconnect", { formerAccount: id });
    expect([refused.status, refused.body.details]).toEqual([409, { reason: "other_account_connected" }]);

    // Both are offered after that, the last one first.
    await post("disconnect");
    expect((await former()).map((a) => a.last4)).toEqual([NEW.slice(-4), "wxyz"]);
    // Both pressed at once, from two tabs: one is connected, the other refused.
    const race = await Promise.all((await former()).map((a) => post("reconnect", { formerAccount: a.id })));
    expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await connections()).toHaveLength(1);
    await post("disconnect");
    await post("link", { differentAccount: true });
    expect(stripe.accountsMade).toHaveLength(2);
  });

  it("a second click that gets through after the first one saved is given the same account", async () => {
    await post("disconnect");
    const { stripeConnectService } = await import("../../server/services/stripeConnect");
    const first = await stripeConnectService.createConnectedAccount(me.id, "lender@example.test", "Lender");
    const second = await stripeConnectService.createConnectedAccount(me.id, "lender@example.test", "Lender");
    expect(second.accountId).toBe(first.accountId);
    expect(stripe.accountsMade).toHaveLength(1);
  });

  it.each(["reconnect", "connect"] as const)("a %s that starts while another connection is being saved waits for it, and leaves one", async (which) => {
    await post("disconnect");
    const [{ id }] = await former();
    const FIRST = `acct_${tag}${n}_first`;
    let save = () => {};
    const mayFinish = new Promise<void>((resolve) => (save = resolve));
    let holding = () => {};
    const isHolding = new Promise<void>((resolve) => (holding = resolve));
    // The other click, stopped between writing its row and saving it: nobody else can see the row yet.
    const first = db.transaction(async (tx) => {
      await tx.execute(d.sql`SELECT pg_advisory_xact_lock(hashtext(${`stripe_connect_org:${me.id}`}))`);
      await tx.insert(schema.organizationIntegrations).values({ organizationId: me.id, provider: "stripe_connect", credentials: { stripeConnectAccountId: FIRST } });
      holding();
      await mayFinish;
    });
    await isHolding;
    const second = which === "reconnect" ? storage.reconnectFormerStripeAccount(me.id, id) : connect(OLD).then(() => "connected");
    const early = await Promise.race([second, new Promise((resolve) => setTimeout(() => resolve("waiting"), 1500))]);
    save();
    await first;
    expect([early, await second]).toEqual(["waiting", which === "reconnect" ? "other_account_connected" : "connected"]);
    expect(await connections()).toHaveLength(1);
  });

  it("a first connection is not asked anything", async () => {
    me = await makeOrg();
    expect(await former()).toEqual([]);
    expect((await post("link")).status).toBe(200);
    expect(await connectedTo()).toBe(stripe.accountsMade[0].id);
  });

  it("someone who can't manage billing can neither see nor reconnect it", async () => {
    await post("disconnect");
    const [{ id }] = await former();
    const helper = `${tag}-helper-${n}`;
    await db.insert(schema.teamMembers).values({ organizationId: me.id, userId: helper, role: "member", isActive: true });
    expect((await get("former", helper)).status).toBe(403);
    expect((await post("reconnect", { formerAccount: id }, helper)).status).toBe(403);
    expect(await connectedTo()).toBeNull();
  });

  it("says which notes autopay runs on again, which it doesn't, and which have a payment due", async () => {
    const OTHER = `acct_${tag}${n}_other`;
    await autopayNote(OLD);
    await autopayNote(OLD, { nextPaymentDate: new Date(Date.now() - 3 * DAY) });
    await autopayNote(OTHER);
    // Not on autopay: the borrower withdrew, switched it off, or the note is over.
    await autopayNote(OLD, {}, "revoked");
    await autopayNote(OLD, { autoPayEnabled: false });
    await autopayNote(OLD, { status: "paid_off" });
    await autopayNote(OLD, { deletedAt: new Date() });
    await post("disconnect");
    const autopay = { on: 2, dueNow: 1, staysOff: 1 };
    const [offer] = await former();
    expect(offer.autopay).toEqual(autopay);
    expect((await post("reconnect", { formerAccount: offer.id })).body.autopay).toEqual(autopay);
  });

  it("a payment link the disconnect turned off stays off", async () => {
    stripe.links.set("plink_out", { id: "plink_out", active: true, metadata: {} });
    const id = await autopayNote(OLD, { paymentLinkId: "plink_out" });
    await post("disconnect");
    const [offer] = await former();
    await post("reconnect", { formerAccount: offer.id });
    expect(stripe.payable()).toEqual([]);
    expect((await db.select().from(schema.notes).where(d.eq(schema.notes.id, id)))[0].paymentLinkId).toBeNull();
  });

  it("the same account disconnected twice, minutes apart, is told twice; the first notice closes when it is reconnected", async () => {
    const id = await autopayNote(OLD);
    await post("disconnect");
    await notices.tellLenderAutopayStopped(me.id, OLD);
    expect((await told()).map((a) => a.status)).toEqual(["new"]);
    expect((await told())[0].message).toContain("reconnect the same Stripe account");

    const [offer] = await former();
    await post("reconnect", { formerAccount: offer.id });
    expect((await told()).map((a) => a.status)).toEqual(["resolved"]);
    // The hourly job, still holding what it read before the reconnect.
    await notices.tellLenderAutopayStopped(me.id, OLD);
    expect(await told()).toHaveLength(1);

    await post("disconnect");
    await notices.tellLenderAutopayStopped(me.id, OLD);
    const alerts = await told();
    expect(alerts.map((a) => a.status)).toEqual(["resolved", "new"]);
    expect(alerts[1].message).toContain(`note #${id}`);
  });

  it("nobody is told autopay stopped on an account that is connected again by then", async () => {
    await autopayNote(OLD);
    await storage.deleteOrganizationIntegration(me.id, "stripe_connect");
    const [offer] = await former();
    await post("reconnect", { formerAccount: offer.id });
    await notices.tellLenderAutopayStopped(me.id, OLD);
    expect(await told()).toEqual([]);
  });

  it("an alert from before this shipped still counts as told", async () => {
    await autopayNote(OLD);
    await storage.deleteOrganizationIntegration(me.id, "stripe_connect");
    await db.insert(schema.systemAlerts).values({ type: STOPPED, title: "Autopay stopped on 1 note", message: "m", organizationId: me.id, metadata: { dedupeKey: `${me.id}:${OLD}`, accountId: OLD } });
    await notices.tellLenderAutopayStopped(me.id, OLD);
    expect(await told()).toHaveLength(1);
  });
});
