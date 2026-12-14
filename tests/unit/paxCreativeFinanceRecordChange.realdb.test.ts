/**
 * record_creative_finance_decision_change against a REAL database built
 * from this repository. SYNTHETIC data only.
 *
 * The starting decisions are recorded through the REAL terms desk
 * (POST /api/creative-finance/decide), the change is recorded through the
 * Pax tool, and the result is read back through the Pax read tool — the
 * full round trip the staging walk will exercise. What is pinned:
 *
 *   1. ROUND TRIP: after the change, the desk's read returns the NEW
 *      decision — the changed terms exactly as stated, the new call and
 *      rationale, and the engine's figures for the new terms (equal to
 *      what the change itself returned, never a recomputation here);
 *   2. THE EARLIER DECISION IS UNTOUCHED: it stays on file with its
 *      original choice and terms; the property now holds exactly two
 *      creative-finance decisions, the change superseding as the latest;
 *   3. ORG ISOLATION: a change aimed at another account's property is
 *      refused (the property is not in this account) and writes nothing
 *      on either side — and the mirror image from the other account too;
 *   4. NOTHING TO CHANGE: a property with no recorded decision refuses,
 *      and no decision appears;
 *   5. NO DECIDER: a change with no signed-in person refuses and writes
 *      nothing.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("paxCreativeFinanceRecordChange.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `cfc-${Math.random().toString(36).slice(2, 10)}`;
const USER_ID = `${tag}-user`;
let orgA = 0;
let orgB = 0;
let propA = 0; // org A: a desk decision, then the Pax change
let propA2 = 0; // org A: nothing recorded
let propB = 0; // org B: its own desk decision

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
/** The change: price and rate up, balloon pulled in — everything else restated exactly. */
const TERMS_C = { ...TERMS_A, wrapPriceCents: 26_500_000, wrapRatePct: 9.0, balloonMonths: 60 };
const TERMS_B = { ...TERMS_A, wrapPriceCents: 61_000_000, subjectToBalanceCents: 40_000_000, subjectToPaymentCents: 240_000 };
const REVIEW = new Date(Date.now() + 45 * 86_400_000).toISOString();
const REVIEW2 = new Date(Date.now() + 60 * 86_400_000).toISOString();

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

async function seedProperty(organizationId: number, label: string): Promise<number> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql`
    INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address)
    VALUES (${organizationId}, ${`${tag}-${label}`}, 'Travis', 'TX', '0.3', 'prospect', ${`${label} Oak Ln`}) RETURNING id`);
  return (r as unknown as { rows: Array<{ id: number }> }).rows[0].id;
}

async function cfDecisionCount(organizationId: number, propertyId: number): Promise<number> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql`
    SELECT count(*)::int AS n FROM decision_snapshots
    WHERE organization_id = ${organizationId} AND subject_type = 'property'
      AND subject_id = ${propertyId} AND strategy_pack_id = 'creative_finance'`);
  return (r as unknown as { rows: Array<{ n: number }> }).rows[0].n;
}

const change = async (orgId: number, userId: string | null, given: Record<string, unknown>) => {
  const { paxRecordCreativeFinanceDecisionChange } = await import("../../server/ai/creativeFinanceTools");
  return paxRecordCreativeFinanceDecisionChange(orgId, userId, given);
};
const read = async (orgId: number, propertyId: unknown) => {
  const { paxGetCreativeFinanceDecision } = await import("../../server/ai/creativeFinanceTools");
  return paxGetCreativeFinanceDecision(orgId, { property_id: propertyId });
};

