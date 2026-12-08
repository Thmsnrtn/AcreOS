/**
 * A mis-recorded rent payment can be voided — the REAL routes against a real
 * database (risk-money audit M9, #1099).
 *
 * Before: no route could correct a payment. A $14,000.00 typo for $1,400.00
 * cleared every open month, left $11,200 of "unapplied credit", and inflated
 * every summary and YTD total permanently.
 *
 * Every case reads the ledger and the summary back through the same routes the
 * Rent Roll uses, so "voided" is proved by what the landlord would see, not by
 * a row's existence.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("rentPaymentVoid.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/auth")>();
  return {
    ...real,
    isAuthenticated: (req: any, res: any, next: any) => {
      const id = req.header("x-test-user");
      if (!id) return res.status(401).json({ error: "unauthorized" });
      req.user = { id, email: `${id}@rent-void.test` };
      next();
    },
  };
});
vi.mock("../../server/services/eventMeshPublisher", () => ({ eventMeshPublisher: { publish: async () => undefined } }));

describe.runIf(realDbAvailable)("voiding a rent payment (money audit M9)", () => {
  const tag = `rpv${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const ownerId = `${tag}-owner`;
  const memberId = `${tag}-member`;
  const as = (user: string) => ({ "x-test-user": user });

  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let orgId = 0;
  let leaseId = "";
  let typoId = "";

  const ledger = async () => (await request(app).get(`/api/leases/${leaseId}/ledger`).set(as(ownerId))).body;
  const summary = async () => (await request(app).get(`/api/rent-ledger/summary?since=2026-01-01`).set(as(ownerId))).body;
  const reversals = async (paymentId: string) =>
    db.select().from(schema.rentPayments).where(orm.and(orm.eq(schema.rentPayments.organizationId, orgId), orm.eq(schema.rentPayments.operationKey, `void:${paymentId}`)));

  beforeAll(async () => {
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-rent-ledger")).registerRentLedgerRoutes(app);

    const [org] = await db.insert(schema.organizations).values({ name: `${tag}-org`, slug: `${tag}-org`, ownerId } as never).returning();
    orgId = org.id;
    await db.insert(schema.teamMembers).values([
      { organizationId: orgId, userId: ownerId, role: "owner", isActive: true },
      { organizationId: orgId, userId: memberId, role: "member", isActive: true },
    ] as never);
    const [property] = await db
      .insert(schema.properties)
      .values({ organizationId: orgId, apn: tag, county: "X", state: "MA", sizeAcres: "1" } as never)
      .returning();
    const [lease] = await db
      .insert(schema.rentalLeases)
      .values({ organizationId: orgId, propertyId: property.id, startDate: "2026-01-01", monthlyRentCents: 140_000, state: "MA" } as never)
      .returning();
    leaseId = lease.id;
    await db.insert(schema.rentCharges).values(
      ["2026-01-01", "2026-02-01"].map((m) => ({
        organizationId: orgId,
        leaseId,
        chargedForMonth: m,
        dueDate: m,
        amountCents: 140_000,
        balanceCents: 140_000,
      })) as never,
    );
  }, 120_000);

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    if (orgId) {
      for (const t of [schema.rentPaymentAllocations, schema.rentPayments, schema.rentCharges, schema.rentalLeases, schema.properties, schema.activityLog, schema.teamMembers]) {
        await db.delete(t).where(orm.eq(t.organizationId, orgId)).catch(() => undefined);
      }
      await db.delete(schema.organizations).where(orm.eq(schema.organizations.id, orgId)).catch(() => undefined);
    }
    await pool.end();
  });

  it("VACUITY: the $14,000 typo clears both months, leaves $11,200 of credit, and counts in the summary", async () => {
    const res = await request(app)
      .post(`/api/leases/${leaseId}/payments`)
      .set(as(ownerId))
      .send({ amountCents: 1_400_000, receivedAt: "2026-01-03", method: "check", payorType: "tenant" });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    typoId = res.body.payment?.id ?? res.body.id;
    expect(typoId).toBeTruthy();
    const l = await ledger();
    expect(l.totals.totalBalanceCents).toBe(0);
    expect(l.totals.totalUnappliedCreditCents).toBe(1_120_000);
    const s = await summary();
    expect(s).toMatchObject({ paymentsCount: 1, totalCents: 1_400_000 });
  });

  it("a member cannot void, and a void needs a reason; nothing changes", async () => {
    expect((await request(app).post(`/api/rent-payments/${typoId}/void`).set(as(memberId)).send({ reason: "typo" })).status).toBe(403);
    expect((await request(app).post(`/api/rent-payments/${typoId}/void`).set(as(ownerId)).send({})).status).toBe(422);
    expect(await reversals(typoId)).toHaveLength(0);
    expect((await ledger()).totals.totalBalanceCents).toBe(0);
  });

  it("the owner voids it: both months reopen, the credit is gone, and the summary nets to nothing", async () => {
    const res = await request(app).post(`/api/rent-payments/${typoId}/void`).set(as(ownerId)).send({ reason: "typed $14,000 instead of $1,400" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.charges.map((c: { balanceCents: number }) => c.balanceCents)).toEqual([140_000, 140_000]);

    const l = await ledger();
    expect(l.totals).toMatchObject({ totalPaidCents: 0, totalBalanceCents: 280_000, totalUnappliedCreditCents: 0 });
    expect(l.unappliedPayments).toEqual([]);
    const lines = l.charges.flatMap((c: { payments: Array<{ id: string; voided: boolean; isVoidReversal: boolean; amountCents: number }> }) => c.payments);
    expect(lines.filter((p: { id: string }) => p.id === typoId).every((p: { voided: boolean }) => p.voided)).toBe(true);
    expect(lines.filter((p: { isVoidReversal: boolean }) => p.isVoidReversal).map((p: { amountCents: number }) => p.amountCents)).toEqual([-1_400_000, -1_400_000]);
    expect(await summary()).toMatchObject({ paymentsCount: 0, totalCents: 0 });

    const [rev] = await reversals(typoId);
    expect(rev).toMatchObject({ amountCents: -1_400_000, receivedAt: "2026-01-03", unappliedCents: -1_120_000 });
    expect(rev.notes).toContain("typed $14,000 instead of $1,400");
  });

  it("it cannot be voided twice, and the void itself cannot be voided", async () => {
    const again = await request(app).post(`/api/rent-payments/${typoId}/void`).set(as(ownerId)).send({ reason: "again" });
    expect(again.status).toBe(409);
    expect(again.body.error).toBe("ALREADY_VOIDED");
    const [rev] = await reversals(typoId);
    expect((await request(app).post(`/api/rent-payments/${rev.id}/void`).set(as(ownerId)).send({ reason: "undo" })).status).toBe(400);
    expect(await reversals(typoId)).toHaveLength(1);
  });

  it("the right amount then records normally: January is paid, February is open, the summary says $1,400", async () => {
    const res = await request(app)
      .post(`/api/leases/${leaseId}/payments`)
      .set(as(ownerId))
      .send({ amountCents: 140_000, receivedAt: "2026-01-03", method: "check", payorType: "tenant" });
    expect(res.status, JSON.stringify(res.body)).toBeLessThan(300);
    const l = await ledger();
    expect(l.charges.map((c: { balanceCents: number }) => c.balanceCents)).toEqual([0, 140_000]);
    expect(await summary()).toMatchObject({ paymentsCount: 1, totalCents: 140_000 });
  });

  it("two voids of one payment at the same moment: one succeeds, one is refused, one reversal", async () => {
    const res = await request(app)
      .post(`/api/leases/${leaseId}/payments`)
      .set(as(ownerId))
      .send({ amountCents: 50_000, receivedAt: "2026-02-04", method: "cash", payorType: "tenant" });
    const id = res.body.payment?.id ?? res.body.id;
    const [a, b] = await Promise.all([
      request(app).post(`/api/rent-payments/${id}/void`).set(as(ownerId)).send({ reason: "dup one" }),
      request(app).post(`/api/rent-payments/${id}/void`).set(as(ownerId)).send({ reason: "dup two" }),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await reversals(id)).toHaveLength(1);
    expect((await ledger()).charges.map((c: { balanceCents: number }) => c.balanceCents)).toEqual([0, 140_000]);
  });

  it("a payment collected through the landlord's Stripe checkout is refused: refund it in Stripe", async () => {
    const [row] = await db
      .insert(schema.rentPayments)
      .values({ organizationId: orgId, leaseId, amountCents: 1_000, receivedAt: "2026-02-05", stripePaymentIntentId: `pi_${tag}`, unappliedCents: 1_000 } as never)
      .returning();
    const res = await request(app).post(`/api/rent-payments/${row.id}/void`).set(as(ownerId)).send({ reason: "chargeback" });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("COLLECTED_ONLINE");
    expect(await reversals(row.id)).toHaveLength(0);
  });
});
