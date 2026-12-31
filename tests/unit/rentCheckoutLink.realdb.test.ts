/**
 * "Get link" on the Rent Roll, through its routes, on a real database, with
 * Stripe kept in memory (tests/helpers/fakeConnectStripe).
 *
 * Before: every click made another page for the whole balance and forgot the
 * one before, so two tenants on one lease could each pay all of it; and after
 * paying, the tenant was sent to the landlord's own page, behind a sign-in.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import type Stripe from "stripe";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { FakeConnectStripe } from "../helpers/fakeConnectStripe";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("rentCheckoutLink.realdb.test.ts");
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
  isAuthenticated: (req: Request & { user?: unknown }, res: Response, next: NextFunction) => {
    const id = req.header("x-test-user");
    if (!id) return res.status(401).json({ error: "unauthorized" });
    (req as unknown as { user: unknown }).user = { id, email: `${id}@rent-links.test` };
    next();
  },
}));

describe.runIf(realDbAvailable)("a rent payment link", () => {
  const tag = `rcl${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const ownerId = `${tag}-owner`;
  const account = `acct_${tag}`;
  const landlord = `Cedar & "Oak" <Rentals> ${tag}`;
  let stripe: FakeConnectStripe;
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let service: typeof import("../../server/services/stripeConnect").stripeConnectService;
  let orgId = 0;
  let propertyId = 0;
  let n = 0;

  const makeLease = async () => {
    const [lease] = await db
      .insert(schema.rentalLeases)
      .values({ organizationId: orgId, propertyId, startDate: "2026-01-01", monthlyRentCents: 100_000, state: "MA", status: "active" } as never)
      .returning();
    await db.insert(schema.rentCharges).values({ organizationId: orgId, leaseId: lease.id, chargedForMonth: "2026-01-01", dueDate: "2026-01-01", amountCents: 100_000, balanceCents: 100_000 } as never);
    return lease.id;
  };
  const as = (r: request.Test) => r.set("x-test-user", ownerId);
  const getLink = (id: string, body = {}) => as(request(app).post(`/api/leases/${id}/rent-checkout`)).send(body);
  const record = (id: string, amountCents: number) =>
    as(request(app).post(`/api/leases/${id}/payments`)).set("Idempotency-Key", `${tag}-${++n}`).send({ amountCents, receivedAt: "2026-01-05", method: "check", payorType: "tenant" });
  const held = async (id: string) => (await db.select().from(schema.rentalLeases).where(orm.eq(schema.rentalLeases.id, id)))[0].rentCheckoutSessionId;
  const paid = async (id: string) => (await db.select().from(schema.rentPayments).where(orm.eq(schema.rentPayments.leaseId, id))).map((p) => p.amountCents);
  const completed = (sessionId: string) =>
    service.handleWebhookEvent({ id: `evt_${++n}`, type: "checkout.session.completed", account, data: { object: stripe.sessions.get(sessionId) } } as unknown as Stripe.Event);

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
    (await import("../../server/routes-rent-ledger")).registerRentLedgerRoutes(app);
    const [org] = await db.insert(schema.organizations).values({ name: landlord, slug: `${tag}-org`, ownerId } as never).returning();
    orgId = org.id;
    await db.insert(schema.teamMembers).values({ organizationId: orgId, userId: ownerId, role: "owner", isActive: true } as never);
    await db.insert(schema.organizationIntegrations).values({ organizationId: orgId, provider: "stripe_connect", isEnabled: true, credentials: { stripeConnectAccountId: account } } as never);
    const [property] = await db.insert(schema.properties).values({ organizationId: orgId, apn: tag, county: "X", state: "MA", sizeAcres: "1" } as never).returning();
    propertyId = property.id;
  }, 180_000);

  beforeEach(() => {
    stripe = new FakeConnectStripe();
    seam.stripe = stripe;
  });

  afterAll(async () => {
    if (orgId) await deleteOrgRows(db, [orgId]).catch(() => undefined);
  }, 180_000);

  it("two clicks give the same page, so two tenants cannot each pay the balance", async () => {
    const id = await makeLease();
    const first = await getLink(id);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ amountCents: 100_000, reused: false });
    const second = await getLink(id);
    expect(second.body).toMatchObject({ url: first.body.url, reused: true });
    expect(stripe.payable()).toEqual([first.body.sessionId]);
    expect(new Set(stripe.accountsAsked)).toEqual(new Set([account]));
  });

  it("two clicks at the same moment leave one payable page, and both clicks show it", async () => {
    const id = await makeLease();
    let waiting = 0;
    let release!: () => void;
    const both = new Promise<void>((r) => (release = r));
    stripe.beforeCreate = async () => {
      if (++waiting === 2) release();
      await both;
    };
    const [a, b] = await Promise.all([getLink(id), getLink(id)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(stripe.sessions.size).toBe(2);
    expect(stripe.payable()).toEqual([a.body.sessionId]);
    expect(b.body.sessionId).toBe(a.body.sessionId);
  });

  it("closes the open page when the amount is different", async () => {
    const id = await makeLease();
    await getLink(id);
    const part = await getLink(id, { amountCents: 40_000 });
    expect(part.body.amountCents).toBe(40_000);
    expect(stripe.payable()).toEqual([part.body.sessionId]);
  });

  it("never asks for more than the lease owes, and leaves the open page as it was", async () => {
    const id = await makeLease();
    const open = await getLink(id);
    const tooMuch = await getLink(id, { amountCents: 100_001 });
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.details).toMatchObject({ reason: "amount_exceeds_outstanding" });
    expect(stripe.sessions.size).toBe(1);
    expect(stripe.payable()).toEqual([open.body.sessionId]);
  });

  it("replaces a page that is about to run out", async () => {
    const id = await makeLease();
    const first = await getLink(id);
    stripe.sessions.get(first.body.sessionId)!.expires_at = Math.floor(Date.now() / 1000) + 3600;
    const second = await getLink(id);
    expect(second.body.reused).toBe(false);
    expect(stripe.payable()).toEqual([second.body.sessionId]);
  });

  it("a page paid a moment ago is recorded once, and no new page is made", async () => {
    const id = await makeLease();
    const first = await getLink(id);
    stripe.pay(first.body.sessionId);
    const second = await getLink(id);
    expect(second.status).toBe(409);
    expect(second.body.message).toMatch(/\$1,000\.00 .*just come in/);
    expect(stripe.sessions.size).toBe(1);
    await completed(first.body.sessionId);
    expect(await paid(id)).toEqual([100_000]);
  });

  it("a page paid while it is being replaced is recorded, and not replaced", async () => {
    const id = await makeLease();
    await getLink(id);
    stripe.beforeExpire = (s) => void stripe.pay(s);
    expect((await getLink(id, { amountCents: 40_000 })).status).toBe(409);
    expect(await paid(id)).toEqual([100_000]);
    expect(stripe.payable()).toEqual([]);
  });

  it("recording a payment by hand closes the page", async () => {
    const id = await makeLease();
    await getLink(id);
    expect((await record(id, 60_000)).status).toBe(201);
    await vi.waitFor(() => expect(stripe.payable()).toEqual([]), 10_000);
    await vi.waitFor(async () => expect(await held(id)).toBeNull(), 10_000);
    const next = await getLink(id);
    expect(next.body.amountCents).toBe(40_000);
  });

  it("a payment recorded while the page is being made is taken off what it asks for", async () => {
    const id = await makeLease();
    stripe.beforeCreate = async () => {
      stripe.beforeCreate = async () => undefined;
      expect((await record(id, 60_000)).status).toBe(201);
    };
    const res = await getLink(id);
    expect(res.body.amountCents).toBe(40_000);
    expect(stripe.payable()).toEqual([res.body.sessionId]);
  });

  it("voiding a charge closes the page", async () => {
    const id = await makeLease();
    await getLink(id);
    const [charge] = await db.select().from(schema.rentCharges).where(orm.eq(schema.rentCharges.leaseId, id));
    expect((await as(request(app).post(`/api/rent-charges/${charge.id}/void`)).send({ reason: "posted twice" })).status).toBe(200);
    await vi.waitFor(() => expect(stripe.payable()).toEqual([]), 10_000);
  });

  it("when Stripe can't be reached the lease keeps naming the page, and the next click closes it", async () => {
    const id = await makeLease();
    const first = await getLink(id);
    stripe.down = true;
    expect((await record(id, 60_000)).status).toBe(201);
    const { logger } = await import("../../server/utils/logger");
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/could not close/), expect.anything()), 10_000);
    expect(await held(id)).toBe(first.body.sessionId);
    stripe.down = false;
    const next = await getLink(id);
    expect(stripe.payable()).toEqual([next.body.sessionId]);
  });

  it("forgets a page once its payment is recorded, and makes no page when nothing is owed", async () => {
    const id = await makeLease();
    const first = await getLink(id);
    stripe.pay(first.body.sessionId);
    await completed(first.body.sessionId);
    await vi.waitFor(async () => expect(await held(id)).toBeNull(), 10_000);
    const again = await getLink(id);
    expect(again.status).toBe(400);
    expect(again.body.details.reason).toBe("nothing_owed");
  });

  describe("when a housing authority pays part of the rent", () => {
    const AUTHORITY = 70_000;
    const section8 = async (split: { hapPortionCents: number | null; tenantPortionCents: number | null } = { hapPortionCents: AUTHORITY, tenantPortionCents: 30_000 }) => {
      const id = await makeLease();
      await db.update(schema.rentalLeases).set({ isSection8: true }).where(orm.eq(schema.rentalLeases.id, id));
      await db.update(schema.rentCharges).set(split).where(orm.eq(schema.rentCharges.leaseId, id));
      return id;
    };
    const fromAuthority = (id: string, amountCents: number) =>
      as(request(app).post(`/api/leases/${id}/payments`)).set("Idempotency-Key", `${tag}-${++n}`).send({ amountCents, receivedAt: "2026-01-05", method: "ach", payorType: "hap" });
    const shareShown = async (id: string) => (await as(request(app).get(`/api/leases/${id}/ledger`))).body.tenantShare;

    it("asks for the tenant's share, and the ledger says whose the rest is", async () => {
      const id = await section8();
      expect(await shareShown(id)).toMatchObject({ tenantCents: 30_000, housingAuthorityCents: AUTHORITY, unassignedCents: 0 });
      const res = await getLink(id);
      expect(res.body).toMatchObject({ amountCents: 30_000, outstandingCents: 100_000 });
      expect(stripe.sessions.get(res.body.sessionId)!.amount_total).toBe(30_000);
    });

    it("still asks for the tenant's share after the housing authority has paid, and after part of it is in", async () => {
      const id = await section8();
      expect((await fromAuthority(id, AUTHORITY)).status).toBe(201);
      expect((await getLink(id)).body.amountCents).toBe(30_000);
      expect(await shareShown(id), "the screen suggests what the link asks for").toMatchObject({ tenantCents: 30_000, housingAuthorityCents: 0 });
      expect((await record(id, 10_000)).status).toBe(201);
      expect((await getLink(id)).body.amountCents).toBe(20_000);
    });

    it("makes no link once the tenant's share is paid, unless the landlord names an amount up to the balance", async () => {
      const id = await section8();
      await record(id, 30_000);
      const none = await getLink(id);
      expect(none.status).toBe(400);
      expect(none.body.details).toMatchObject({ reason: "tenant_share_paid", outstandingCents: AUTHORITY });
      expect(none.body.message).toContain("The $700.00 still owed is the housing authority's.");
      expect(stripe.sessions.size).toBe(0);
      expect((await getLink(id, { amountCents: AUTHORITY + 1 })).body.details.reason).toBe("amount_exceeds_outstanding");
      expect((await getLink(id, { amountCents: 5_000 })).body.amountCents).toBe(5_000);
    });

    it("asks the landlord for an amount when the split was never recorded", async () => {
      const id = await section8({ hapPortionCents: null, tenantPortionCents: null });
      const res = await getLink(id);
      expect(res.status).toBe(400);
      expect(res.body.details.reason).toBe("tenant_share_unknown");
      expect(res.body.message).toMatch(/Enter the amount to ask the tenant for/);
      expect((await getLink(id, { amountCents: 100_000 })).body.amountCents).toBe(100_000);
    });

    it("voiding the housing authority's payment does not put its share on the tenant", async () => {
      const id = await section8();
      const paidBy = await fromAuthority(id, AUTHORITY);
      expect((await as(request(app).post(`/api/rent-payments/${paidBy.body.payment.id}/void`)).send({ reason: "typed twice" })).status).toBe(200);
      expect(await shareShown(id)).toMatchObject({ tenantCents: 30_000, housingAuthorityCents: AUTHORITY });
      expect((await getLink(id)).body.amountCents).toBe(30_000);
    });

    it("says nothing about shares on a lease with no subsidy", async () => {
      expect(await shareShown(await makeLease())).toBeNull();
    });
  });

  it("money held as credit is voided by the same route as any payment", async () => {
    const id = await makeLease();
    await record(id, 100_000);
    const extra = await record(id, 25_000);
    const ledger = async () => (await as(request(app).get(`/api/leases/${id}/ledger`))).body;
    const before = await ledger();
    expect(before.unappliedPayments.map((p: { id: string; unappliedCents: number }) => [p.id, p.unappliedCents])).toEqual([[extra.body.payment.id, 25_000]]);
    expect((await as(request(app).post(`/api/rent-payments/${extra.body.payment.id}/void`)).send({ reason: "typed for the wrong tenant" })).status).toBe(200);
    const after = await ledger();
    expect(after.unappliedPayments).toEqual([]);
    expect(after.totals).toMatchObject({ totalUnappliedCreditCents: 0, totalPaidCents: 100_000 });
  });

  describe("where the tenant lands afterwards", () => {
    const pages = async () => {
      const id = await makeLease();
      const { success_url, cancel_url } = stripe.sessions.get((await getLink(id)).body.sessionId)!.params;
      const path = (u: string) => new URL(u).pathname + new URL(u).search;
      return { id, success: path(success_url), cancel: path(cancel_url) };
    };

    it("is a page they can open without signing in, that names their landlord and no lease", async () => {
      const { id, success, cancel } = await pages();
      expect(success + cancel).not.toMatch(/\/leases|session_id/);
      expect(success + cancel).not.toContain(id);
      const res = await request(app).get(success);
      expect(res.status).toBe(200);
      expect(res.text).toContain("Thank you");
      expect(res.text).toContain(`Cedar &amp; &quot;Oak&quot; &lt;Rentals&gt; ${tag}`);
      expect(res.text).not.toMatch(/<Rentals>|RangeMeridian|\$|1,000/);
      const left = await request(app).get(cancel);
      expect(left.text).toMatch(/No payment was taken/);
      expect(left.text).not.toMatch(/Thank you/);
    });

    it("names nobody, and thanks nobody, for an address that was not made here", async () => {
      const { success } = await pages();
      const last = success.at(-1) === "A" ? "B" : "A";
      const other = success.replace(`/${orgId}-`, `/${orgId + 1}-`);
      for (const path of [success.slice(0, -2) + last + last, other, `/rent-payment/${orgId}`, `/rent-payment/${orgId}-`]) {
        const res = await request(app).get(path);
        expect(res.status, path).toBe(404);
        expect(res.text).not.toContain("Cedar");
        expect(res.text).not.toMatch(/Thank you|payment to/);
      }
    });
  });
});