describe.runIf(realDbAvailable)("record_creative_finance_decision_change — real database, real desk", () => {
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
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    if (orgA) await db.execute(sql`DELETE FROM organizations WHERE id IN (${orgA}, ${orgB})`);
    await pool.end().catch(() => undefined);
  });

  it("1. round trip: the change is recorded and the desk's read returns the changed values", async () => {
    const out = await change(orgA, USER_ID, {
      property_id: propA,
      ...TERMS_C,
      kind: "finance",
      choice: "Wrap it A — revised",
      rationale: "The seller countered on price; the revised wrap still clears the floor.",
      review_due_at: REVIEW2,
    });
    expect(out.ok, JSON.stringify(out)).toBe(true);
    if (!out.ok) return;
    expect(out.data.recorded).toBe(true);
    expect(out.data.changesDecisionId).toBe(deskA.decisionId);
    const changed = out.data.decision as any;
    expect(changed.id).not.toBe(deskA.decisionId);
    expect(changed.monthlySpreadCents).toBeGreaterThan(0);

    const back = await read(orgA, propA);
    expect(back.ok).toBe(true);
    if (!back.ok) return;
    const d = back.data.decision as any;
    expect(d.id).toBe(changed.id);
    expect(d.choice).toBe("Wrap it A — revised");
    expect(d.rationale).toBe("The seller countered on price; the revised wrap still clears the floor.");
    expect(new Date(d.reviewDueAt).toISOString()).toBe(REVIEW2);

    // The figures the read returns are the ones the change recorded.
    expect(d.scenario.monthlySpreadCents).toBe(changed.monthlySpreadCents);
    expect(d.scenario.balloonAmountCents).toBe(changed.balloonAmountCents);
    expect(d.scenario.totalInterestCents).toBe(changed.totalInterestCents);

    // All nine terms, at the CHANGED values, each operator-stated.
    expect(d.terms).toHaveLength(9);
    const byTerm = Object.fromEntries(d.terms.map((t: any) => [t.term, t]));
    for (const [k, v] of Object.entries(TERMS_C)) {
      expect(byTerm[k], k).toMatchObject({ value: v, origin: "user", operatorStated: true });
    }
    // Non-trivial: the changed figures differ from the original decision's.
    const mA = (id: string) => deskA.metrics.find((x) => x.id === id)!.value;
    expect(changed.balloonAmountCents).not.toBe(mA("balloon_amount"));
  });

  it("2. the earlier decision stays on file, frozen — the change supersedes it as the latest, it does not edit it", async () => {
    expect(await cfDecisionCount(orgA, propA)).toBe(2);
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    const r = await db.execute(sql`
      SELECT choice FROM decision_snapshots WHERE id = ${deskA.decisionId}`);
    expect((r as unknown as { rows: Array<{ choice: string }> }).rows[0].choice).toBe("Wrap it A");
  });

  it("3. org isolation: a change aimed at another account's property is refused and writes nothing, either way", async () => {
    const beforeA = await cfDecisionCount(orgA, propA);
    const beforeB = await cfDecisionCount(orgB, propB);

    const cross = await change(orgA, USER_ID, {
      property_id: propB,
      ...TERMS_C,
      kind: "finance",
      choice: `${tag} cross-org attempt`,
      rationale: "This must never land on another account's property.",
      review_due_at: null,
    });
    expect(cross.ok).toBe(false);
    if (!cross.ok) expect(cross.refusal.what).toMatch(/No property with that number is in this account/);

    const mirror = await change(orgB, USER_ID, {
      property_id: propA,
      ...TERMS_C,
      kind: "finance",
      choice: `${tag} cross-org attempt`,
      rationale: "This must never land on another account's property.",
      review_due_at: null,
    });
    expect(mirror.ok).toBe(false);

    expect(await cfDecisionCount(orgA, propA)).toBe(beforeA);
    expect(await cfDecisionCount(orgB, propB)).toBe(beforeB);
    const ownB = await read(orgB, propB);
    expect(ownB.ok && (ownB.data.decision as any).choice).toBe(`${tag} Other account's call`);
  });

  it("4. nothing to change: a property with no recorded decision refuses, and none appears", async () => {
    const out = await change(orgA, USER_ID, {
      property_id: propA2,
      ...TERMS_C,
      kind: "finance",
      choice: "First call, misrouted",
      rationale: "There is no recorded decision here to change.",
      review_due_at: null,
    });
    expect(out.ok).toBe(false);
    if (!out.ok) expect(out.refusal.why).toMatch(/does not make the first one/);
    expect(await cfDecisionCount(orgA, propA2)).toBe(0);
  });

  it("5. no decider: a change with no signed-in person refuses and writes nothing", async () => {
    const before = await cfDecisionCount(orgA, propA);
    const out = await change(orgA, null, {
      property_id: propA,
      ...TERMS_C,
      kind: "pass",
      choice: "Pass, anonymously",
      rationale: "Nobody signed in to stand behind this change.",
      review_due_at: null,
    });
    expect(out.ok).toBe(false);
    expect(await cfDecisionCount(orgA, propA)).toBe(before);
  });
});
