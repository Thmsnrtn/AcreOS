/**
 * Two things happening to one Stripe connection at once, and a connection
 * Stripe has ended. The routes Settings calls, a real database, Stripe in memory.
 *
 * Before: a new account made while the lender reconnected their old one in
 * another tab silently replaced it. A status refresh that overlapped a
 * disconnect put the connection back. And an account Stripe says is gone read
 * as "Not connected", with no way to disconnect it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import type Stripe from "stripe";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { FakeConnectStripe } from "../helpers/fakeConnectStripe";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("stripeConnectionTiming.realdb.test.ts");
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
    (req as unknown as { user: unknown }).user = { id, email: `${id}@timing.test` };
    next();
  },
}));

const DUE = { requirements: { currently_due: ["external_account"] } };
const NOTHING_DUE = { requirements: { currently_due: [] } };

describe.runIf(realDbAvailable)("one Stripe connection, two things at once (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 180_000 });
  const tag = `sct${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  let stripe: FakeConnectStripe;
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let d: typeof import("drizzle-orm");
  let storage: typeof import("../../server/storage").storage;
  let service: typeof import("../../server/services/stripeConnect").stripeConnectService;
  let sweep: typeof import("../../server/services/connectOnboardingStalls").runOnboardingStallSweep;
  const orgs: number[] = [];
  let n = 0;
  let me = { id: 0, owner: "" };
  let OLD = "";
  let OTHER = "";

  const post = (path: string, body: object = {}, user = me.owner) => request(app).post(`/api/stripe/connect/${path}`).set("x-test-user", user).send(body);
  const status = async () => (await request(app).get("/api/stripe/connect/status").set("x-test-user", me.owner)).body;
  const former = async () => (await request(app).get("/api/stripe/connect/former").set("x-test-user", me.owner)).body.accounts as Array<{ id: number; state: string; last4: string }>;
  const mine = () =>
    d.and(d.eq(schema.organizationIntegrations.organizationId, me.id), d.eq(schema.organizationIntegrations.provider, "stripe_connect"));
  const connections = () => db.select().from(schema.organizationIntegrations).where(mine());
  const connectedTo = async () => (await connections()).map((r) => r.credentials?.stripeConnectAccountId ?? null);
  const settings = async () => (await connections())[0]?.settings;

  /** Run `during` once, after Stripe was asked about `account` and before it answers. */
  const whileAsking = (account: string, during: () => Promise<unknown>) => {
    const ask = stripe.accounts.retrieve;
    let ran = false;
    stripe.accounts.retrieve = async (id: string) => {
      const answer = await ask(id);
      if (id === account && !ran) {
        ran = true;
        await during();
      }
      return answer;
    };
    return () => expect(ran, "Stripe was never asked").toBe(true);
  };
  /** Holds the connection's row in an unsaved change until `save()`. */
  const holding = async (change: (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => Promise<unknown>) => {
    let save = () => {};
    const maySave = new Promise<void>((resolve) => (save = resolve));
    let held = () => {};
    const isHeld = new Promise<void>((resolve) => (held = resolve));
    const done = db.transaction(async (tx) => {
      await change(tx);
      held();
      await maySave;
    });
    await isHeld;
    return async () => {
      save();
      await done;
    };
  };
  const early = (p: Promise<unknown>) => Promise.race([p, new Promise((resolve) => setTimeout(() => resolve("waiting"), 1500))]);

  const REFRESHES = {
    "the Refresh button": () => post("refresh"),
    "Stripe's account.updated event": () => service.handleWebhookEvent({ id: `evt_${++n}`, type: "account.updated", data: { object: { id: OLD } } } as unknown as Stripe.Event),
    // Reads every organization's connection. Only ours has requirements here, so no other is written.
    "the daily check": () => sweep(),
  };
  const EVERY_REFRESH = Object.keys(REFRESHES) as Array<keyof typeof REFRESHES>;

  beforeAll(async () => {
    const express = (await import("express")).default;
    d = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    ({ stripeConnectService: service } = await import("../../server/services/stripeConnect"));
    ({ runOnboardingStallSweep: sweep } = await import("../../server/services/connectOnboardingStalls"));
    app = express();
    app.use(express.json());
    (await import("../../server/routes-billing")).registerBillingRoutes(app);
  });

  beforeEach(async () => {
    stripe = new FakeConnectStripe();
    seam.stripe = stripe;
    const owner = `${tag}-${++n}`;
    const [org] = await db.insert(schema.organizations).values({ name: `Lender ${owner}`, slug: owner, ownerId: owner, timezone: "UTC" }).returning();
    await db.insert(schema.teamMembers).values({ organizationId: org.id, userId: owner, role: "owner", isActive: true });
    orgs.push(org.id);
    me = { id: org.id, owner };
    OLD = `acct_${tag}${n}wxyz`;
    OTHER = `acct_${tag}${n}other`;
    stripe.accountSays.set(OLD, DUE);
    expect(await storage.connectNewStripeAccount(me.id, OLD)).toBe(true);
  });

  afterAll(async () => {
    // audit_log is hash-chained and stays; its organization then stays as an empty shell.
    await deleteOrgRows(db, orgs).catch(() => undefined);
  });

  describe("connecting a different account while the old one is reconnected", () => {
    /** The other tab: the old account is back before Stripe has answered this one. */
    const reconnectMeanwhile = async () => {
      await post("disconnect");
      const [{ id }] = await former();
      const make = stripe.accounts.create;
      let reconnected = 0;
      stripe.accounts.create = async (params, options) => {
        const made = await make(params, options);
        reconnected = (await post("reconnect", { formerAccount: id })).status;
        stripe.accounts.create = make;
        return made;
      };
      const late = await post("link", { differentAccount: true });
      expect(reconnected).toBe(200);
      return late;
    };

    it("the reconnected one stays, and the late request is refused and told why", async () => {
      const late = await reconnectMeanwhile();
      expect([late.status, late.body.details]).toEqual([409, { reason: "other_account_connected" }]);
      expect(late.body.message).toContain("Another Stripe account was connected here");
      expect(await connectedTo()).toEqual([OLD]);
      expect(await former()).toEqual([]);
      expect(stripe.onboarding.filter((a) => a !== OLD)).toEqual([]);
      const said = (await storage.getAuditLogs(me.id, { entityType: "stripe_connect_account" })).map((r) => r.action);
      expect(said).not.toContain("create");
    });

    it("the account made and not kept is the one they get when they do switch", async () => {
      await reconnectMeanwhile();
      expect(stripe.accountsMade).toHaveLength(1);
      await post("disconnect");
      const again = await post("link", { differentAccount: true });
      expect([again.status, again.body.accountId]).toEqual([200, stripe.accountsMade[0].id]);
      expect(stripe.accountsMade).toHaveLength(1);
      expect(await connectedTo()).toEqual([stripe.accountsMade[0].id]);
    });

    it("so it is when the reconnect finished before Stripe was even asked for a new one", async () => {
      await post("disconnect");
      await post("reconnect", { formerAccount: (await former())[0].id });
      const make = () => service.createConnectedAccount(me.id, "lender@example.test", "Lender");
      await expect(make()).rejects.toThrow("Another Stripe account was connected here");
      expect(await connectedTo()).toEqual([OLD]);
      await post("disconnect");
      expect((await make()).accountId).toBe(stripe.accountsMade[0].id);
      expect(stripe.accountsMade).toHaveLength(1);
    });

    it("waits for a connection still being saved, and then leaves it alone", async () => {
      await storage.deleteOrganizationIntegration(me.id, "stripe_connect");
      const save = await holding(async (tx) => {
        await tx.execute(d.sql`SELECT pg_advisory_xact_lock(hashtext(${`stripe_connect_org:${me.id}`}))`);
        await tx.insert(schema.organizationIntegrations).values({ organizationId: me.id, provider: "stripe_connect", credentials: { stripeConnectAccountId: OLD } });
      });
      const late = storage.connectNewStripeAccount(me.id, OTHER);
      expect(await early(late)).toBe("waiting");
      await save();
      expect(await late).toBe(false);
      expect(await connectedTo()).toEqual([OLD]);
    });
  });

  it("a first connect, a double click on it, and a later click all give the one account", async () => {
    await db.delete(schema.organizationIntegrations).where(d.eq(schema.organizationIntegrations.organizationId, me.id));
    // Both are past the check for a connection before either is saved.
    const make = stripe.accounts.create;
    let arrived = 0;
    stripe.accounts.create = async (params, options) => {
      arrived += 1;
      await vi.waitFor(() => expect(arrived).toBe(2), 20_000);
      return make(params, options);
    };
    const both = await Promise.all([post("link"), post("link")]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(stripe.accountsMade).toHaveLength(1);
    expect(both.map((r) => r.body.accountId)).toEqual([stripe.accountsMade[0].id, stripe.accountsMade[0].id]);
    expect(await connectedTo()).toEqual([stripe.accountsMade[0].id]);
    expect((await post("link")).body).toMatchObject({ accountId: stripe.accountsMade[0].id, isExisting: true });
  });

  it.each(["connect", "reconnect"] as const)("a row left with no account in it doesn't stop them: %s", async (which) => {
    await post("disconnect");
    const [{ id }] = await former();
    // What the daily check used to leave behind after a disconnect.
    await db.insert(schema.organizationIntegrations).values({ organizationId: me.id, provider: "stripe_connect", settings: { stripeConnectStallFirstSeenAt: "2026-01-01T00:00:00.000Z" } });
    const res = which === "connect" ? await post("link", { differentAccount: true }) : await post("reconnect", { formerAccount: id });
    expect(res.status).toBe(200);
    expect(await connectedTo()).toEqual([which === "connect" ? stripe.accountsMade[0].id : OLD]);
    expect((await settings())?.stripeConnectStallFirstSeenAt).not.toBe("2026-01-01T00:00:00.000Z");
  });

  describe("reading the account's status while the connection changes", () => {
    it.each(EVERY_REFRESH)("a disconnect stays disconnected: %s", async (which) => {
      const asked = whileAsking(OLD, () => post("disconnect"));
      await REFRESHES[which]();
      asked();
      expect(await connections()).toEqual([]);
      expect((await status()).isConnected).toBe(false);
      expect((await former()).map((a) => a.last4)).toEqual(["wxyz"]);
    });

    it.each(EVERY_REFRESH)("another account connected meanwhile is not touched: %s", async (which) => {
      let before: unknown;
      const asked = whileAsking(OLD, async () => {
        await storage.deleteOrganizationIntegration(me.id, "stripe_connect");
        await storage.connectNewStripeAccount(me.id, OTHER);
        before = await connections();
      });
      await REFRESHES[which]();
      asked();
      expect(await connectedTo()).toEqual([OTHER]);
      expect(await connections()).toEqual(before);
    });

    it.each([
      ["removed", async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => tx.delete(schema.organizationIntegrations).where(mine()), []],
      ["changed to another account", async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => tx.update(schema.organizationIntegrations).set({ credentials: { stripeConnectAccountId: "acct_replacement" } }).where(mine()), ["acct_replacement"]],
    ] as const)("waits for a connection being %s, and then saves nothing", async (_name, change, left) => {
      const save = await holding(change);
      const late = storage.updateStripeConnection(me.id, OLD, (s) => ({ settings: { ...s, stripeConnectChargesEnabled: true } }));
      expect(await early(late)).toBe("waiting");
      await save();
      expect(await late).toBe(false);
      expect(await connectedTo()).toEqual(left);
      expect((await settings())?.stripeConnectChargesEnabled).toBeUndefined();
    });

    it("an ordinary refresh saves what Stripe says, and only on this organization's connection", async () => {
      expect((await post("refresh")).body).toMatchObject({ isConnected: true, chargesEnabled: true, requirements: { currentlyDue: ["external_account"] } });
      const [row] = await connections();
      expect(row).toMatchObject({ validationError: "Pending requirements: external_account", credentials: { stripeConnectAccountId: OLD }, isEnabled: true });
      expect(row.settings).toMatchObject({ stripeConnectChargesEnabled: true, stripeConnectOnboardingComplete: true, stripeConnectStallRequirements: ["external_account"] });
      await post("refresh");
      expect((await settings())?.stripeConnectStallFirstSeenAt, "stuck since it was first seen, not since the last look").toBe(row.settings?.stripeConnectStallFirstSeenAt);
      stripe.accountSays.set(OLD, NOTHING_DUE);
      await post("refresh");
      expect(await settings()).not.toHaveProperty("stripeConnectStallRequirements");
      expect(await storage.updateStripeConnection(me.id + 1_000_000, OLD, () => ({ settings: {} }))).toBe(false);
    });

    it("the daily check adds its own notes to the settings as they are by then", async () => {
      const asked = whileAsking(OLD, () =>
        storage.updateStripeConnection(me.id, OLD, (s) => ({ settings: { ...s, stripeConnectChargesEnabled: true, stripeConnectOnboardingComplete: true } })),
      );
      await sweep();
      asked();
      expect(await settings()).toMatchObject({ stripeConnectChargesEnabled: true, stripeConnectOnboardingComplete: true, stripeConnectStallRequirements: ["external_account"] });
    });
  });

  describe("when Stripe won't talk about the connected account", () => {
    it("gone: says so, and Disconnect works even though Stripe refuses every call for it", async () => {
      const [note] = await db.insert(schema.notes).values({
        organizationId: me.id, originalPrincipal: "20000.00", currentBalance: "10000.00", interestRate: "6.00", termMonths: 60, monthlyPayment: "500.00",
        startDate: new Date("2026-01-01T00:00:00Z"), firstPaymentDate: new Date("2026-02-01T00:00:00Z"), nextPaymentDate: new Date("2099-02-01T00:00:00Z"),
        status: "active", atrExemptionCode: "legacy", paymentLinkId: "plink_out",
      }).returning();
      stripe.links.set("plink_out", { id: "plink_out", active: true, metadata: {} });
      stripe.accountSays.set(OLD, "gone");
      expect(await status()).toEqual({ isConnected: false, chargesEnabled: false, payoutsEnabled: false, detailsSubmitted: false, accountId: OLD, problem: "gone" });
      const off = await post("disconnect");
      // The links are on an account we can't reach, and that is said rather than claimed off.
      expect([off.status, off.body]).toEqual([200, { success: true, paymentLinksStillOn: 1, paymentLinksChecked: false }]);
      expect((await db.select().from(schema.notes).where(d.eq(schema.notes.id, note.id)))[0].paymentLinkId).toBe("plink_out");
      expect(await connections()).toEqual([]);
      expect(await status()).toEqual({ isConnected: false, chargesEnabled: false, payoutsEnabled: false, detailsSubmitted: false });
      expect((await former()).map((a) => a.state)).toEqual(["gone"]);
      expect((await post("link", { differentAccount: true })).status).toBe(200);
      expect(await connectedTo()).toEqual([stripe.accountsMade[0].id]);
    });

    it("no answer: still connected, and a refresh changes nothing we knew", async () => {
      await post("refresh");
      const before = await connections();
      expect(before[0].settings).toMatchObject({ stripeConnectChargesEnabled: true });
      stripe.accountSays.set(OLD, "down");
      expect(await status()).toMatchObject({ isConnected: false, accountId: OLD, problem: "unknown" });
      expect((await post("refresh")).body).toMatchObject({ problem: "unknown" });
      expect(await connections()).toEqual(before);
    });

    it("gone, and then refreshed: we stop saying it can take payments", async () => {
      await post("refresh");
      stripe.accountSays.set(OLD, "gone");
      expect((await post("refresh")).body).toMatchObject({ problem: "gone" });
      expect(await settings()).toMatchObject({ stripeConnectChargesEnabled: false, stripeConnectPayoutsEnabled: false });
      expect(await connectedTo()).toEqual([OLD]);
    });
  });
});
