/**
 * DEFECT-0235 — a reopened deal's market-network contribution is retracted,
 * by MARKING it, never by deleting it (founder ruling 2026-12-17, item 7).
 * Against a REAL database: the predicate is a WHERE clause on a jsonb key,
 * and a mock cannot evaluate one. SYNTHETIC data, in a county name unique to
 * this run, removed afterwards.
 *
 * Every contribution here goes through the production entry
 * (contributeClosedDealToNetwork) and every retraction through the one joint
 * function the reopen, Close & Carry and close re-judgement paths call
 * (retractClosedSale).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("networkContributionRetractedOnReopen.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `ncr${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const COUNTY = `Retract${tag}`;
const STAGED_COUNTY = `Staged${tag}`;
const STATE = "TX";
const orgIds: number[] = [];
/** Staging rows belong to the system org (id 1); a database built from the repo may not have it. */
let createdSystemOrg = false;
const dealsByOrg = new Map<number, number[]>();

async function closedDisposition(orgId: number, county: string, ppa: number): Promise<number> {
  const { db } = await import("../../server/db");
  const { properties, deals } = await import("@shared/schema");
  const [p] = await db
    .insert(properties)
    .values({ organizationId: orgId, apn: `${tag}-${orgId}-${ppa}`, county, state: STATE, sizeAcres: "10" } as never)
    .returning();
  const [d] = await db
    .insert(deals)
    .values({ organizationId: orgId, propertyId: p.id, type: "disposition", status: "closed", acceptedAmount: String(ppa * 10) } as never)
    .returning();
  dealsByOrg.set(orgId, [...(dealsByOrg.get(orgId) ?? []), d.id]);
  return d.id;
}

async function networkRows(county: string) {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql`
    SELECT id, economic_data->>'dealKey' AS deal_key, economic_data->>'retractedAt' AS retracted_at
    FROM market_metrics
    WHERE organization_id IS NULL AND county = ${county} AND state = ${STATE} AND period_type = 'transaction'
    ORDER BY id`);
  return (r as unknown as { rows: Array<{ id: number; deal_key: string; retracted_at: string | null }> }).rows;
}

async function stagedEntries(county: string): Promise<Array<Record<string, unknown>>> {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql`
    SELECT value FROM agent_memory
    WHERE agent_type = 'market_network' AND key = ${`staging_${county}_${STATE}`}`);
  const rows = (r as unknown as { rows: Array<{ value: { entries?: Array<Record<string, unknown>> } }> }).rows;
  return rows[0]?.value?.entries ?? [];
}

