/**
 * get_creative_finance_decision against a REAL database built from this
 * repository. SYNTHETIC data only.
 *
 * Every decision here is recorded through the REAL terms desk
 * (POST /api/creative-finance/decide, routes-creative-finance-decision.ts)
 * and read back through the Pax tool. What is pinned:
 *
 *   1. the decision the desk froze comes back for its own org: choice,
 *      rationale, review date, the cited creative_finance_terms scenario's
 *      predicted metrics (equal to the desk's own response), and all nine
 *      terms, each labelled operator-stated (origin "user"), the subject-to
 *      ones as unverified;
 *   2. ORG ISOLATION: org A asking for org B's property reads "No
 *      creative-finance decision is recorded … in this account", and org B's
 *      choice appears nowhere in it;
 *   3. PACK: a NEWER decision under another strategy (buy_and_hold, through
 *      its own real route) on the same property never replaces the
 *      creative-finance one;
 *   4. the honest null: a property with no creative-finance decision is
 *      told so, with the instruction not to reconstruct one;
 *   5. the read writes nothing.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("paxCreativeFinanceDesk.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `cfd-${Math.random().toString(36).slice(2, 10)}`;
const USER_ID = `${tag}-user`;
let orgA = 0;
let orgB = 0;
let propA = 0; // org A: a creative-finance decision, then a newer buy-and-hold one
let propA2 = 0; // org A: nothing recorded
let propB = 0; // org B: its own creative-finance decision

const TERMS_A = {
  wrapPriceCents: 25_000_000,
  downPaymentCents: 2_500_000,
  wrapRatePct: 8.5,
  wrapTermMonths: 360,
  balloonMonths: 84,
  subjectToBalanceCents: 15_000_000,
  subjectToPaymentCents: 95_000,
  subjectToRatePct: 3.75,
  subjectToTermMonths: 300,
};
const TERMS_B = { ...TERMS_A, wrapPriceCents: 61_000_000, subjectToBalanceCents: 40_000_000, subjectToPaymentCents: 240_000 };
const REVIEW = new Date(Date.now() + 45 * 86_400_000).toISOString();

let deskA: { scenarioId: number; decisionId: number; metrics: Array<{ id: string; value: number | null }> };

function withSession(organizationId: number, mount: (a: express.Express) => void) {
  const a = express();
  a.use(express.json());
  a.use((req: any, _res, next) => {
    req.organization = { id: organizationId };
    req.organizationId = organizationId;
    req.user = { id: USER_ID };
    next();
  });
  mount(a);
  return a;
}
async function cfApp(organizationId: number) {
  const { default: cf } = await import("../../server/routes-creative-finance-decision");
  return withSession(organizationId, (a) => a.use("/api/creative-finance", cf));
}
async function bhApp(organizationId: number) {
  const { default: bnh } = await import("../../server/routes-buy-and-hold-underwriting");
  return withSession(organizationId, (a) => a.use("/api/buy-and-hold", bnh));
}

async function seedProperty(organizationId: number, label: string): Promise<number> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql`
    INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address)
    VALUES (${organizationId}, ${`${tag}-${label}`}, 'Travis', 'TX', '0.3', 'prospect', ${`${label} Oak Ln`}) RETURNING id`);
  return (r as unknown as { rows: Array<{ id: number }> }).rows[0].id;
}

async function decisionCount(): Promise<number> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql`SELECT count(*)::int AS n FROM decision_snapshots WHERE organization_id IN (${orgA}, ${orgB})`);
  return (r as unknown as { rows: Array<{ n: number }> }).rows[0].n;
}

const read = async (orgId: number, propertyId: unknown) => {
  const { paxGetCreativeFinanceDecision } = await import("../../server/ai/creativeFinanceTools");
  return paxGetCreativeFinanceDecision(orgId, { property_id: propertyId });
};

describe.runIf(realDbAvailable)("get_creative_finance_decision — real database, real desk", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const ids: number[] = [];
    for (const s of ["a", "b"]) {
      const [org] = await db
        .insert(organizations)
        .values({ name: `${tag}${s}`, slug: `${tag}${s}`, ownerId: `${tag}-o${s}` } as never)
        .returning();
      ids.push((org as { id: number }).id);
    }
    [orgA, orgB] = ids;
    propA = await seedProperty(orgA, "a1");
    propA2 = await seedProperty(orgA, "a2");
    propB = await seedProperty(orgB, "b1");

    const ra = await request(await cfApp(orgA)).post("/api/creative-finance/decide").send({
      propertyId: propA,
      terms: TERMS_A,
      kind: "finance",
      choice: "Wrap it A",
      rationale: "Spread clears our floor through the balloon.",
      reviewDueAt: REVIEW,
    });
    expect(ra.status, JSON.stringify(ra.body)).toBe(200);
    deskA = ra.body;

    const rb = await request(await cfApp(orgB)).post("/api/creative-finance/decide").send({
      propertyId: propB,
      terms: TERMS_B,
      kind: "offer",
      choice: `${tag} Other account's call`,
      rationale: `${tag} other account's private rationale`,
      reviewDueAt: null,
    });
    expect(rb.status, JSON.stringify(rb.body)).toBe(200);

    // A NEWER decision on the same property under another strategy, through its own real route.
    const bh = await request(await bhApp(orgA)).post("/api/buy-and-hold/underwrite").send({
      propertyId: propA,
      inputs: { purchasePriceCents: 20_000_000, monthlyRentCents: 200_000, vacancyPct: 5, monthlyFixedExpensesCents: 50_000, managementPct: 8, reservesPct: 10 },
      kind: "acquire",
      choice: `${tag} Buy-and-hold newer`,
      rationale: "A later call under another strategy.",
      reviewDueAt: null,
    });
    expect(bh.status, JSON.stringify(bh.body)).toBe(200);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    if (orgA) await db.execute(sql`DELETE FROM organizations WHERE id IN (${orgA}, ${orgB})`);
    await pool.end().catch(() => undefined);
  });

  it("1. the decision the desk froze is returned, with its scenario's predicted metrics and every term labelled operator-stated", async () => {
    const out = await read(orgA, propA);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const d = out.data.decision as any;
    expect(d).toMatchObject({
      id: deskA.decisionId,
      strategyPack: "creative_finance",
      kind: "finance",
      choice: "Wrap it A",
      rationale: "Spread clears our floor through the balloon.",
    });
    expect(new Date(d.reviewDueAt).toISOString()).toBe(REVIEW);

    // The predicted metrics are what the desk computed and returned — not a recomputation here.
    expect(d.scenario.engineId).toBe("creative_finance_terms");
    expect(d.scenario.scenarioId).toBe(deskA.scenarioId);
    expect(d.scenario.predicted).toEqual(deskA.metrics);
    const m = (id: string) => deskA.metrics.find((x) => x.id === id)!.value;
    expect(d.scenario).toMatchObject({
      monthlySpreadCents: m("monthly_cash_flow"),
      balloonAmountCents: m("balloon_amount"),
      totalInterestCents: m("total_interest"),
    });

    // All nine terms, as the operator stated them, each origin "user".
    expect(d.terms).toHaveLength(9);
    const byTerm = Object.fromEntries(d.terms.map((t: any) => [t.term, t]));
    for (const [k, v] of Object.entries(TERMS_A)) {
      expect(byTerm[k], k).toMatchObject({ value: v, origin: "user", operatorStated: true });
    }
    for (const k of ["subjectToBalanceCents", "subjectToPaymentCents", "subjectToRatePct", "subjectToTermMonths"]) {
      expect(byTerm[k].basis).toMatch(/has not verified it against the servicer/);
    }
    expect(d.termsStatement).toMatch(/operator's statement about someone else's loan/);
    expect(String(out.data.coverage)).toMatch(/says nothing about whether this structure is permitted/);
  });

  it("2. org isolation: another account's property reads as nothing recorded in this account, and its call appears nowhere", async () => {
    const cross = await read(orgA, propB);
    expect(cross.ok).toBe(true);
    if (!cross.ok) return;
    expect(cross.data.decision).toBeNull();
    expect(String(cross.data.statement)).toMatch(/No creative-finance decision is recorded for this property in this account/);
    expect(JSON.stringify(cross)).not.toContain(tag);

    // And org B does read its own — the isolation is not an empty read.
    const own = await read(orgB, propB);
    expect(own.ok && (own.data.decision as any).choice).toBe(`${tag} Other account's call`);
  });

  it("3. pack: a newer decision under another strategy never replaces the creative-finance one", async () => {
    const out = await read(orgA, propA);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const d = out.data.decision as any;
    expect(d.choice).toBe("Wrap it A");
    expect(JSON.stringify(out)).not.toContain("Buy-and-hold newer");
  });

  it("4. the honest null: nothing recorded is said plainly, with no reconstruction", async () => {
    const out = await read(orgA, propA2);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.data.decision).toBeNull();
    expect(String(out.data.statement)).toMatch(/do not reconstruct one/);
  });

  it("5. reading writes nothing", async () => {
    const before = await decisionCount();
    await read(orgA, propA);
    await read(orgA, propB);
    await read(orgA, propA2);
    expect(await decisionCount()).toBe(before);
  });
});
