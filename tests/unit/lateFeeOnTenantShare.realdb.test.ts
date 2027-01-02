/**
 * A late fee on rent a housing authority pays part of, through the real routes
 * on a real database: the tenant is late only on their own share, and a
 * percentage is a percentage of that share. A lease with no subsidy is charged
 * as it always was.
 *
 * Before: 10% of the whole rent was proposed, and proposed even when the only
 * money still owed was the housing authority's.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";
import { proposeLateFee, proposeOnTenantPart } from "../../shared/rental/lateFeeProposal";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("lateFeeOnTenantShare.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/eventMeshPublisher", () => ({ eventMeshPublisher: { publish: async () => undefined } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Request & { user?: unknown }, res: Response, next: NextFunction) => {
    const id = req.header("x-test-user");
    if (!id) return res.status(401).json({ error: "unauthorized" });
    (req as unknown as { user: unknown }).user = { id, email: `${id}@late-fee.test` };
    next();
  },
}));

describe("the rule, with flat amounts in it", () => {
  const rule = { state: "ZZ", capPctSmallProperty: null, capPctLargeProperty: null, capFlatCents: null, graceDays: 3, initialFeeCents: 2_500, perDayCents: null, citation: null };
  const propose = (over: Partial<typeof rule> | { capPctSmallProperty: number; capPctLargeProperty: number }, daysLate = 10) => (rentCents: number) =>
    proposeLateFee({ rule: { ...rule, ...over }, monthlyRentCents: rentCents, daysLate, knownUnitCountFloor: 4, state: "ZZ" });
  const part = (shareCents: number, unpaidCents = shareCents, known = true) => ({ known, shareCents, unpaidCents });

  it("a flat fee keeps its amount, and a percentage cap on it is of the tenant's share", () => {
    expect(proposeOnTenantPart(propose({}), 100_000, part(30_000)).proposedFeeCents).toBe(2_500);
    const capped = { capPctSmallProperty: 0.05, capPctLargeProperty: 0.05 };
    expect(proposeOnTenantPart(propose(capped), 100_000, part(30_000))).toMatchObject({ proposedFeeCents: 1_500, capped: true });
    expect(proposeOnTenantPart(propose(capped), 100_000, undefined).proposedFeeCents).toBe(2_500);
  });

  it("the grace period still comes first", () => {
    expect(proposeOnTenantPart(propose({}, 2), 100_000, part(30_000, 0)).status).toBe("within_grace");
    expect(proposeOnTenantPart(propose({}, 0), 100_000, part(0, 0, false)).status).toBe("not_late");
  });
});

describe.runIf(realDbAvailable)("a late fee on rent a housing authority pays part of", () => {
  const tag = `lft${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const ownerId = `${tag}-owner`;
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let orgId = 0;
  let propertyId = 0;
  let n = 0;

  const as = (r: request.Test) => r.set("x-test-user", ownerId);
  type Split = { hapPortionCents: number | null; tenantPortionCents: number | null };
  const SPLIT: Split = { hapPortionCents: 70_000, tenantPortionCents: 30_000 };
  /** A $1,000 lease in Texas (10% cap, two days' grace), with its charges. */
  const makeLease = async (over: Record<string, unknown> = {}, split: Split = SPLIT, months = ["2026-01-01"]) => {
    const [lease] = await db
      .insert(schema.rentalLeases)
      .values({ organizationId: orgId, propertyId, startDate: "2026-01-01", monthlyRentCents: 100_000, state: "TX", status: "active", isSection8: true, ...over } as never)
      .returning();
    const charges = await db.insert(schema.rentCharges).values(months.map((m) => ({ organizationId: orgId, leaseId: lease.id, chargedForMonth: m, dueDate: m, amountCents: 100_000, balanceCents: 100_000, ...split })) as never).returning();
    return { id: lease.id, charge: charges[0].id, charges: charges.map((c) => c.id) };
  };
  const plain = () => makeLease({ isSection8: false }, { hapPortionCents: null, tenantPortionCents: null });
  const pay = async (id: string, amountCents: number, payorType: string) => {
    const res = await as(request(app).post(`/api/leases/${id}/payments`)).set("Idempotency-Key", `${tag}-${++n}`).send({ amountCents, receivedAt: "2026-01-20", method: "check", payorType });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
  };
  const read = async (chargeId: string) => (await as(request(app).get(`/api/rent-charges/${chargeId}/late-fee-proposal`))).body.proposal;
  const inQueue = async (chargeId: string) =>
    (await as(request(app).get("/api/rent/late-fee-proposals"))).body.proposals.find((p: { rentChargeId: string }) => p.rentChargeId === chargeId)?.proposal;
  const apply = async (chargeId: string, body = {}) => (await as(request(app).post(`/api/rent-charges/${chargeId}/apply-late-fee`)).send(body)).body;
  const onLedger = async (chargeId: string) => (await db.select().from(schema.rentCharges).where(orm.eq(schema.rentCharges.id, chargeId)))[0].lateFeeCents;
  /** The dialog, the list and the charge itself say the same thing. */
  const everywhere = async (chargeId: string) => {
    const one = await read(chargeId);
    expect(await inQueue(chargeId)).toEqual(one);
    expect((await apply(chargeId, { confirmFeeCents: one.proposedFeeCents })).feeCents).toBe(one.proposedFeeCents);
    expect(await onLedger(chargeId)).toBe(one.proposedFeeCents);
    return one;
  };

  beforeAll(async () => {
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-rent-ledger")).registerRentLedgerRoutes(app);
    const [org] = await db.insert(schema.organizations).values({ name: tag, slug: tag, ownerId } as never).returning();
    orgId = org.id;
    await db.insert(schema.teamMembers).values({ organizationId: orgId, userId: ownerId, role: "owner", isActive: true } as never);
    const [property] = await db.insert(schema.properties).values({ organizationId: orgId, apn: tag, county: "X", state: "TX", sizeAcres: "1" } as never).returning();
    propertyId = property.id;
  }, 180_000);
  afterAll(async () => {
    if (orgId) await deleteOrgRows(db, [orgId]).catch(() => undefined);
  }, 180_000);

  it("is a percentage of the tenant's own share, and says so", async () => {
    const { charge } = await makeLease();
    const p = await everywhere(charge);
    expect(p).toMatchObject({ status: "proposed", proposedFeeCents: 3_000, capCents: 3_000 });
    expect(p.explanation).toContain("any percentage is of the tenant's own $300.00 share");
    expect(await read(charge), "once").toMatchObject({ status: "already_charged", proposedFeeCents: 0 });
  });

  it("is a percentage of the rent for the month that is late, after an increase and after a decrease", async () => {
    const unsplit: Split = { hapPortionCents: null, tenantPortionCents: null };
    const { id, charges } = await makeLease({ isSection8: false }, unsplit, ["2026-01-01", "2026-03-01", "2026-05-01"]);
    await db.insert(schema.leaseRentSchedule).values([
      { organizationId: orgId, leaseId: id, effectiveMonth: "2026-03-01", stepType: "fixed_amount", amountCents: 120_000 },
      { organizationId: orgId, leaseId: id, effectiveMonth: "2026-05-01", stepType: "fixed_amount", amountCents: 80_000 },
    ] as never);
    const fees = [];
    for (const [i, c] of charges.entries()) {
      // What each month was billed at.
      await db.update(schema.rentCharges).set({ amountCents: [100_000, 120_000, 80_000][i] }).where(orm.eq(schema.rentCharges.id, c));
      fees.push((await everywhere(c)).proposedFeeCents);
    }
    expect(fees).toEqual([10_000, 12_000, 8_000]);
  });

  it("is never more than a percentage of what was billed, when an increase is added for a month already charged", async () => {
    const unsplit: Split = { hapPortionCents: null, tenantPortionCents: null };
    const { id, charges } = await makeLease({ isSection8: false }, unsplit, ["2026-06-01", "2026-07-01"]);
    await db.update(schema.rentCharges).set({ chargeType: "cam" }).where(orm.eq(schema.rentCharges.id, charges[1]));
    const added = await as(request(app).post(`/api/leases/${id}/rent-schedule`)).send({ effectiveMonth: "2026-06-01", stepType: "fixed_amount", amountCents: 150_000 });
    expect(added.status, JSON.stringify(added.body)).toBe(200);
    expect((await everywhere(charges[0])).proposedFeeCents).toBe(10_000); // of the $1,000 billed, not $1,500
    // What is billed on any other kind of charge is not that month's rent.
    expect((await everywhere(charges[1])).proposedFeeCents).toBe(15_000);
  });

  it("is not raised when only the housing authority's money is owed", async () => {
    const { id, charge } = await makeLease();
    await pay(id, 30_000, "tenant");
    const p = await everywhere(charge);
    expect(p).toMatchObject({ status: "tenant_share_paid", proposedFeeCents: 0 });
    expect(p.explanation).toContain("the tenant's own share of this charge is paid");
  });

  it("is still the whole share's percentage while part of the share is unpaid, whoever else has paid", async () => {
    const { id, charge } = await makeLease();
    await pay(id, 70_000, "hap");
    await pay(id, 10_000, "tenant");
    expect(await everywhere(charge)).toMatchObject({ status: "proposed", proposedFeeCents: 3_000 });
  });

  it("looks at what the tenant paid on the lease, not at which month the money landed on", async () => {
    // The authority hasn't paid, so the tenant's second $300 went to January's balance.
    const { id, charges: [january, february] } = await makeLease({}, SPLIT, ["2026-01-01", "2026-02-01"]);
    await pay(id, 30_000, "tenant");
    expect(await read(february)).toMatchObject({ status: "proposed", proposedFeeCents: 3_000 });
    await pay(id, 30_000, "tenant");
    for (const c of [january, february]) expect(await everywhere(c)).toMatchObject({ status: "tenant_share_paid" });
  });

  it("is not worked out when the charge never recorded the split, and says why", async () => {
    const { charge } = await makeLease({}, { hapPortionCents: null, tenantPortionCents: null });
    const p = await everywhere(charge);
    expect(p).toMatchObject({ status: "tenant_share_unknown", proposedFeeCents: 0 });
    expect(p.explanation).toContain("doesn't record which part is the tenant's");
  });

  it("a lease with no subsidy is as it was: the whole rent, whoever paid part of it", async () => {
    const { id, charge } = await plain();
    await pay(id, 30_000, "tenant");
    const p = await everywhere(charge);
    expect(p).toMatchObject({ status: "proposed", proposedFeeCents: 10_000, capCents: 10_000 });
    expect(p.explanation).not.toContain("housing authority");
  });

  it("charges nothing when the tenant pays their share while the fee is being confirmed", async () => {
    // January's share is in. The payment on its way lands on January's balance and covers February's share.
    const { id, charges: [, charge] } = await makeLease({}, SPLIT, ["2026-01-01", "2026-02-01"]);
    await pay(id, 30_000, "tenant");
    const { promise: finish, resolve: letGo } = Promise.withResolvers<void>();
    const { promise: started, resolve: holding } = Promise.withResolvers<number>();
    const { recordRentPayment } = await import("../../server/services/rental/paymentPosting");
    const paying = db.transaction(async (tx) => {
      const { rows } = (await tx.execute(orm.sql`select pg_backend_pid() as pid`)) as unknown as { rows: Array<{ pid: number }> };
      await recordRentPayment(tx, { organizationId: orgId, leaseId: id, amountCents: 30_000, receivedAt: new Date("2026-01-20"), method: "check", payorType: "tenant" } as never);
      holding(rows[0].pid);
      await finish;
    });
    const payer = await started;
    const asked = apply(charge, { confirmFeeCents: 3_000 });
    for (let i = 0; i < 400; i++) {
      const waiting = (await db.execute(orm.sql`select 1 from pg_stat_activity where ${payer} = any(pg_blocking_pids(pid))`)) as unknown as { rows: unknown[] };
      if (waiting.rows.length > 0) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    letGo();
    await paying;
    expect(await asked).toMatchObject({ error: "LATE_FEE_PROPOSAL_CHANGED" });
    expect(await onLedger(charge)).toBe(0);
  });

  describe("when the lease sets the fee itself", () => {
    const propose = (chargeId: string) => as(request(app).post(`/api/rent-charges/${chargeId}/commercial-late-fee`)).send({});
    const pct = { lateFeeType: "pct_of_overdue", lateFeePctBps: 1_000, lateFeeGraceDays: 5 };

    it("takes the percentage of the tenant's own unpaid share", async () => {
      const { id, charge } = await makeLease(pct);
      await pay(id, 10_000, "tenant");
      const res = await propose(charge);
      expect(res.body.proposal.lateFeeCents).toBe(2_000);
      expect(res.body.charge).toMatchObject({ balanceCents: 90_000, tenantUnpaidCents: 20_000 });
    });

    it("never of more than the charge still owes", async () => {
      // The authority paid $950, so $50 is left on a charge whose $300 share the tenant hasn't paid.
      const { id, charge } = await makeLease(pct);
      await pay(id, 95_000, "hap");
      const res = await propose(charge);
      expect(res.body.charge).toMatchObject({ balanceCents: 5_000, tenantUnpaidCents: 5_000 });
      expect(res.body.proposal.lateFeeCents).toBe(500);
    });

    it("gives none, and says why, when that share is paid or was never recorded; a flat fee included", async () => {
      for (const terms of [pct, { lateFeeType: "flat", lateFeeFlatCents: 5_000 }]) {
        const { id, charge } = await makeLease(terms);
        await pay(id, 30_000, "tenant");
        const paid = await propose(charge);
        expect([paid.status, paid.body.message]).toEqual([409, "No late fee: the tenant's own share of this charge is paid. A late fee can't be charged for the housing authority's part."]);
        const unknown = await makeLease(terms, { hapPortionCents: null, tenantPortionCents: null });
        expect((await propose(unknown.charge)).body.message).toContain("doesn't record which part is the tenant's");
      }
    });

    it("keeps a flat fee's amount, and leaves a lease with no subsidy as it was", async () => {
      expect((await propose((await makeLease({ lateFeeType: "flat", lateFeeFlatCents: 5_000 })).charge)).body.proposal.lateFeeCents).toBe(5_000);
      const none = await makeLease({ ...pct, isSection8: false }, { hapPortionCents: null, tenantPortionCents: null });
      const res = await propose(none.charge);
      expect(res.body.proposal.lateFeeCents).toBe(10_000);
      expect(res.body.charge).not.toHaveProperty("tenantUnpaidCents");
    });
  });
});
