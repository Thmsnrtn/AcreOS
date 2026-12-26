/**
 * Pax reads the mobile-home park decision (ledger item mobile_home(c), the
 * read half), against a REAL database built from this repository.
 *
 * get_rental_underwriting_decision already read the buy-and-hold and
 * multifamily decisions. The mobile-home desk (POST /api/mobile-home/underwrite)
 * records its decisions under the mobile_home strategy pack with the
 * mobile_home_acquisition engine, so on main Pax answered "none recorded"
 * for a park the operator HAD decided on, and refused strategy_pack
 * mobile_home outright. Every claim below is read back from what the real
 * route and table hold:
 *
 *   1. a decision recorded through the REAL mobile-home route is returned to
 *      Pax (chat path AND the support twin get_rental_underwriting_view):
 *      pack, call, review date, the frozen mobile_home_acquisition metrics
 *      passed through untouched, and a coverage line that keeps the desk's
 *      own limits (no comps, no chattel/title claim);
 *   2. strategy_pack mobile_home narrows to it; buy_and_hold and multifamily
 *      see nothing of it; an unknown pack is still refused;
 *   3. tenant isolation: org B's park decision never reaches org A, and org A
 *      naming org B's property gets the same "none recorded" as a property
 *      that does not exist;
 *   4. both tool definitions offer mobile_home in the strategy_pack enum,
 *      so the model can ask for it.
 *
 * Every run uses its own synthetic orgs (tagged, random) — no real customer.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("paxMobileHomeDecisionRead.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `mhp-${Math.random().toString(36).slice(2, 10)}`;
const USER_ID = `${tag}-user`;
let orgA = 0;
let orgB = 0;
let propA = 0;
let propB = 0;

/** Recorded park figures (the mobileHomeEngine golden fixture, minus the measured op-ex the route derives). */
const parkInputs = (lotRentCents: number) => ({
  purchasePriceCents: 50_000_000,
  closingCostsCents: 500_000,
  lotCount: 50,
  occupiedLotCount: 45,
  parkOwnedHomeCount: 10,
  monthlyLotRentCents: lotRentCents,
  monthlyPohHomeRentCents: 350_000,
  utilityRecoveryMonthlyCents: 90_000,
  // No expense rows are recorded, so the operator's own labelled ratio applies.
  opExBps: 4000,
  downPaymentPct: 25,
  interestRatePct: 0,
  amortizationYears: 25,
});
const REVIEW_DUE = new Date(Date.now() + 45 * 86_400_000).toISOString();
const decideBody = (propertyId: number, lotRentCents: number, choice: string) => ({
  propertyId,
  inputs: parkInputs(lotRentCents),
  kind: "acquire",
  choice,
  rationale: "Recorded pads and lot rent carry the park.",
  reviewDueAt: REVIEW_DUE,
});

async function mhApp(organizationId: number) {
  const { default: mh } = await import("../../server/routes-mobile-home-underwriting");
  const a = express();
  a.use(express.json());
  a.use((req: any, _res, next) => {
    req.organization = { id: organizationId };
    req.organizationId = organizationId;
    req.user = { id: USER_ID };
    next();
  });
  a.use("/api/mobile-home", mh);
  return a;
}

async function seedProperty(organizationId: number, label: string): Promise<number> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql`
    INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address)
    VALUES (${organizationId}, ${`${tag}-${label}`}, 'Worcester', 'MA', '12', 'prospect', ${`${label} Park Rd`}) RETURNING id`);
  return (r as unknown as { rows: Array<{ id: number }> }).rows[0].id;
}

