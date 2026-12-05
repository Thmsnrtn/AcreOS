/**
 * Pax reads for the multifamily vertical, against a REAL database built from
 * this repository: get_rental_underwriting_decision now reads decisions the
 * multifamily desk records (POST /api/multifamily/underwrite) as well as
 * buy-and-hold ones, and get_property_performance reads one property's
 * recorded occupancy and cash-basis T-12.
 *
 * Every claim is read back from what the real routes and tables hold:
 *
 *   1. a decision recorded through the REAL multifamily route is returned to
 *      Pax for that org — pack, call, frozen multifamily_noi metrics;
 *   2. tenant isolation: org B's decision, units, leases, payments and
 *      expenses never appear in org A's reads, and org A asking for org B's
 *      property id is refused / told "none recorded" exactly like a property
 *      that does not exist (no existence leak);
 *   3. strategy_pack narrows (buy_and_hold sees nothing of a multifamily
 *      decision); with no pack the LATEST of the two wins;
 *   4. performance: occupancy and the T-12 equal what was seeded, and
 *      org B's larger seeded numbers are nowhere in org A's answer;
 *   5. refuse-not-fabricate: a property with nothing recorded is refused, a
 *      property with units but no cash gets occupancy and an explicit "no
 *      T-12", never a row of invented figures.
 *
 * Every run uses its own synthetic orgs (tagged, random) — no real customer.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("paxMultifamilyReads.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `mfp-${Math.random().toString(36).slice(2, 10)}`;
const USER_ID = `${tag}-user`;
let orgA = 0;
let orgB = 0;
let propA = 0; // org A: 4 units, 3 leased, payments + expenses
let propA2 = 0; // org A: units, nothing else
let propA3 = 0; // org A: nothing at all
let propB = 0; // org B: bigger numbers, its own decision

const monthsAgo = (n: number) => {
  const d = new Date();
  d.setUTCDate(15);
  d.setUTCMonth(d.getUTCMonth() - n);
  return d.toISOString().slice(0, 10);
};

const mfInputs = (rent: number) => ({
  monthlyRentCollectedCents: rent,
  valuationCents: 90_000_000,
  valuationBasis: "market",
  structureClass: "residential",
});
const decideBody = (propertyId: number, rent: number, choice: string) => ({
  propertyId,
  inputs: mfInputs(rent),
  kind: "acquire",
  choice,
  rationale: "Measured NOI clears our floor.",
  reviewDueAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
});

async function mfApp(organizationId: number) {
  const { default: mf } = await import("../../server/routes-multifamily-underwriting");
  const a = express();
  a.use(express.json());
  a.use((req: any, _res, next) => {
    req.organization = { id: organizationId };
    req.organizationId = organizationId;
    req.user = { id: USER_ID };
    next();
  });
  a.use("/api/multifamily", mf);
  return a;
}
async function bhApp(organizationId: number) {
  const { default: bnh } = await import("../../server/routes-buy-and-hold-underwriting");
  const a = express();
  a.use(express.json());
  a.use((req: any, _res, next) => {
    req.organization = { id: organizationId };
    req.organizationId = organizationId;
    req.user = { id: USER_ID };
    next();
  });
  a.use("/api/buy-and-hold", bnh);
  return a;
}

async function seedProperty(organizationId: number, label: string): Promise<number> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql`
    INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address)
    VALUES (${organizationId}, ${`${tag}-${label}`}, 'Middlesex', 'MA', '0.2', 'prospect', ${`${label} Elm St`}) RETURNING id`);
  return (r as unknown as { rows: Array<{ id: number }> }).rows[0].id;
}

async function seedUnitsAndLeases(organizationId: number, propertyId: number, leased: number, total: number) {
  const { db } = await import("../../server/db");
  const { rentalUnits, rentalLeases } = await import("@shared/schema");
  const leaseIds: string[] = [];
  for (let i = 0; i < total; i++) {
    const [u] = await db
      .insert(rentalUnits)
      .values({ organizationId, propertyId, label: `U${i + 1}`, marketRentCents: 150_000 } as never)
      .returning();
    if (i < leased) {
      const [l] = await db
        .insert(rentalLeases)
        .values({
          organizationId,
          propertyId,
          unitId: u.id,
          unitLabel: u.label,
          status: "active",
          startDate: "2025-01-01",
          monthlyRentCents: 140_000,
          state: "MA",
        } as never)
        .returning();
      leaseIds.push(l.id);
    }
  }
  return leaseIds;
}

async function seedCash(organizationId: number, propertyId: number, leaseId: string, rent: number, expense: number) {
  const { db } = await import("../../server/db");
  const { rentPayments, propertyExpenses } = await import("@shared/schema");
  await db
    .insert(rentPayments)
    .values({ organizationId, leaseId, amountCents: rent, receivedAt: monthsAgo(1) } as never);
  await db
    .insert(propertyExpenses)
    .values({
      organizationId,
      propertyId,
      category: "insurance",
      amountCents: expense,
      incurredOn: monthsAgo(1),
      isOperating: true,
    } as never);
}

describe.runIf(realDbAvailable)("Pax multifamily reads — real database", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const [a] = await db.insert(organizations).values({ name: `${tag}-a`, slug: `${tag}-a`, ownerId: `${tag}-oa` } as never).returning();
    const [b] = await db.insert(organizations).values({ name: `${tag}-b`, slug: `${tag}-b`, ownerId: `${tag}-ob` } as never).returning();
    orgA = a.id;
    orgB = b.id;
    propA = await seedProperty(orgA, "a1");
    propA2 = await seedProperty(orgA, "a2");
    propA3 = await seedProperty(orgA, "a3");
    propB = await seedProperty(orgB, "b1");

    const leasesA = await seedUnitsAndLeases(orgA, propA, 3, 4);
    await seedCash(orgA, propA, leasesA[0], 420_000, 90_000);
    await seedUnitsAndLeases(orgA, propA2, 0, 2);
    const leasesB = await seedUnitsAndLeases(orgB, propB, 9, 10);
    await seedCash(orgB, propB, leasesB[0], 9_900_000, 7_700_000);

    // Decisions recorded through the REAL multifamily route.
    const ra = await request(await mfApp(orgA)).post("/api/multifamily/underwrite").send(decideBody(propA, 1_800_000, "Acquire A"));
    expect(ra.status, JSON.stringify(ra.body)).toBe(200);
    const rb = await request(await mfApp(orgB)).post("/api/multifamily/underwrite").send(decideBody(propB, 7_000_000, "Acquire B"));
    expect(rb.status, JSON.stringify(rb.body)).toBe(200);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    if (orgA) await db.execute(sql`DELETE FROM organizations WHERE id IN (${orgA}, ${orgB})`);
    await pool.end();
  });

  it("1. a decision the multifamily route recorded is returned to Pax, as frozen", async () => {
    const { paxGetRentalUnderwritingDecision } = await import("../../server/ai/buyHoldTools");
    const out = await paxGetRentalUnderwritingDecision(orgA, { property_id: propA });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const d = out.data.decision as any;
    expect(d).toMatchObject({ strategyPack: "multifamily", choice: "Acquire A", kind: "acquire" });
    expect(d.scenario.engineId).toBe("multifamily_noi");
    // Vacuity: the frozen scenario carried real metrics, and the read passes them through untouched.
    expect(d.scenario.predicted.length).toBeGreaterThan(0);
    expect(d.scenario.predicted.some((m: any) => m.id === "annual_noi")).toBe(true);
    expect(String(out.data.coverage)).toMatch(/multifamily/);
  });

  it("2. tenant isolation: org B's decision is never returned to org A, in either direction", async () => {
    const { paxGetRentalUnderwritingDecision } = await import("../../server/ai/buyHoldTools");
    // Org A names org B's property: told "none recorded", exactly like a nonexistent property.
    const cross = await paxGetRentalUnderwritingDecision(orgA, { property_id: propB });
    expect(cross.ok).toBe(true);
    if (!cross.ok) return;
    expect(cross.data.decision).toBeNull();
    expect(JSON.stringify(cross.data)).not.toContain("Acquire B");
    const nowhere = await paxGetRentalUnderwritingDecision(orgA, { property_id: 2_000_000_000 });
    expect(nowhere.ok && nowhere.data.statement).toEqual(cross.ok && cross.data.statement);
    // And B still reads its own.
    const own = await paxGetRentalUnderwritingDecision(orgB, { property_id: propB });
    expect(own.ok && (own.data.decision as any).choice).toBe("Acquire B");
    const back = await paxGetRentalUnderwritingDecision(orgB, { property_id: propA });
    expect(back.ok && back.data.decision).toBeNull();
  });

  it("3. strategy_pack narrows; with none, the latest of the two packs wins", async () => {
    const { paxGetRentalUnderwritingDecision } = await import("../../server/ai/buyHoldTools");
    const onlyBh = await paxGetRentalUnderwritingDecision(orgA, { property_id: propA, strategy_pack: "buy_and_hold" });
    expect(onlyBh.ok && onlyBh.data.decision).toBeNull();
    const onlyMf = await paxGetRentalUnderwritingDecision(orgA, { property_id: propA, strategy_pack: "multifamily" });
    expect(onlyMf.ok && (onlyMf.data.decision as any).strategyPack).toBe("multifamily");
    const bad = await paxGetRentalUnderwritingDecision(orgA, { property_id: propA, strategy_pack: "wholesale" });
    expect(bad.ok).toBe(false);

    // A newer buy-and-hold decision on the same property supersedes the older multifamily one.
    const bh = await request(await bhApp(orgA)).post("/api/buy-and-hold/underwrite").send({
      propertyId: propA,
      inputs: { purchasePriceCents: 20_000_000, monthlyRentCents: 200_000, vacancyPct: 5, monthlyFixedExpensesCents: 50_000, managementPct: 8, reservesPct: 10 },
      kind: "acquire",
      choice: "BH newer",
      rationale: "Newer call.",
      reviewDueAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });
    expect(bh.status, JSON.stringify(bh.body)).toBe(200);
    const latest = await paxGetRentalUnderwritingDecision(orgA, { property_id: propA });
    expect(latest.ok && (latest.data.decision as any)).toMatchObject({ strategyPack: "buy_and_hold", choice: "BH newer" });
    const stillMf = await paxGetRentalUnderwritingDecision(orgA, { property_id: propA, strategy_pack: "multifamily" });
    expect(stillMf.ok && (stillMf.data.decision as any).choice).toBe("Acquire A");
  });

  it("4. performance: occupancy and T-12 equal what org A recorded; org B's numbers appear nowhere", async () => {
    const { paxGetPropertyPerformance } = await import("../../server/ai/buyHoldTools");
    const out = await paxGetPropertyPerformance(orgA, { property_id: propA });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const occ = out.data.occupancy as any;
    expect(occ).toMatchObject({ measurable: true, rentableUnits: 4, occupiedUnits: 3, vacantUnits: 1, occupancyPct: 75 });
    const t12 = out.data.t12 as any;
    expect(t12.basis).toBe("cash");
    expect(t12.months).toHaveLength(12);
    expect(t12.totals).toMatchObject({ incomeCents: 420_000, operatingExpenseCents: 90_000, noiCents: 330_000 });
    const text = JSON.stringify(out.data);
    expect(text).not.toContain("9900000");
    expect(text).not.toContain("7700000");
  });

  it("5. tenant isolation: org A cannot read org B's property performance; refused like a nonexistent one", async () => {
    const { paxGetPropertyPerformance } = await import("../../server/ai/buyHoldTools");
    const cross = await paxGetPropertyPerformance(orgA, { property_id: propB });
    const nowhere = await paxGetPropertyPerformance(orgA, { property_id: 2_000_000_000 });
    expect(cross.ok).toBe(false);
    expect(nowhere.ok).toBe(false);
    if (cross.ok || nowhere.ok) throw new Error("expected both refused");
    expect(cross.refusal).toEqual(nowhere.refusal);
    const own = await paxGetPropertyPerformance(orgB, { property_id: propB });
    expect(own.ok && (own.data.occupancy as any)).toMatchObject({ rentableUnits: 10, occupiedUnits: 9 });
    expect(own.ok && (own.data.t12 as any).totals).toMatchObject({ incomeCents: 9_900_000, operatingExpenseCents: 7_700_000 });
  });

  it("6. refuse-not-fabricate: units without cash get occupancy and an explicit no-T-12; nothing recorded is refused", async () => {
    const { paxGetPropertyPerformance } = await import("../../server/ai/buyHoldTools");
    const unitsOnly = await paxGetPropertyPerformance(orgA, { property_id: propA2 });
    expect(unitsOnly.ok).toBe(true);
    if (!unitsOnly.ok) return;
    expect(unitsOnly.data.occupancy).toMatchObject({ measurable: true, rentableUnits: 2, occupiedUnits: 0, occupancyPct: 0 });
    expect(unitsOnly.data.t12).toBeNull();
    expect(String(unitsOnly.data.statement)).toMatch(/no T-12 to report/);

    const nothing = await paxGetPropertyPerformance(orgA, { property_id: propA3 });
    expect(nothing.ok).toBe(false);
  });

  it("7. defence in depth: rows another org wrote against org A's property are not org A's units or cash", async () => {
    // Contamination: org B rows pointing at org A's otherwise-empty property.
    // The property check passes (it IS A's), so only the per-table org filters stand between these rows and A's answer.
    const leases = await seedUnitsAndLeases(orgB, propA3, 2, 2);
    await seedCash(orgB, propA3, leases[0], 5_500_000, 4_400_000);
    const { paxGetPropertyPerformance } = await import("../../server/ai/buyHoldTools");
    const out = await paxGetPropertyPerformance(orgA, { property_id: propA3 });
    expect(out.ok).toBe(false);

    // And an org-B lease laid over one of org A's units must not make it "occupied".
    const { db } = await import("../../server/db");
    const { rentalUnits, rentalLeases } = await import("@shared/schema");
    const { and, eq } = await import("drizzle-orm");
    const [aUnit] = await db.select().from(rentalUnits).where(and(eq(rentalUnits.organizationId, orgA), eq(rentalUnits.propertyId, propA2)));
    await db.insert(rentalLeases).values({
      organizationId: orgB, propertyId: propA2, unitId: aUnit.id, unitLabel: aUnit.label,
      status: "active", startDate: "2025-01-01", monthlyRentCents: 99_000, state: "MA",
    } as never);
    const a2 = await paxGetPropertyPerformance(orgA, { property_id: propA2 });
    expect(a2.ok && (a2.data.occupancy as any)).toMatchObject({ rentableUnits: 2, occupiedUnits: 0 });
  });
});