describe.runIf(realDbAvailable)("DEFECT-0235 — a reopened deal leaves the market network, marked not deleted", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    for (let i = 0; i < 6; i++) {
      const [org] = await db
        .insert(organizations)
        .values({ name: `${tag}-${i}`, slug: `${tag}-${i}`, ownerId: `${tag}-o${i}`, settings: { crossOrgLearningConsent: true } } as never)
        .returning();
      orgIds.push(org.id);
    }
    // After the serial inserts, so an explicit id can never collide with one
    // the sequence hands out to this test's own orgs.
    const { sql } = await import("drizzle-orm");
    const { SYSTEM_ORG_ID } = await import("@shared/tenancy/systemOrg");
    const r = await db.execute(sql`
      INSERT INTO organizations (id, name, slug, owner_id)
      VALUES (${SYSTEM_ORG_ID}, ${`${tag}-system`}, ${`${tag}-system`}, ${`${tag}-system`})
      ON CONFLICT (id) DO NOTHING
      RETURNING id`);
    createdSystemOrg = ((r as unknown as { rows: unknown[] }).rows ?? []).length > 0;
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    for (const county of [COUNTY, STAGED_COUNTY]) {
      await db.execute(sql`DELETE FROM market_metrics WHERE organization_id IS NULL AND county = ${county}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM agent_memory WHERE agent_type = 'market_network' AND key = ${`staging_${county}_${STATE}`}`).catch(() => undefined);
    }
    if (createdSystemOrg) {
      const { SYSTEM_ORG_ID } = await import("@shared/tenancy/systemOrg");
      await db.execute(sql`DELETE FROM organizations WHERE id = ${SYSTEM_ORG_ID} AND slug = ${`${tag}-system`}`).catch(() => undefined);
    }
    for (const orgId of orgIds) {
      await db.execute(sql`DELETE FROM transaction_training WHERE contributor_org_id = ${orgId}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM deals WHERE organization_id = ${orgId}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM properties WHERE organization_id = ${orgId}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}`).catch(() => undefined);
    }
    await pool.end();
  });

  it("five operators' closes are served; one reopen withdraws the figure, and the row stays, marked", async () => {
    const { contributeClosedDealToNetwork, getNetworkCompsForCounty, retractClosedSale, closedSaleDealKey } = await import(
      "../../server/services/marketNetworkContributor"
    );
    const five = orgIds.slice(0, 5);
    for (const [i, orgId] of five.entries()) {
      const dealId = await closedDisposition(orgId, COUNTY, 1000 * (i + 1));
      await contributeClosedDealToNetwork(dealId, orgId);
    }
    expect(await networkRows(COUNTY)).toHaveLength(5);
    expect(await getNetworkCompsForCounty(COUNTY, STATE)).toMatchObject({ dataPoints: 5, medianPricePerAcre: 3000 });

    const reopenedOrg = five[4];
    const reopenedDeal = dealsByOrg.get(reopenedOrg)![0];
    expect(await retractClosedSale(reopenedOrg, reopenedDeal)).toEqual({ published: 1, staged: 0 });

    // Not served: four operators remain, under the floor.
    expect(await getNetworkCompsForCounty(COUNTY, STATE)).toBeNull();
    // Nothing deleted: all five rows remain, exactly one marked — the reopened deal's.
    const rows = await networkRows(COUNTY);
    expect(rows).toHaveLength(5);
    const marked = rows.filter((r) => r.retracted_at !== null);
    expect(marked.map((r) => r.deal_key)).toEqual([closedSaleDealKey(reopenedOrg, reopenedDeal)]);
  });

  it("retraction is idempotent: a second call marks nothing and keeps the first timestamp", async () => {
    const { retractClosedSale } = await import("../../server/services/marketNetworkContributor");
    const reopenedOrg = orgIds[4];
    const reopenedDeal = dealsByOrg.get(reopenedOrg)![0];
    const before = (await networkRows(COUNTY)).find((r) => r.retracted_at !== null)!;
    expect(await retractClosedSale(reopenedOrg, reopenedDeal)).toEqual({ published: 0, staged: 0 });
    const after = (await networkRows(COUNTY)).find((r) => r.id === before.id)!;
    expect(after.retracted_at).toBe(before.retracted_at);
  });

  it("a retracted contribution does not block the deal's next real close", async () => {
    const { contributeClosedDealToNetwork, getNetworkCompsForCounty } = await import("../../server/services/marketNetworkContributor");
    const reopenedOrg = orgIds[4];
    const reopenedDeal = dealsByOrg.get(reopenedOrg)![0];
    // Closed again: the retracted row is not "already contributed".
    const r = await contributeClosedDealToNetwork(reopenedDeal, reopenedOrg);
    expect(r.contributed).toBe(true);
    expect(await networkRows(COUNTY)).toHaveLength(6);
    expect(await getNetworkCompsForCounty(COUNTY, STATE)).toMatchObject({ dataPoints: 5 });
  });

  it("a staged (unpublished) entry is marked too, stops counting toward the cohort, and keeps its mark when flushed", async () => {
    const { contributeClosedDealToNetwork, retractClosedSale, closedSaleDealKey } = await import(
      "../../server/services/marketNetworkContributor"
    );
    const [a, b] = orgIds;
    const dealA = await closedDisposition(a, STAGED_COUNTY, 2000);
    expect((await contributeClosedDealToNetwork(dealA, a)).reason).toMatch(/\(1\/5 privacy threshold\)/);

    await retractClosedSale(a, dealA);
    const entries = await stagedEntries(STAGED_COUNTY);
    expect(entries).toHaveLength(1); // still there
    expect(entries[0]).toMatchObject({ dealKey: closedSaleDealKey(a, dealA) });
    expect(typeof entries[0].retractedAt).toBe("string");

    // The next operator's close counts only the live entries: 1 of 5, not 2.
    const dealB = await closedDisposition(b, STAGED_COUNTY, 2500);
    expect((await contributeClosedDealToNetwork(dealB, b)).reason).toMatch(/\(1\/5 privacy threshold\)/);

    // Four LIVE entries (B plus three more) with A's retracted one beside them:
    // still under the cohort floor, so nothing is published. Counting the
    // retracted entry would make five and publish one contribution early.
    for (const orgId of orgIds.slice(2, 5)) {
      const d = await closedDisposition(orgId, STAGED_COUNTY, 3000);
      expect((await contributeClosedDealToNetwork(d, orgId)).contributed).toBe(false);
    }
    expect(await networkRows(STAGED_COUNTY)).toHaveLength(0);

    // The fifth live contribution fills the cohort and the staging list flushes.
    const last = await closedDisposition(orgIds[5], STAGED_COUNTY, 3000);
    expect((await contributeClosedDealToNetwork(last, orgIds[5])).contributed).toBe(true);
    const published = await networkRows(STAGED_COUNTY);
    const flushedA = published.filter((r) => r.deal_key === closedSaleDealKey(a, dealA));
    expect(flushedA).toHaveLength(1);
    expect(flushedA[0].retracted_at).not.toBeNull();
    expect(published.filter((r) => r.retracted_at === null)).toHaveLength(5);
  });
});