describe.runIf(realDbAvailable)("Pax reads the mobile-home park decision — real database", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const [a] = await db.insert(organizations).values({ name: `${tag}-a`, slug: `${tag}-a`, ownerId: `${tag}-oa` } as never).returning();
    const [b] = await db.insert(organizations).values({ name: `${tag}-b`, slug: `${tag}-b`, ownerId: `${tag}-ob` } as never).returning();
    orgA = a.id;
    orgB = b.id;
    propA = await seedProperty(orgA, "a1");
    propB = await seedProperty(orgB, "b1");

    // Decisions recorded through the REAL mobile-home route.
    const ra = await request(await mhApp(orgA)).post("/api/mobile-home/underwrite").send(decideBody(propA, 1_800_000, "Acquire park A"));
    expect(ra.status, JSON.stringify(ra.body)).toBe(200);
    const rb = await request(await mhApp(orgB)).post("/api/mobile-home/underwrite").send(decideBody(propB, 4_400_000, "Acquire park B"));
    expect(rb.status, JSON.stringify(rb.body)).toBe(200);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    if (orgA) await db.execute(sql`DELETE FROM organizations WHERE id IN (${orgA}, ${orgB})`);
    await pool.end();
  });

  it("1. a decision the mobile-home route recorded is returned to Pax, as frozen, on the chat path and the support twin", async () => {
    const { paxGetRentalUnderwritingDecision } = await import("../../server/ai/buyHoldTools");
    const out = await paxGetRentalUnderwritingDecision(orgA, { property_id: propA });
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const d = out.data.decision as any;
    expect(d, JSON.stringify(out.data)).toMatchObject({ strategyPack: "mobile_home", choice: "Acquire park A", kind: "acquire" });
    expect(new Date(d.reviewDueAt).toISOString()).toBe(REVIEW_DUE);
    expect(d.scenario.engineId).toBe("mobile_home_acquisition");
    // Vacuity: the frozen scenario carried real metrics, and the read passes them through untouched.
    const { db } = await import("../../server/db");
    const { decisionSnapshots } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    const [stored] = await db.select().from(decisionSnapshots).where(eq(decisionSnapshots.id, d.id));
    const storedScenario = (stored.scenarios ?? []).find((s: any) => s.engineId === "mobile_home_acquisition") as any;
    expect(storedScenario.predicted.length).toBeGreaterThan(0);
    expect(d.scenario.predicted).toEqual(storedScenario.predicted);
    expect(d.scenario.predicted.some((m: any) => m.id === "occupancy_rate")).toBe(true);
    // The desk's own limits travel with the answer.
    const cov = String(out.data.coverage);
    expect(cov).toMatch(/mobile-home park/);
    expect(cov).toMatch(/no market lot rent/);
    expect(cov).toMatch(/no chattel, title or lien claim/);

    // The support path's read-only twin returns the same decision.
    const { executeSupportTool } = await import("../../server/ai/supportAgent");
    const twin = await executeSupportTool(
      "get_rental_underwriting_view",
      { property_id: propA, strategy_pack: "mobile_home" },
      { id: orgA, isFounder: false } as never,
    );
    expect(JSON.stringify(twin)).toContain("Acquire park A");
    expect(JSON.stringify(twin)).not.toContain("Acquire park B");
  });

  it("2. strategy_pack mobile_home narrows to it; the other packs see nothing; an unknown pack is refused", async () => {
    const { paxGetRentalUnderwritingDecision } = await import("../../server/ai/buyHoldTools");
    const onlyMh = await paxGetRentalUnderwritingDecision(orgA, { property_id: propA, strategy_pack: "mobile_home" });
    expect(onlyMh.ok && (onlyMh.data.decision as any)?.choice).toBe("Acquire park A");
    for (const other of ["buy_and_hold", "multifamily"]) {
      const none = await paxGetRentalUnderwritingDecision(orgA, { property_id: propA, strategy_pack: other });
      expect(none.ok && none.data.decision).toBeNull();
    }
    const bad = await paxGetRentalUnderwritingDecision(orgA, { property_id: propA, strategy_pack: "wholesale" });
    expect(bad.ok).toBe(false);
  });

  it("3. tenant isolation: org B's park decision never reaches org A, in either direction", async () => {
    const { paxGetRentalUnderwritingDecision } = await import("../../server/ai/buyHoldTools");
    const cross = await paxGetRentalUnderwritingDecision(orgA, { property_id: propB });
    expect(cross.ok).toBe(true);
    if (!cross.ok) return;
    expect(cross.data.decision).toBeNull();
    expect(JSON.stringify(cross.data)).not.toContain("Acquire park B");
    const nowhere = await paxGetRentalUnderwritingDecision(orgA, { property_id: 2_000_000_000 });
    expect(nowhere.ok && nowhere.data.statement).toEqual(cross.data.statement);
    const own = await paxGetRentalUnderwritingDecision(orgB, { property_id: propB });
    expect(own.ok && (own.data.decision as any).choice).toBe("Acquire park B");
    const back = await paxGetRentalUnderwritingDecision(orgB, { property_id: propA });
    expect(back.ok && back.data.decision).toBeNull();
  });

  it("4. both tool definitions let the model ask for the mobile_home pack", async () => {
    const { toolDefinitions } = await import("../../server/ai/tools");
    const { supportToolDefinitions } = await import("../../server/ai/supportAgent");
    const chatDef = toolDefinitions.get_rental_underwriting_decision;
    const supportDef = supportToolDefinitions.get_rental_underwriting_view;
    expect(chatDef.parameters.properties.strategy_pack.enum).toContain("mobile_home");
    expect(supportDef.parameters.properties.strategy_pack.enum).toContain("mobile_home");
  });
});
