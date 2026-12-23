/**
 * get_agent_own_book_decision and get_dual_agency_record against a REAL
 * database built from this repository. SYNTHETIC data only.
 *
 * Every own-book decision here is recorded through the REAL desk
 * (POST /api/agent-investor/own-book/decide, routes-agent-own-book-decision.ts)
 * and read back through the Pax tool and its support twin. What is pinned:
 *
 *   1. the decision the desk froze comes back for its own org: choice,
 *      rationale, review date, the cited agent_own_book_valuation scenario's
 *      figures (equal to the desk's own response) and every input with the
 *      origin the engine froze: the comps, the AVM value, the asking price
 *      and the margin as operator-provided, the estimate as derived;
 *   2. ORG ISOLATION: org A asking for org B's property reads "No own-book
 *      decision is recorded … in this account", and org B's call appears
 *      nowhere in it;
 *   3. PACK: a NEWER decision under another strategy (buy_and_hold, through
 *      its own real route) on the same property never replaces the own-book
 *      one;
 *   4. the honest null, and a bad property number refused in words;
 *   5. the dual-agency record: the side, the recorded acknowledgement date and
 *      the document reference come back as recorded, with the book tag; an
 *      untagged deal reads as a client deal; a deal with nothing recorded
 *      says so; another account's deal and a removed deal are refused as not
 *      in this account;
 *   6. the support twins return exactly what the chat tools return;
 *   7. reading writes nothing.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("paxAgentInvestorReads.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `aib-${Math.random().toString(36).slice(2, 10)}`;
const USER_ID = `${tag}-user`;
let orgA = 0;
let orgB = 0;
let propA = 0; // org A: an own-book decision, then a newer buy-and-hold one
let propA2 = 0; // org A: nothing recorded
let propB = 0; // org B: its own own-book decision
let dealOwn = 0; // org A: own_investment, full tracker
let dealUntagged = 0; // org A: no tag, nothing recorded
let dealRemoved = 0; // org A: deleted the way bulkDeleteDeals deletes, by status
let dealB = 0; // org B: client, tracker recorded

const INPUTS_A = {
  compCount: 3,
  comp1SalePriceCents: 30_000_000,
  comp2SalePriceCents: 32_000_000,
  comp3SalePriceCents: 35_000_000,
  avmValueCents: 33_000_000,
  askingPriceCents: 28_000_000,
  targetMarginPct: 15,
  rehabEstimateCents: 1_500_000,
  closingCostCents: 600_000,
};
const INPUTS_B = { compCount: 0, avmValueCents: 51_000_000, askingPriceCents: 45_000_000, targetMarginPct: 10 };
const REVIEW = new Date(Date.now() + 60 * 86_400_000).toISOString();
const ACK = "2026-11-03T15:00:00.000Z";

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
async function deskApp(organizationId: number) {
  const { default: r } = await import("../../server/routes-agent-own-book-decision");
  return withSession(organizationId, (a) => a.use("/api/agent-investor", r));
}
async function bhApp(organizationId: number) {
  const { default: bnh } = await import("../../server/routes-buy-and-hold-underwriting");
  return withSession(organizationId, (a) => a.use("/api/buy-and-hold", bnh));
}

async function q<T = Record<string, unknown>>(text: ReturnType<typeof import("drizzle-orm").sql>): Promise<T[]> {
  const { db } = await import("../../server/db");
  const r = await db.execute(text);
  return (r as unknown as { rows: T[] }).rows;
}

async function seedProperty(organizationId: number, label: string): Promise<number> {
  const { sql } = await import("drizzle-orm");
  const rows = await q<{ id: number }>(sql`
    INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address)
    VALUES (${organizationId}, ${`${tag}-${label}`}, 'Travis', 'TX', '0.3', 'prospect', ${`${label} Elm St`}) RETURNING id`);
  return rows[0].id;
}

async function seedDeal(
  organizationId: number,
  propertyId: number,
  f: { book?: string | null; side?: string | null; ack?: string | null; doc?: string | null; deleted?: boolean },
): Promise<number> {
  const { sql } = await import("drizzle-orm");
  const rows = await q<{ id: number }>(sql`
    INSERT INTO deals (organization_id, property_id, type, status, deal_book, dual_agency_side, disclosure_acknowledged_at, disclosure_doc_ref)
    VALUES (${organizationId}, ${propertyId}, 'acquisition', ${f.deleted ? "deleted" : "negotiating"}, ${f.book ?? null}, ${f.side ?? null},
            ${f.ack ? new Date(f.ack) : null}, ${f.doc ?? null})
    RETURNING id`);
  return rows[0].id;
}

async function counts(): Promise<string> {
  const { sql } = await import("drizzle-orm");
  const rows = await q(sql`
    SELECT (SELECT count(*)::int FROM decision_snapshots WHERE organization_id IN (${orgA}, ${orgB})) AS d,
           (SELECT count(*)::int FROM scenarios WHERE organization_id IN (${orgA}, ${orgB})) AS s,
           (SELECT string_agg(concat_ws('|', id, deal_book, dual_agency_side, disclosure_acknowledged_at, disclosure_doc_ref, updated_at), ',' ORDER BY id)
              FROM deals WHERE organization_id IN (${orgA}, ${orgB})) AS deals`);
  return JSON.stringify(rows[0]);
}

const desk = async (orgId: number, propertyId: unknown) => {
  const { paxGetAgentOwnBookDecision } = await import("../../server/ai/agentInvestorTools");
  return paxGetAgentOwnBookDecision(orgId, { property_id: propertyId });
};
const agency = async (orgId: number, dealId: unknown) => {
  const { paxGetDualAgencyRecord } = await import("../../server/ai/agentInvestorTools");
  return paxGetDualAgencyRecord(orgId, { deal_id: dealId });
};

describe.runIf(realDbAvailable)("agent-investor Pax reads — real database, real desk", () => {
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

    dealOwn = await seedDeal(orgA, propA, { book: "own_investment", side: "dual", ack: ACK, doc: `${tag}-disclosure-ref` });
    dealUntagged = await seedDeal(orgA, propA2, {});
    dealRemoved = await seedDeal(orgA, propA2, { book: "client", side: "seller", deleted: true });
    dealB = await seedDeal(orgB, propB, { book: "client", side: "buyer", ack: ACK, doc: `${tag}-b-private-ref` });

    const ra = await request(await deskApp(orgA)).post("/api/agent-investor/own-book/decide").send({
      propertyId: propA,
      dealId: dealOwn,
      inputs: INPUTS_A,
      kind: "acquire",
      choice: "Buy it for my own book",
      rationale: "Spread to the comp median clears my margin after rehab.",
      reviewDueAt: REVIEW,
    });
    expect(ra.status, JSON.stringify(ra.body)).toBe(200);
    deskA = ra.body;

    const rb = await request(await deskApp(orgB)).post("/api/agent-investor/own-book/decide").send({
      propertyId: propB,
      inputs: INPUTS_B,
      kind: "offer",
      choice: `${tag} Other account's call`,
      rationale: `${tag} other account's private rationale`,
      reviewDueAt: null,
    });
    expect(rb.status, JSON.stringify(rb.body)).toBe(200);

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
    const { pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    if (orgA) {
      await q(sql`DELETE FROM deals WHERE organization_id IN (${orgA}, ${orgB})`);
      await q(sql`DELETE FROM organizations WHERE id IN (${orgA}, ${orgB})`);
    }
    await pool.end().catch(() => undefined);
  });

  it("1. the own-book decision the desk froze is returned, with its scenario's figures and every input's recorded origin", async () => {
    const out = await desk(orgA, propA);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const d = out.data.decision as any;
    expect(d).toMatchObject({
      id: deskA.decisionId,
      strategyPack: "agent_investor",
      kind: "acquire",
      choice: "Buy it for my own book",
      rationale: "Spread to the comp median clears my margin after rehab.",
    });
    expect(new Date(d.reviewDueAt).toISOString()).toBe(REVIEW);

    // The figures are what the desk computed and returned — not a recomputation here.
    expect(d.scenario.engineId).toBe("agent_own_book_valuation");
    expect(d.scenario.scenarioId).toBe(deskA.scenarioId);
    expect(d.scenario.predicted).toEqual(deskA.metrics);
    const m = (id: string) => deskA.metrics.find((x) => x.id === id)!.value;
    expect(d.scenario).toMatchObject({
      estimatedValueCents: m("estimated_value"),
      estimatedValueLowCents: m("estimated_value_low"),
      estimatedValueHighCents: m("estimated_value_high"),
      maxAllowableOfferCents: m("max_allowable_offer"),
      expectedProfitAtAskCents: m("profit"),
    });
    // Comp median 32,000,000 and AVM 33,000,000 average to 32,500,000; range is the lowest to the highest figure.
    expect(d.scenario.estimatedValueCents).toBe(32_500_000);
    expect(d.scenario.estimatedValueLowCents).toBe(30_000_000);
    expect(d.scenario.estimatedValueHighCents).toBe(35_000_000);

    const byKey = Object.fromEntries(d.inputs.map((i: any) => [i.key, i]));
    expect(byKey.comp_1_sale_price).toMatchObject({ value: 30_000_000, origin: "user", operatorProvided: true });
    expect(byKey.comp_3_sale_price).toMatchObject({ value: 35_000_000, origin: "user", operatorProvided: true });
    expect(byKey.avm_value).toMatchObject({ value: 33_000_000, origin: "user", operatorProvided: true });
    expect(byKey.asking_price).toMatchObject({ value: 28_000_000, origin: "user", operatorProvided: true });
    expect(byKey.target_margin).toMatchObject({ value: 15, origin: "user", operatorProvided: true });
    expect(byKey.value_estimate).toMatchObject({ value: 32_500_000, origin: "derived", operatorProvided: false });
    expect(byKey.valuation_classification).toMatchObject({ value: "estimate", origin: "derived" });
    expect(String(d.inputsStatement)).toMatch(/not a licensed valuation/);
    expect(String(out.data.coverage)).toMatch(/Nothing was fetched/);
  });

  it("2. org isolation: another account's property reads as nothing recorded in this account, and its call appears nowhere", async () => {
    const cross = await desk(orgA, propB);
    expect(cross.ok).toBe(true);
    if (!cross.ok) return;
    expect(cross.data.decision).toBeNull();
    expect(String(cross.data.statement)).toMatch(/No own-book decision is recorded for this property in this account/);
    expect(JSON.stringify(cross)).not.toContain(tag);

    const own = await desk(orgB, propB);
    expect(own.ok && (own.data.decision as any).choice).toBe(`${tag} Other account's call`);
  });

  it("3. pack: a newer decision under another strategy never replaces the own-book one", async () => {
    const out = await desk(orgA, propA);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect((out.data.decision as any).choice).toBe("Buy it for my own book");
    expect(JSON.stringify(out)).not.toContain("Buy-and-hold newer");
  });

  it("4. the honest null, and a property number that is not one is refused in words", async () => {
    const out = await desk(orgA, propA2);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.data.decision).toBeNull();
    expect(String(out.data.statement)).toMatch(/do not reconstruct one/);

    for (const bad of ["12 Elm St", -3, 1.5, null, undefined]) {
      const r = await desk(orgA, bad);
      expect(r.ok, String(bad)).toBe(false);
      if (!r.ok) expect(r.refusal.what).toBe("That is not a property number");
    }
  });

  it("5. the dual-agency record comes back as recorded, an untagged deal is a client deal, and other accounts' or removed deals are refused", async () => {
    const own = await agency(orgA, dealOwn);
    expect(own.ok).toBe(true);
    if (!own.ok) return;
    expect(own.data).toMatchObject({ dealId: dealOwn, propertyId: propA, book: "own_investment" });
    expect(own.data.dualAgency).toMatchObject({ sideRepresented: "dual", disclosureDocumentReference: `${tag}-disclosure-ref` });
    expect(new Date((own.data.dualAgency as any).disclosureAcknowledgedAt).toISOString()).toBe(ACK);
    expect(String(own.data.coverage)).toMatch(/does not generate, send or e-sign/);
    expect(String(own.data.statement)).toMatch(/a field left empty was not recorded/);

    const untagged = await agency(orgA, dealUntagged);
    expect(untagged.ok).toBe(true);
    if (!untagged.ok) return;
    expect(untagged.data.book).toBe("client");
    expect(untagged.data.bookStatement).toBe("Not tagged; an untagged deal is a client deal.");
    expect(untagged.data.dualAgency).toEqual({ sideRepresented: null, disclosureAcknowledgedAt: null, disclosureDocumentReference: null });
    expect(String(untagged.data.statement)).toMatch(/No dual-agency disclosure is recorded on this deal/);

    for (const id of [dealB, dealRemoved]) {
      const r = await agency(orgA, id);
      expect(r.ok, String(id)).toBe(false);
      if (r.ok) continue;
      expect(r.refusal.what).toBe("No deal with that number is in this account");
      expect(JSON.stringify(r)).not.toContain(tag);
    }
    const b = await agency(orgB, dealB);
    expect(b.ok && (b.data.dualAgency as any).sideRepresented).toBe("buyer");

    const bad = await agency(orgA, "the Elm St deal");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.refusal.what).toBe("That is not a deal number");
  });

  it("6. the support twins return exactly what the chat tools return", async () => {
    const { executeTool } = await import("../../server/ai/tools");
    const { executeSupportTool } = await import("../../server/ai/supportAgent");
    const org = { id: orgA } as never;
    for (const [chat, twin, args] of [
      ["get_agent_own_book_decision", "get_agent_own_book_decision_view", { property_id: propA }],
      ["get_agent_own_book_decision", "get_agent_own_book_decision_view", { property_id: propB }],
      ["get_dual_agency_record", "get_dual_agency_record_view", { deal_id: dealOwn }],
      ["get_dual_agency_record", "get_dual_agency_record_view", { deal_id: dealB }],
    ] as const) {
      const a = await executeTool(chat, { ...args }, org, { origin: "chat" } as never);
      const b = await executeSupportTool(twin, { ...args }, org, undefined, { userId: USER_ID } as never);
      // Own records succeed; another account's deal is refused — the same way on both paths.
      expect(a.success, `${chat} ${JSON.stringify(args)}`).toBe(!("deal_id" in args && args.deal_id === dealB));
      expect(JSON.parse(JSON.stringify(b)), twin).toEqual(JSON.parse(JSON.stringify(a)));
    }
  });

  it("7. reading writes nothing", async () => {
    const before = await counts();
    await desk(orgA, propA);
    await desk(orgA, propB);
    await agency(orgA, dealOwn);
    await agency(orgA, dealB);
    expect(await counts()).toBe(before);
  });
});
