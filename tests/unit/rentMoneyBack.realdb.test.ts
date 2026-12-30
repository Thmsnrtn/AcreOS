/**
 * Rent paid by card that went back to the tenant, on a real database: Stripe's
 * events enter where Stripe sends them, and the ledger is read back through the
 * route the Rent Roll uses.
 *
 * Before: a refund on the landlord's own Stripe account matched no note, was
 * logged and dropped, and the month stayed paid. Voiding the payment was
 * refused with "refund it in your Stripe account". A dispute was dropped too.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import type Stripe from "stripe";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("rentMoneyBack.realdb.test.ts");

const seam = vi.hoisted(() => ({
  charges: [] as Array<{ amount_refunded: number }>,
  disputes: [] as Array<{ status: string; amount: number }>,
  asked: [] as Array<{ params: unknown; options: unknown }>,
  stripeDown: false,
  notes: [] as string[],
  pushes: [] as Array<{ orgId: number; title: string; body: string; url: string }>,
  notices: [] as Array<{ orgId: number; event: string; title: string; message: string }>,
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/eventMeshPublisher", () => ({ eventMeshPublisher: { publish: async () => undefined } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Request & { user?: unknown }, res: Response, next: NextFunction) => {
    const id = req.header("x-test-user");
    if (!id) return res.status(401).json({ error: "unauthorized" });
    (req as unknown as { user: unknown }).user = { id, email: `${id}@rent-back.test` };
    next();
  },
}));
vi.mock("../../server/stripeClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/stripeClient")>()),
  getUncachableStripeClient: async () => {
    if (seam.stripeDown) throw new Error("stripe is down");
    const list = <T,>(rows: () => T[]) => async (params: unknown, options: unknown) => {
      seam.asked.push({ params, options });
      return { data: rows() };
    };
    return { charges: { list: list(() => seam.charges) }, disputes: { list: list(() => seam.disputes) } };
  },
}));
vi.mock("../../server/services/customerMoneyRouting", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/customerMoneyRouting")>()),
  resolveOrgCardProcessor: async () => ({ ok: true, processor: { accountId: "acct_landlord" } }),
}));
// The note ledger's handlers: reached only when the charge is not rent.
vi.mock("../../server/webhookHandlers", () => ({
  WebhookHandlers: { processBorrowerPaymentRefund: async (c: { id: string }) => void seam.notes.push(`refund:${c.id}`) },
}));
vi.mock("../../server/services/connectDisputes", () => ({
  processBorrowerChargeDispute: async (_t: string, d: { id: string }) => void seam.notes.push(`dispute:${d.id}`),
}));
vi.mock("../../server/services/orgPushFanout", () => ({
  pushOrgEvent: async (orgId: number, p: { title: string; body: string; url: string }) => {
    seam.pushes.push({ orgId, title: p.title, body: p.body, url: p.url });
    return true;
  },
}));
vi.mock("../../server/services/orgMemberNotices", () => ({
  notifyActiveMembersInApp: async (orgId: number, event: string, _about: unknown, n: { title: string; message: string }) => {
    seam.notices.push({ orgId, event, title: n.title, message: n.message });
    return { inApp: 1 };
  },
}));

describe.runIf(realDbAvailable)("rent money that went back", () => {
  const tag = `rmb${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const ownerId = `${tag}-owner`;
  const account = `acct_${tag}`;
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let service: typeof import("../../server/services/stripeConnect").stripeConnectService;
  let orgId = 0;
  let otherOrgId = 0;
  let propertyId = 0;
  let n = 0;

  /** A lease with charges for Jan and Feb 2026, paid by card for `cents` on 3 January. */
  async function paidLease(cents: number, months = ["2026-01-01", "2026-02-01"]) {
    const pi = `pi_${tag}_${++n}`;
    const [lease] = await db
      .insert(schema.rentalLeases)
      .values({ organizationId: orgId, propertyId, startDate: "2026-01-01", monthlyRentCents: 100_000, state: "MA" } as never)
      .returning();
    for (const m of months) {
      await db.insert(schema.rentCharges).values({ organizationId: orgId, leaseId: lease.id, chargedForMonth: m, dueDate: m, amountCents: 100_000, balanceCents: 100_000 } as never);
    }
    const { postRentCheckoutPayment } = await import("../../server/services/rental/rentCollection");
    const posted = await postRentCheckoutPayment({
      organizationId: orgId,
      leaseId: lease.id,
      stripeSession: { id: `cs_${pi}`, amount_total: cents, payment_status: "paid", payment_intent: pi, metadata: { leaseId: lease.id, organizationId: String(orgId) } },
      source: "stripe_webhook",
      now: new Date("2026-01-03T17:00:00Z"),
    });
    if (posted.outcome !== "posted") throw new Error(posted.outcome);
    return { pi, leaseId: lease.id, paymentId: posted.payment.id };
  }

  const send = (type: string, object: unknown, acct: string | null = account) =>
    service.handleWebhookEvent({ id: `evt_${++n}`, type, account: acct ?? undefined, data: { object } } as unknown as Stripe.Event);
  const refunded = (pi: string, total: number, at = "2026-03-10T17:00:00Z", acct: string | null = account) =>
    send("charge.refunded", { id: `ch_${pi}`, payment_intent: pi, amount_refunded: total, refunds: { data: [{ created: Date.parse(at) / 1000 }] } }, acct);
  const ledger = async (leaseId: string) => (await request(app).get(`/api/leases/${leaseId}/ledger`).set("x-test-user", ownerId)).body;
  const balances = async (leaseId: string) =>
    (await db.select().from(schema.rentCharges).where(orm.eq(schema.rentCharges.leaseId, leaseId)).orderBy(schema.rentCharges.chargedForMonth)).map((c) => c.balanceCents);
  const rows = async (leaseId: string) =>
    (await db.select().from(schema.rentPayments).where(orm.eq(schema.rentPayments.leaseId, leaseId)).orderBy(schema.rentPayments.createdAt)).map((p) => [p.amountCents, String(p.receivedAt).slice(0, 10)]);
  const total = async (leaseId: string) => (await rows(leaseId)).reduce((s, [c]) => s + Number(c), 0);
  const voidIt = (paymentId: string) => request(app).post(`/api/rent-payments/${paymentId}/void`).set("x-test-user", ownerId).send({ reason: "lost the dispute" });

  beforeAll(async () => {
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    ({ stripeConnectService: service } = await import("../../server/services/stripeConnect"));
    app = express();
    app.use(express.json());
    (await import("../../server/routes-rent-ledger")).registerRentLedgerRoutes(app);
    const [org] = await db.insert(schema.organizations).values({ name: `${tag}-org`, slug: `${tag}-org`, ownerId } as never).returning();
    orgId = org.id;
    const [other] = await db.insert(schema.organizations).values({ name: `${tag}-other`, slug: `${tag}-other`, ownerId: `${tag}-x` } as never).returning();
    otherOrgId = other.id;
    await db.insert(schema.teamMembers).values({ organizationId: orgId, userId: ownerId, role: "owner", isActive: true } as never);
    for (const [id, acct] of [[orgId, account], [otherOrgId, `${account}_other`]] as const) {
      await db.insert(schema.organizationIntegrations).values({ organizationId: id, provider: "stripe_connect", isEnabled: true, credentials: { stripeConnectAccountId: acct } } as never);
    }
    const [property] = await db.insert(schema.properties).values({ organizationId: orgId, apn: tag, county: "X", state: "MA", sizeAcres: "1" } as never).returning();
    propertyId = property.id;
  }, 120_000);

  beforeEach(() => {
    Object.assign(seam, { charges: [], disputes: [], asked: [], stripeDown: false, notes: [], pushes: [], notices: [] });
  });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    for (const id of [orgId, otherOrgId].filter(Boolean)) {
      for (const t of [schema.rentPaymentAllocations, schema.rentPayments, schema.rentCharges, schema.rentalLeases, schema.properties, schema.organizationIntegrations, schema.activityLog, schema.teamMembers]) {
        await db.delete(t).where(orm.eq(t.organizationId, id)).catch(() => undefined);
      }
      await db.delete(schema.organizations).where(orm.eq(schema.organizations.id, id)).catch(() => undefined);
    }
    await pool.end();
  });

  it("a full refund opens every month it paid, on the day the money went back, and says so on the ledger", async () => {
    const { pi, leaseId, paymentId } = await paidLease(200_000);
    expect(await balances(leaseId)).toEqual([0, 0]);
    await refunded(pi, 200_000);
    expect(await balances(leaseId)).toEqual([100_000, 100_000]);
    expect(await rows(leaseId)).toEqual([[200_000, "2026-01-03"], [-200_000, "2026-03-10"]]);
    const lines = (await ledger(leaseId)).charges[0].payments as Array<Record<string, unknown>>;
    expect(lines.find((p) => p.id === paymentId)).toMatchObject({ voided: true, moneyWentBack: true });
    expect(lines.find((p) => p.isVoidReversal)).toMatchObject({ moneyWentBack: true, notes: "$2000.00 of the $2000.00 payment of 2026-01-03 went back to the tenant: refunded in Stripe" });
    expect(seam.notes).toEqual([]);
  });

  it("a part refund takes back only that much, and a second one takes only what is new", async () => {
    const { pi, leaseId } = await paidLease(200_000);
    await refunded(pi, 30_000);
    expect(await balances(leaseId)).toEqual([0, 30_000]);
    expect(await total(leaseId)).toBe(170_000);
    await refunded(pi, 30_000);
    expect(await total(leaseId)).toBe(170_000);
    await refunded(pi, 130_000, "2026-04-02T17:00:00Z");
    expect(await balances(leaseId)).toEqual([30_000, 100_000]);
    expect(await total(leaseId)).toBe(70_000);
    await refunded(pi, 200_000, "2026-04-03T17:00:00Z");
    expect(await balances(leaseId)).toEqual([100_000, 100_000]);
    expect(await total(leaseId)).toBe(0);
  });

  it("two refunds at the same moment both count once", async () => {
    const { pi, leaseId } = await paidLease(200_000);
    await Promise.all([refunded(pi, 30_000), refunded(pi, 80_000), refunded(pi, 80_000)]);
    expect(await total(leaseId)).toBe(120_000);
    expect(await balances(leaseId)).toEqual([0, 80_000]);
  });

  it("credit the tenant never used is what a refund takes first", async () => {
    const { pi, leaseId } = await paidLease(120_000, ["2026-01-01"]);
    await refunded(pi, 20_000);
    expect(await balances(leaseId)).toEqual([0]);
    expect((await ledger(leaseId)).totals.totalUnappliedCreditCents).toBe(0);
  });

  const addCharge = (leaseId: string, month: string, over: Record<string, unknown> = {}) =>
    db.insert(schema.rentCharges).values({ organizationId: orgId, leaseId, chargedForMonth: month, dueDate: month, amountCents: 100_000, balanceCents: 100_000, ...over } as never);
  const kept = async (leaseId: string) =>
    (await db.select().from(schema.rentPayments).where(orm.eq(schema.rentPayments.leaseId, leaseId)).orderBy(schema.rentPayments.createdAt)).at(-1)!;

  // 2026-12-29, from the audit: the part that stayed used to be recorded as new
  // money, so it paid the oldest open month instead of the one it had paid.
  it("a part refund never moves paid rent to an older month, or touches a month under notice", async () => {
    const { pi, leaseId } = await paidLease(100_000, ["2026-02-01"]);
    await addCharge(leaseId, "2026-01-01", { legalPosture: "notice_served" });
    expect(await balances(leaseId)).toEqual([100_000, 0]);
    await refunded(pi, 5_000);
    expect(await balances(leaseId)).toEqual([100_000, 5_000]);
    const [january] = await db.select().from(schema.rentCharges).where(orm.and(orm.eq(schema.rentCharges.leaseId, leaseId), orm.eq(schema.rentCharges.chargedForMonth, "2026-01-01")));
    expect(january).toMatchObject({ paidCents: 0, legalPosture: "notice_served" });
    expect(await kept(leaseId)).toMatchObject({ amountCents: 95_000, allocatedCents: 95_000, unappliedCents: 0, isPartial: true, acceptedDespitePartial: null });
    await refunded(pi, 40_000);
    expect(await balances(leaseId)).toEqual([100_000, 40_000]);
    await refunded(pi, 100_000);
    expect(await balances(leaseId)).toEqual([100_000, 100_000]);
  });

  // 2026-12-30: credit used to stay held beside the rent still owed. What stays
  // of the payment still puts no more on its own month; the credit is then used
  // by the rule every other correction follows.
  it("what stays puts no more on a month than the payment had there, and credit left is used on what is owed", async () => {
    const { pi, leaseId } = await paidLease(150_000, ["2026-01-01"]);
    await addCharge(leaseId, "2026-02-01");
    // A late fee added since: the payment never paid it.
    await db.update(schema.rentCharges).set({ lateFeeCents: 5_000, balanceCents: 5_000 }).where(orm.and(orm.eq(schema.rentCharges.leaseId, leaseId), orm.eq(schema.rentCharges.chargedForMonth, "2026-01-01")));
    await refunded(pi, 20_000);
    expect(await balances(leaseId)).toEqual([0, 75_000]);
    expect(await kept(leaseId)).toMatchObject({ amountCents: 130_000, allocatedCents: 130_000, unappliedCents: 0 });
    const lines = await db.select().from(schema.rentPaymentAllocations).where(orm.eq(schema.rentPaymentAllocations.paymentId, (await kept(leaseId)).id)).orderBy(schema.rentPaymentAllocations.sequence);
    expect(lines).toEqual([
      expect.objectContaining({ sequence: 1, appliedToRentCents: 100_000, appliedToLateFeeCents: 0, appliedCents: 100_000, balanceBeforeCents: 105_000, balanceAfterCents: 5_000 }),
      expect.objectContaining({ sequence: 2, appliedToRentCents: 0, appliedToLateFeeCents: 5_000, appliedCents: 5_000 }),
      expect.objectContaining({ sequence: 3, appliedToRentCents: 25_000, appliedToLateFeeCents: 0, appliedCents: 25_000, balanceAfterCents: 75_000 }),
    ]);
  });

  it("another payment's credit goes on the month a refund reopens", async () => {
    const { pi, leaseId } = await paidLease(100_000, ["2026-01-01"]);
    const { recordRentPayment } = await import("../../server/services/rental/paymentPosting");
    await db.transaction((tx) =>
      recordRentPayment(tx, { organizationId: orgId, leaseId, amountCents: 40_000, receivedAt: "2026-01-05", method: "check", referenceNumber: null, payorType: "tenant", payorTenantId: null, acceptedDespitePartial: false, notes: null }),
    );
    await refunded(pi, 100_000);
    expect(await balances(leaseId)).toEqual([60_000]);
    expect((await ledger(leaseId)).totals.totalUnappliedCreditCents).toBe(0);
    expect(await total(leaseId)).toBe(40_000);
    // The same event again changes nothing.
    await refunded(pi, 100_000);
    expect(await balances(leaseId)).toEqual([60_000]);
  });

  it("another payment on the same month keeps its share", async () => {
    const { leaseId } = await paidLease(30_000, ["2026-01-01"]);
    const { recordRentPayment } = await import("../../server/services/rental/paymentPosting");
    const second = `pi_${tag}_${++n}_second`;
    await db.transaction((tx) =>
      recordRentPayment(tx, { organizationId: orgId, leaseId, amountCents: 70_000, receivedAt: "2026-01-05", method: "card", referenceNumber: null, payorType: "tenant", payorTenantId: null, acceptedDespitePartial: false, notes: null, stripePaymentIntentId: second }),
    );
    expect(await balances(leaseId)).toEqual([0]);
    await refunded(second, 10_000);
    expect(await balances(leaseId)).toEqual([10_000]);
    const [january] = await db.select().from(schema.rentCharges).where(orm.eq(schema.rentCharges.leaseId, leaseId));
    expect(january.paidCents).toBe(90_000);
  });

  it("a refund takes back the late fee before the rent it was paid with", async () => {
    const { pi, leaseId } = await paidLease(1_000, []);
    await addCharge(leaseId, "2026-01-01", { lateFeeCents: 5_000, balanceCents: 105_000 });
    const { recordRentPayment } = await import("../../server/services/rental/paymentPosting");
    const pi2 = `${pi}_fee`;
    await db.transaction((tx) =>
      recordRentPayment(tx, { organizationId: orgId, leaseId, amountCents: 105_000, receivedAt: "2026-01-04", method: "card", referenceNumber: null, payorType: "tenant", payorTenantId: null, acceptedDespitePartial: false, notes: null, stripePaymentIntentId: pi2 }),
    );
    await refunded(pi2, 3_000);
    const lines = await db.select().from(schema.rentPaymentAllocations).where(orm.eq(schema.rentPaymentAllocations.paymentId, (await kept(leaseId)).id));
    expect(lines).toEqual([expect.objectContaining({ appliedToRentCents: 100_000, appliedToLateFeeCents: 2_000, balanceAfterCents: 3_000 })]);
  });

  it("a payment that went back, in part or in full, still counts as the one payment it was", async () => {
    const count = async (since: string) => (await request(app).get(`/api/rent-ledger/summary?since=${since}`).set("x-test-user", ownerId)).body;
    const before = await count("2026-01-01");
    const { pi, leaseId } = await paidLease(100_000);
    const paid = await count("2026-01-01");
    expect(paid.paymentsCount).toBe(before.paymentsCount + 1);
    const march = await count("2026-03-01");
    await refunded(pi, 5_000);
    await refunded(pi, 9_000);
    expect(await count("2026-01-01")).toMatchObject({ paymentsCount: paid.paymentsCount, totalCents: paid.totalCents - 9_000 });
    expect(await count("2026-03-01")).toMatchObject({ paymentsCount: march.paymentsCount, totalCents: march.totalCents - 9_000 });
    await refunded(pi, 100_000);
    expect((await count("2026-01-01")).paymentsCount).toBe(paid.paymentsCount);
    expect(await total(leaseId)).toBe(0);
  });

  it("a refund after a lost dispute the landlord booked is added to it, not swallowed by it", async () => {
    const { pi, leaseId, paymentId } = await paidLease(100_000);
    seam.disputes = [{ status: "lost", amount: 60_000 }];
    const count = async () => (await request(app).get("/api/rent-ledger/summary?since=2026-01-01").set("x-test-user", ownerId)).body.paymentsCount;
    const paid = await count();
    expect((await voidIt(paymentId)).status).toBe(200);
    expect(await total(leaseId)).toBe(40_000);
    // The money came in and was lost later: marked as returned, and still the one payment it was.
    expect(await count()).toBe(paid);
    const lines = (await ledger(leaseId)).charges[0].payments as Array<Record<string, unknown>>;
    expect(lines.filter((p) => p.id === paymentId || p.isVoidReversal).map((p) => p.moneyWentBack)).toEqual([true, true]);

    seam.stripeDown = true;
    await expect(refunded(pi, 30_000)).rejects.toThrow("stripe is down");
    expect(await total(leaseId)).toBe(40_000);
    seam.stripeDown = false;
    seam.charges = [{ amount_refunded: 30_000 }];
    await refunded(pi, 30_000);
    expect(await total(leaseId)).toBe(10_000);
    await refunded(pi, 30_000);
    expect(await total(leaseId)).toBe(10_000);
  });

  it("a lost dispute the landlord has not booked stays theirs to book when a refund arrives", async () => {
    const { pi, leaseId } = await paidLease(100_000);
    seam.disputes = [{ status: "lost", amount: 60_000 }];
    await refunded(pi, 10_000);
    await refunded(pi, 20_000);
    expect(await total(leaseId)).toBe(80_000);
    expect(seam.asked).toEqual([]);
  });

  it("a charge that is not rent, or arrives on another organization's account, is left to the note ledger", async () => {
    const { pi, leaseId } = await paidLease(100_000);
    await refunded("pi_somebody_else", 5_000);
    await refunded(pi, 100_000, undefined, `${account}_other`);
    await refunded(pi, 100_000, undefined, null);
    await send("charge.dispute.created", { id: "dp_note", payment_intent: "pi_a_note", amount: 5_000 });
    expect(seam.notes).toEqual(["refund:ch_pi_somebody_else", `refund:ch_${pi}`, `refund:ch_${pi}`, "dispute:dp_note"]);
    expect(await total(leaseId)).toBe(100_000);
  });

  it("a dispute tells the landlord when it opens and how it ended, and books nothing by itself", async () => {
    const { pi, leaseId } = await paidLease(100_000);
    const dispute = { id: "dp_1", payment_intent: pi, amount: 100_000, status: "needs_response", evidence_details: { due_by: Date.parse("2026-03-20T23:00:00Z") / 1000 } };
    await send("charge.dispute.created", dispute);
    await send("charge.dispute.updated", dispute);
    await send("charge.dispute.closed", { ...dispute, status: "lost" });
    await send("charge.dispute.closed", { ...dispute, status: "won" });
    expect(seam.notices.map((x) => [x.orgId, x.event, x.title])).toEqual([
      [orgId, "finance.rent_dispute", "A tenant disputed a rent payment"],
      [orgId, "finance.rent_dispute", "A disputed rent payment was lost"],
      [orgId, "finance.rent_dispute", "A disputed rent payment was resolved in your favor"],
    ]);
    expect(seam.notices[0].message).toContain("$1000.00");
    expect(seam.notices[0].message).toContain("by March 20, 2026");
    expect(seam.pushes).toHaveLength(3);
    expect(seam.pushes.every((p) => p.url === "/rent-roll")).toBe(true);
    expect(await total(leaseId)).toBe(100_000);
    expect(seam.notes).toEqual([]);
  });

  it("voiding a card payment takes off what Stripe says went back, and nothing otherwise", async () => {
    const { pi, leaseId, paymentId } = await paidLease(100_000);

    const refused = await voidIt(paymentId);
    expect(refused.status).toBe(409);
    expect(refused.body.message).toContain("Refund it in your Stripe account and this ledger will follow.");
    seam.disputes = [{ status: "needs_response", amount: 100_000 }, { status: "won", amount: 100_000 }];
    expect((await voidIt(paymentId)).status).toBe(409);
    seam.stripeDown = true;
    expect((await voidIt(paymentId)).status).toBe(502);
    expect(await total(leaseId)).toBe(100_000);

    seam.stripeDown = false;
    seam.asked = [];
    seam.charges = [{ amount_refunded: 10_000 }];
    seam.disputes = [{ status: "lost", amount: 60_000 }];
    const done = await voidIt(paymentId);
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(done.body.note).toContain("$700.00 went back to the tenant");
    expect(await total(leaseId)).toBe(30_000);
    expect(await balances(leaseId)).toEqual([70_000, 100_000]);
    // Asked about this payment, on the landlord's own account.
    expect(seam.asked).toEqual([0, 1].map(() => ({ params: { payment_intent: pi, limit: 100 }, options: { stripeAccount: "acct_landlord" } })));

    const kept = (await db.select().from(schema.rentPayments).where(orm.eq(schema.rentPayments.operationKey, `kept:${paymentId}`)))[0];
    expect((await voidIt(kept.id)).status).toBe(409);
    expect(await total(leaseId)).toBe(30_000);
  });
});
