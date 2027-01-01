/**
 * "Try with sample data" for the buy_and_hold persona, against a REAL database
 * built from this repository: the owned sample house carries the rental job the
 * "Leased" deal stage promises — a rentable unit, an ACTIVE lease with a
 * tenant, a year of posted rent charges with the payments that cleared them (the
 * last full month still open), the held security deposit, and a year of
 * operating expenses.
 *
 * What this pins, read back through the SAME route handlers the pages call
 * (mounted on a real express app; only authentication is stubbed):
 *
 *   1. one figure, every surface: the lease rent is the rent roll's rent, the
 *      unit's market rent, the occupancy figure's rent, the open aging balance,
 *      the late-fee queue's charge, the deposit held, the number in the
 *      property copy and the deal note — and T-12 income is exactly the rent the
 *      payments collected, T-12 expenses exactly the seeded ledger, NOI their
 *      difference, and the analytics op-ex equals the T-12 expenses;
 *   2. Finance: "Demonstration data is not counted" — the Project P&L figures
 *      stay zero and the sample properties are disclosed, not netted;
 *   3. nothing acts on a sample lease: the nightly rent cycle posts no charge
 *      and publishes no "rent is late" for it, the lease-expiry scan raises
 *      nothing, the revenue roll-up does not count its payments — while the
 *      customer's OWN lease in the same org is still acted on (so a guard that
 *      silently stopped matching anything would fail here);
 *   4. the sample tenant has no contact details at all;
 *   5. the wipe removes every row the seed added — including the four
 *      lease-keyed ledger tables a property delete does not reach — and leaves
 *      the customer's own rows; seeding twice adds nothing, and a seed that lost
 *      its ledger resumes to exactly one ledger.
 *
 * SYNTHETIC data only; every run uses its own tagged org.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("buyAndHoldSampleRental.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

// Authentication and org resolution are not under test: the org id arrives on a
// header so the sample org and a foreign org are explicit.
vi.mock("../../server/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/auth")>();
  return { ...original, isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: "test-operator" }; next(); } };
});
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>();
  return { ...original, getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = { id: Number(req.header("x-test-org-id")) }; next(); } };
});
vi.mock("../../server/middleware/roleGuard", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/middleware/roleGuard")>();
  return { ...original, requireRole: () => (_req: any, _res: any, next: any) => next() };
});

// The cycle and the expiry scan publish to the event mesh; capture instead of
// publishing (nothing leaves this process either way).
const published = vi.hoisted(() => [] as Array<{ channel: string; payload: Record<string, unknown> }>);
vi.mock("../../server/services/eventMeshPublisher", () => ({
  eventMeshPublisher: {
    publish: async (channel: string, _type: string, payload: Record<string, unknown>) => {
      published.push({ channel, payload });
    },
  },
}));

import express from "express";
import request from "supertest";

const tag = `bhs${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;
let app: express.Express;
const get = (path: string) => request(app).get(path).set("x-test-org-id", String(orgId));

const SAMPLE_LIKE = "SAMPLE-%";

async function ids() {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const one = async (q: ReturnType<typeof sql>) => ((await db.execute(q)) as unknown as { rows: any[] }).rows;
  const [sampleProp] = await one(sql`SELECT id FROM properties WHERE organization_id = ${orgId} AND apn = 'SAMPLE-BH1-611'`);
  const [lease] = await one(sql`SELECT id, unit_id FROM rental_leases WHERE organization_id = ${orgId} AND property_id = ${sampleProp.id}`);
  return { propertyId: Number(sampleProp.id), leaseId: String(lease.id), unitId: String(lease.unit_id) };
}

async function count(table: string, where: string): Promise<number> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = (await db.execute(sql.raw(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`))) as unknown as { rows: Array<{ n: number }> };
  return Number(r.rows[0].n);
}

describe.runIf(realDbAvailable)("buy_and_hold sample data shows the rental job — real database", () => {
  let realLeaseId = "";
  let realChargeId = "";
  let realPropertyId = 0;
  let sampleLeaseId = "";
  let samplePropertyId = 0;
  let insertedOhRule = false;

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, properties, rentalUnits, rentalLeases, rentCharges, rentPayments, lateFeeRules } = await import("@shared/schema");
    const { sql, eq } = await import("drizzle-orm");

    // The sample's months are counted in UTC, so the account is too (2027-01-01): on Eastern time the
    // evening of a month's last day is still the old month, and its newest expense isn't in the twelve yet.
    const [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o`, timezone: "UTC" } as never).returning();
    orgId = org.id;

    // Ohio's rule as the platform's own seed script records it: no statutory
    // cap, no grace, lease-controlled. Inserted only when the database has none.
    const existing = await db.select().from(lateFeeRules).where(eq(lateFeeRules.state, "OH"));
    if (existing.length === 0) {
      await db.insert(lateFeeRules).values({ state: "OH", graceDays: 0, citation: "Ohio Rev. Code § 5321 — silent", summary: "No statutory cap. Lease-controlled." } as never);
      insertedOhRule = true;
    }

    // The customer's OWN rental in the same org: a real parcel, an active lease
    // that began three months ago with nothing posted yet, and an overdue open
    // charge from long ago. The nightly jobs must still act on THESE.
    const [realProp] = await db.insert(properties).values({ organizationId: orgId, apn: `${tag}-REAL`, county: "Real", state: "OH", sizeAcres: "0.2", status: "owned" } as never).returning();
    realPropertyId = realProp.id;
    const [realUnit] = await db.insert(rentalUnits).values({ organizationId: orgId, propertyId: realPropertyId, label: "Whole property", kind: "unit", status: "active" } as never).returning();
    const startsOn = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 3, 1)).toISOString().slice(0, 10);
    const [realLease] = await db.insert(rentalLeases).values({ organizationId: orgId, propertyId: realPropertyId, unitId: realUnit.id, status: "active", liabilityModel: "joint_and_several", startDate: startsOn, endDate: null, monthlyRentCents: 90000, rentDueDayOfMonth: 1, state: "OH" } as never).returning();
    realLeaseId = realLease.id;
    const [realCharge] = await db.insert(rentCharges).values({ organizationId: orgId, leaseId: realLeaseId, chargedForMonth: "2020-01-01", dueDate: "2020-01-01", amountCents: 90000, balanceCents: 90000, paidCents: 0 } as never).returning();
    realChargeId = realCharge.id;
    await db.insert(rentPayments).values({ organizationId: orgId, leaseId: realLeaseId, amountCents: 5000, receivedAt: new Date().toISOString().slice(0, 10), payorType: "tenant" } as never);
    void sql;

    const { registerRentalRoutes } = await import("../../server/routes-rentals");
    const { registerRentLedgerRoutes } = await import("../../server/routes-rent-ledger");
    const { registerInvestorAnalyticsRoutes } = await import("../../server/routes-investor-analytics");
    const { registerFinanceRoutes } = await import("../../server/routes-finance");
    app = express();
    app.use(express.json());
    registerRentalRoutes(app);
    registerRentLedgerRoutes(app);
    registerInvestorAnalyticsRoutes(app);
    registerFinanceRoutes(app);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    for (const t of ["rent_payment_allocations", "rent_payments", "rent_charges", "security_deposits", "lease_tenants", "rental_leases", "rental_units", "tenants", "property_expenses", "event_mesh_events", "org_vertical_packs", "deals", "properties", "leads"]) {
      await db.execute(sql.raw("DELETE FROM " + t + " WHERE organization_id = " + orgId)).catch(() => undefined);
    }
    await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}`).catch(() => undefined);
    if (insertedOhRule) await db.execute(sql`DELETE FROM late_fee_rules WHERE state = 'OH'`).catch(() => undefined);
    await pool.end();
  });

  it("seeds the rental job, once, and a second seed adds nothing", async () => {
    const { seedSampleDataForOrg, buildSampleFixtures } = await import("../../server/services/onboarding/sampleSeeder");
    const fx = buildSampleFixtures(orgId, "buy_and_hold");
    const first = await seedSampleDataForOrg(String(orgId), "buy_and_hold");
    expect(first.seeded).toBe(true);
    expect(first.counts).toMatchObject({
      leads: 2, properties: 2, deals: 2, notes: 0,
      rentalUnits: 1, rentalLeases: 1, tenants: 1,
      rentCharges: 11, rentPayments: 10, securityDeposits: 1,
      propertyExpenses: fx.propertyExpenses!.length,
    });
    const again = await seedSampleDataForOrg(String(orgId), "buy_and_hold");
    expect(again.seeded).toBe(false);
    expect(again.counts).toMatchObject({ rentCharges: 11, rentPayments: 10, securityDeposits: 1, rentalLeases: 1 });
    const s = await ids();
    sampleLeaseId = s.leaseId;
    samplePropertyId = s.propertyId;
    expect(await count("rent_charges", `lease_id = '${sampleLeaseId}'`)).toBe(11);
    expect(await count("rent_payments", `lease_id = '${sampleLeaseId}'`)).toBe(10);
    expect(await count("rent_payment_allocations", `lease_id = '${sampleLeaseId}'`)).toBe(10);
  });

  it("one rent, every surface: lease, rent roll, units, occupancy, aging, late-fee queue, deposit, copy, deal", async () => {
    const { buildSampleFixtures } = await import("../../server/services/onboarding/sampleSeeder");
    const fx = buildSampleFixtures(orgId, "buy_and_hold");
    const RENT = fx.rentalUnits![0].leaseMonthlyRentCents!;
    expect(RENT).toBe(115000);
    const { propertyId, leaseId, unitId } = await ids();

    // The lease (Leases page + Rent roll lease list).
    const leases = (await get("/api/leases")).body.leases as Array<Record<string, any>>;
    const sampleLease = leases.find((l) => l.id === leaseId)!;
    expect(sampleLease).toMatchObject({ status: "active", monthlyRentCents: RENT, securityDepositCents: RENT, propertyId, unitId });
    expect(sampleLease.endDate).toBeTruthy();

    // The Units tab: one rentable unit, occupied, whose asking rent is the lease rent.
    const units = (await get(`/api/rentals/properties/${propertyId}/units`)).body;
    expect(units.count).toBe(1);
    expect(units.units[0]).toMatchObject({ label: "Whole property", marketRentCents: RENT, activeLeaseCount: 1, status: "active" });

    // Occupancy: 1 of 1 for the sample house.
    const occ = (await get("/api/rent-roll/occupancy")).body;
    const forProp = occ.byProperty.find((p: any) => p.propertyId === propertyId);
    expect(forProp).toMatchObject({ rentableUnits: 1, occupiedUnits: 1 });

    // Aging: exactly one open sample charge, for exactly one month's rent, and
    // it sits in the bucket its own days-overdue says.
    const aging = (await get("/api/rent/aging")).body;
    const sampleOpen = (aging.charges as Array<Record<string, any>>).filter((c) => c.lease_id === leaseId);
    expect(sampleOpen).toHaveLength(1);
    expect(Number(sampleOpen[0].amount_cents)).toBe(RENT);
    expect(Number(sampleOpen[0].balance_cents)).toBe(RENT);
    const days = sampleOpen[0].days_overdue as number;
    expect(days).toBeGreaterThanOrEqual(28);
    const bucket = days <= 30 ? "d1_30" : days <= 60 ? "d31_60" : days <= 90 ? "d61_90" : "d90_plus";
    expect((aging.totalsByBucket[bucket].totalCents as number)).toBeGreaterThanOrEqual(RENT);
    expect((aging.buckets ?? {})[bucket]).toBeUndefined(); // buckets are not echoed; totals are the contract

    // Late-fee queue: that same charge, with the engine's own verdict for Ohio —
    // a rule that is silent on a cap and sets no fee proposes no fee, and says so.
    const queue = (await get("/api/rent/late-fee-proposals")).body;
    const line = (queue.proposals as Array<Record<string, any>>).find((p) => p.leaseId === leaseId)!;
    expect(line.balanceCents).toBe(RENT);
    expect(Math.abs(line.daysLate - days)).toBeLessThanOrEqual(1);
    expect(line.proposal.status).toBe("no_fee_in_rule");
    expect(line.proposal.proposedFeeCents).toBe(0);
    expect(line.lateFeeAlreadyChargedCents).toBe(0);

    // The deposit ledger: held, for one month's rent, equal to the lease's own figure.
    const dep = (await get(`/api/leases/${leaseId}/security-deposit`)).body;
    expect(dep.depositLedgerOpened).toBe(true);
    expect(dep.deposit.heldCents).toBe(RENT);
    expect(dep.leaseSecurityDepositCents).toBe(RENT);

    // The words say the same number the rows do.
    const prop0 = fx.properties[0];
    const dollars = `$${(RENT / 100).toLocaleString("en-US")}/mo`;
    expect(prop0.description).toContain(dollars);
    expect(prop0.highlights.join(" ")).toContain(dollars);
    expect(fx.deals[0].notes).toContain(dollars);

    // The "Leased" stage: the deal on this house is the closed acquisition, and
    // the house it closed on is the one carrying the active lease.
    expect(fx.deals[0]).toMatchObject({ type: "acquisition", status: "closed", propertyIndex: 0 });
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const dealRows = ((await db.execute(sql`SELECT status FROM deals WHERE organization_id = ${orgId} AND property_id = ${propertyId}`)) as unknown as { rows: any[] }).rows;
    expect(dealRows.map((d) => d.status)).toEqual(["closed"]);
  });

  it("T-12 income is the rent the payments collected; expenses are the seeded ledger; NOI is their difference; analytics agrees", async () => {
    const { buildSampleFixtures } = await import("../../server/services/onboarding/sampleSeeder");
    const fx = buildSampleFixtures(orgId, "buy_and_hold");
    const RENT = fx.rentalUnits![0].leaseMonthlyRentCents!;
    const h = fx.rentalUnits![0].rentHistory!;
    const paidMonths = [];
    for (let m = h.firstMonthsAgo; m >= h.lastMonthsAgo; m--) if (!h.openMonthsAgo.includes(m)) paidMonths.push(m);
    expect(paidMonths).toHaveLength(10);

    const { propertyId } = await ids();
    const t12 = (await get(`/api/properties/${propertyId}/t12`)).body;
    expect(t12.months).toHaveLength(12);
    expect(t12.totals.incomeCents).toBe(paidMonths.length * RENT);
    const expectedExpenses = fx.propertyExpenses!.reduce((s, e) => s + e.amountCents, 0);
    expect(t12.totals.operatingExpenseCents).toBe(expectedExpenses);
    expect(t12.totals.noiCents).toBe(paidMonths.length * RENT - expectedExpenses);
    expect(expectedExpenses).toBeGreaterThan(0);
    // The two months with no payment are present as zero-income rows (cash basis).
    const zeroIncomeMonths = t12.months.filter((m: any) => m.incomeCents === 0).length;
    expect(zeroIncomeMonths).toBe(2);
    expect(t12.months.filter((m: any) => m.incomeCents === RENT)).toHaveLength(10);

    const analytics = (await get(`/api/properties/${propertyId}/analytics`)).body.analytics;
    expect(analytics.monthlyRentCollectedCents).toBe(RENT);
    expect(analytics.opExSource).toBe("measured_expenses");
    expect(analytics.opExTrailing12Cents).toBe(expectedExpenses);
    expect(analytics.opExMonthsCovered).toBe(12);
    expect(analytics.occupancy).toMatchObject({ measurable: true });
  });

  it("Finance: Demonstration data is not counted — the Project P&L stays out of the sample and says so", async () => {
    const summary = (await get("/api/finance/portfolio-summary")).body;
    expect(summary.sampleExcluded).toMatchObject({ properties: 2, deals: 2, notes: 0 });
    // Nothing is sold, so there is no margin to state: null renders "—", never a made-up 0%.
    expect(summary.projects).toMatchObject({ netMtd: 0, grossMarginPct: null });
    // The customer's own parcel has no price on it, so nothing is a project either:
    // the sample's $118,000 basis is not netted into a figure the customer "earned".
    expect(summary.projects.top).toEqual([]);
  });

  it("the sample tenant has no contact details to message or bill", async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const rows = ((await db.execute(sql`SELECT * FROM tenants WHERE organization_id = ${orgId}`)) as unknown as { rows: any[] }).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ email: null, phone: null, source_channel: "sample_data", sms_consent: false, status: "active" });
    const pay = ((await db.execute(sql`SELECT stripe_payment_intent_id, reference_number FROM rent_payments WHERE lease_id = ${sampleLeaseId}`)) as unknown as { rows: any[] }).rows;
    expect(pay).toHaveLength(10);
    for (const p of pay) expect(p).toMatchObject({ stripe_payment_intent_id: null, reference_number: null });
  });

  it("the nightly jobs act on the customer's lease and never on the sample lease", async () => {
    const { runRentCycle } = await import("../../server/services/rentCycle");
    const { runLeaseExpiryScan } = await import("../../server/services/leaseExpiryDetector");
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");

    const sampleChargesBefore = await count("rent_charges", `lease_id = '${sampleLeaseId}'`);
    const realChargesBefore = await count("rent_charges", `lease_id = '${realLeaseId}'`);
    published.length = 0;
    await runRentCycle();

    // Generation: the customer's lease (started 3 months ago, one stale charge)
    // gets its scheduled months; the sample lease — which would otherwise get
    // this month's — gets nothing.
    expect(await count("rent_charges", `lease_id = '${sampleLeaseId}'`)).toBe(sampleChargesBefore);
    expect(await count("rent_charges", `lease_id = '${realLeaseId}'`)).toBeGreaterThan(realChargesBefore);
    // Late scan: the customer's stale charge is published; the sample's open
    // (last month's) charge is not, and its posture is untouched.
    const late = published.filter((p) => p.channel === "rent:late");
    expect(late.some((p) => p.payload.chargeId === realChargeId)).toBe(true);
    expect(late.some((p) => p.payload.leaseId === sampleLeaseId)).toBe(false);
    expect(await count("rent_charges", `lease_id = '${sampleLeaseId}' AND legal_posture <> 'ok'`)).toBe(0);

    // Lease expiry: age BOTH leases to 20 days from their end (the sample lease
    // by hand — a year passing); only the customer's raises a signal.
    const inTwenty = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
    await db.execute(sql`UPDATE rental_leases SET end_date = ${inTwenty} WHERE id IN (${sampleLeaseId}, ${realLeaseId})`);
    published.length = 0;
    await runLeaseExpiryScan();
    const expiring = published.filter((p) => JSON.stringify(p.payload).includes(realLeaseId) || JSON.stringify(p.payload).includes(sampleLeaseId));
    expect(expiring.some((p) => JSON.stringify(p.payload).includes(realLeaseId))).toBe(true);
    expect(expiring.some((p) => JSON.stringify(p.payload).includes(sampleLeaseId))).toBe(false);
  });

  it("the revenue roll-up counts the customer's rent payments and not the sample's", async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    await db.execute(sql`INSERT INTO org_vertical_packs (organization_id, pack_key, status, price_cents) VALUES (${orgId}, 'buy_and_hold', 'active', 0)`);
    const { aggregateMultiVerticalPnL } = await import("../../server/services/multiVerticalPnL");
    const pnl = await aggregateMultiVerticalPnL(orgId);
    const bh = pnl.verticals.find((v) => v.vertical === "buy_and_hold")!;
    expect(bh.revenueCents).toBe(5000); // the customer's one $50 payment; ten sample rents not counted
  });

  it("a seed that lost its completion flag resumes without duplicating a complete ledger, and completes a half-written one", async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const { seedSampleDataForOrg } = await import("../../server/services/onboarding/sampleSeeder");
    const loseFlag = () => db.execute(sql`UPDATE organizations SET onboarding_data = jsonb_set(coalesce(onboarding_data, '{}'::jsonb), '{sampleDataLoaded}', 'false') WHERE id = ${orgId}`);
    const whole = { rentalUnits: 1, rentalLeases: 1, tenants: 1, rentCharges: 11, rentPayments: 10, securityDeposits: 1 };
    const ledgerCounts = async () => ({
      charges: await count("rent_charges", `lease_id = '${sampleLeaseId}'`),
      payments: await count("rent_payments", `lease_id = '${sampleLeaseId}'`),
      allocations: await count("rent_payment_allocations", `lease_id = '${sampleLeaseId}'`),
      deposits: await count("security_deposits", `lease_id = '${sampleLeaseId}'`),
    });

    // (a) Flag lost, ledger complete — and the customer has recorded a payment of
    // their own against the demo lease in the meantime: the resume path adds
    // nothing and does not touch the customer's entry.
    const { db: db0 } = await import("../../server/db");
    await db0.execute(sql.raw(`INSERT INTO rent_payments (organization_id, lease_id, payor_type, amount_cents, received_at, notes) VALUES (${orgId}, '${sampleLeaseId}', 'tenant', 1234, CURRENT_DATE, '${tag}-customer')`));
    await loseFlag();
    const a = await seedSampleDataForOrg(String(orgId), "buy_and_hold");
    expect(a.repaired).toBe(true);
    expect(a.counts).toMatchObject({ ...whole, rentPayments: 11 });
    expect(await ledgerCounts()).toEqual({ charges: 11, payments: 11, allocations: 10, deposits: 1 });
    expect(await count("rent_payments", `notes = '${tag}-customer'`)).toBe(1);
    await db0.execute(sql.raw(`DELETE FROM rent_payments WHERE notes = '${tag}-customer'`));

    // (b) A crash left the ledger half-written (a payment and the deposit never
    // landed): the resume writes it whole — exactly one ledger, not a patched one.
    await db.execute(sql.raw(`DELETE FROM security_deposits WHERE lease_id = '${sampleLeaseId}'`));
    await db.execute(sql.raw(`DELETE FROM rent_payment_allocations WHERE payment_id = (SELECT id::text FROM rent_payments WHERE lease_id = '${sampleLeaseId}' ORDER BY received_at LIMIT 1)`));
    await db.execute(sql.raw(`DELETE FROM rent_payments WHERE id = (SELECT id FROM rent_payments WHERE lease_id = '${sampleLeaseId}' ORDER BY received_at LIMIT 1)`));
    await loseFlag();
    const b = await seedSampleDataForOrg(String(orgId), "buy_and_hold");
    expect(b.counts).toMatchObject(whole);
    expect(await ledgerCounts()).toEqual({ charges: 11, payments: 10, allocations: 10, deposits: 1 });
    expect(await count("rental_leases", `organization_id = ${orgId} AND property_id = ${samplePropertyId}`)).toBe(1);
  });

  it("the wipe removes every sample row, ledger included, and leaves the customer's own", async () => {
    const { clearSampleDataForOrg } = await import("../../server/services/onboarding/sampleSeeder");
    const { cleared } = await clearSampleDataForOrg(String(orgId));
    expect(cleared).toMatchObject({ leads: 2, properties: 2, deals: 2, rentalUnits: 1, rentalLeases: 1, tenants: 1, rentCharges: 11, rentPayments: 10, securityDeposits: 1 });

    // The wipe's property / lead / deal deletes are the product's SOFT deletes:
    // the sample rows stay on file flagged deleted, and no live sample row of
    // any kind is left on a surface that reads live rows.
    expect(await count("properties", `organization_id = ${orgId} AND apn LIKE '${SAMPLE_LIKE}' AND status <> 'deleted'`)).toBe(0);
    expect(await count("leads", `organization_id = ${orgId} AND source = 'sample_data' AND deleted_at IS NULL`)).toBe(0);
    expect(await count("deals", `organization_id = ${orgId} AND property_id = ${samplePropertyId} AND status <> 'deleted'`)).toBe(0);
    // Nothing soft-delete would leave visible is left: a soft-deleted parcel does
    // not cascade, so these are hard-deleted explicitly.
    expect(await count("rental_units", `organization_id = ${orgId} AND property_id = ${samplePropertyId}`)).toBe(0);
    expect(await count("rental_leases", `id = '${sampleLeaseId}'`)).toBe(0);
    expect(await count("property_expenses", `organization_id = ${orgId} AND property_id = ${samplePropertyId}`)).toBe(0);
    expect(await count("tenants", `organization_id = ${orgId}`)).toBe(0);
    expect(await count("lease_tenants", `organization_id = ${orgId}`)).toBe(0);
    expect(((await get("/api/leases")).body.leases as Array<{ id: string }>).map((l) => l.id)).toEqual([realLeaseId]);
    // The four lease-keyed ledger tables: nothing orphaned behind a deleted lease.
    for (const t of ["rent_charges", "rent_payments", "rent_payment_allocations", "security_deposits"]) {
      expect(await count(t, `lease_id = '${sampleLeaseId}'`)).toBe(0);
    }
    // The customer's own rental survived, ledger and all.
    expect(await count("rental_leases", `id = '${realLeaseId}'`)).toBe(1);
    expect(await count("rent_charges", `lease_id = '${realLeaseId}'`)).toBeGreaterThan(0);
    expect(await count("rent_payments", `lease_id = '${realLeaseId}'`)).toBe(1);
    expect(await count("properties", `id = ${realPropertyId}`)).toBe(1);
  });
});
