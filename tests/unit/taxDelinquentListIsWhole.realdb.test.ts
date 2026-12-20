/**
 * The tax-delinquent list's total, tiles and pages describe the WHOLE list.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 * `GET /api/tax-delinquent` pulled `limit × 4` rows from an offset of
 * `(page − 1) × limit`, filtered that window by risk, and returned the
 * window's size as `total`. The Tax page's "Total leads" tile showed that
 * number, so a book of 260 tax-delinquent leads read "200" (default limit 50),
 * and "Critical" / "Avg equity" were computed in the browser over the 50 rows
 * on screen while labelled as if they described the list. With a risk filter,
 * consecutive pages overlapped (page 2's window started inside page 1's).
 * `getLead(id)` re-read the top 200 and searched it, so a lead ranked 201st
 * answered 404 although it existed.
 *
 * This seeds 260 tagged leads (more than the old 200-row window), plus a
 * soft-deleted one and an untagged one, against a real Postgres, and reads
 * every figure back through the real service.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("taxDelinquentListIsWhole");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

const N = 260;
/** Every 4th lead is critical (3+ years delinquent); the rest are medium (1 year). */
const isCritical = (i: number) => i % 4 === 0;
/** Every 5th lead has an assessed value and tax owed, so a real equity figure. */
const hasEquity = (i: number) => i % 5 === 0;

describeReal("the tax-delinquent list reads the whole tagged book (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let pipeline: typeof import("../../server/services/taxDelinquentPipeline")["taxDelinquentPipeline"];
  let orgId = 0;
  let lowestRankedId = 0;
  let deletedId = 0;
  let expectedCritical = 0;
  let expectedAvgEquity: number | null = null;
  let expectedWithEquity = 0;

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    ({ taxDelinquentPipeline: pipeline } = await import("../../server/services/taxDelinquentPipeline"));

    const [org] = await db
      .insert(schema.organizations)
      .values({ name: `Tax list ${suffix}`, slug: `tax-list-${suffix}`, ownerId: `tax-list-owner-${suffix}` })
      .returning();
    orgId = org.id;

    const equities: number[] = [];
    const rows = [];
    for (let i = 0; i < N; i++) {
      const payload: Record<string, unknown> = {
        apn: `APN-${i}`,
        county: "Test",
        delinquentYears: isCritical(i) ? 3 : 1,
      };
      if (hasEquity(i)) {
        // value $100,000, owed $i×100 → equity (100000 − 100i) / 100000
        payload.propertyValueCents = 10_000_000;
        payload.delinquentAmount = String(i * 100);
        equities.push(Math.max(0, Math.min(100, Math.round(((10_000_000 - i * 10_000) / 10_000_000) * 100))));
      }
      if (isCritical(i)) expectedCritical++;
      rows.push({
        organizationId: orgId,
        firstName: "Owner",
        lastName: String(i),
        state: "TX",
        status: "new",
        // descending score: i = 0 ranks first, i = N − 1 ranks last
        score: N - i,
        tags: ["tax_delinquent"],
        notes: JSON.stringify(payload),
      });
    }
    const inserted = await db.insert(schema.leads).values(rows).returning({ id: schema.leads.id, lastName: schema.leads.lastName });
    lowestRankedId = inserted.find((r: { lastName: string }) => r.lastName === String(N - 1))!.id;
    expectedWithEquity = equities.length;
    expectedAvgEquity = Math.round(equities.reduce((a, b) => a + b, 0) / equities.length);

    const [deleted] = await db
      .insert(schema.leads)
      .values({
        organizationId: orgId, firstName: "Deleted", lastName: "Owner", state: "TX", status: "new",
        score: 10_000, tags: ["tax_delinquent"], notes: JSON.stringify({ delinquentYears: 5 }),
        deletedAt: new Date(),
      })
      .returning({ id: schema.leads.id });
    deletedId = deleted.id;
    // An untagged lead in the same org is not on the list.
    await db.insert(schema.leads).values({
      organizationId: orgId, firstName: "Plain", lastName: "Lead", state: "TX", status: "new", score: 9_999,
    });
  });

  afterAll(async () => {
    if (!db || !orgId) return;
    await db.delete(schema.leads).where(drizzle.eq(schema.leads.organizationId, orgId));
    await db.delete(schema.organizations).where(drizzle.eq(schema.organizations.id, orgId));
  });

  it("total is every tagged, live row — past the old 200-row window", async () => {
    const r = await pipeline.listDelinquentLeads({ organizationId: orgId });
    expect(r.total).toBe(N);
    expect(r.summary.total).toBe(N);
    expect(r.leads).toHaveLength(50);
  });

  it("the tiles' figures cover the whole list, not the page", async () => {
    const r = await pipeline.listDelinquentLeads({ organizationId: orgId });
    expect(r.summary.critical).toBe(expectedCritical);
    expect(r.summary.withEquity).toBe(expectedWithEquity);
    expect(r.summary.avgEquityPercent).toBe(expectedAvgEquity);
  });

  it("a risk filter counts and pages the whole filtered list without overlap", async () => {
    const pages: number[][] = [];
    for (let page = 1; page <= 4; page++) {
      const r = await pipeline.listDelinquentLeads({ organizationId: orgId, risk: "critical", limit: 20, page });
      expect(r.total).toBe(expectedCritical);
      expect(r.leads.every((l) => l.risk === "critical")).toBe(true);
      pages.push(r.leads.map((l) => l.id));
    }
    const all = pages.flat();
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(expectedCritical);
  });

  it("the last page holds the lowest-ranked lead", async () => {
    const r = await pipeline.listDelinquentLeads({ organizationId: orgId, limit: 50, page: Math.ceil(N / 50) });
    expect(r.leads.map((l) => l.id)).toContain(lowestRankedId);
  });

  it("getLead finds a lead ranked below 200", async () => {
    const lead = await pipeline.getLead(orgId, lowestRankedId);
    expect(lead?.id).toBe(lowestRankedId);
  });

  it("a soft-deleted lead is on neither the list nor getLead", async () => {
    const r = await pipeline.listDelinquentLeads({ organizationId: orgId, limit: 200 });
    expect(r.leads.map((l) => l.id)).not.toContain(deletedId);
    expect(await pipeline.getLead(orgId, deletedId)).toBeNull();
  });

  it("another org reads none of it", async () => {
    const r = await pipeline.listDelinquentLeads({ organizationId: orgId + 1_000_000 });
    expect(r.total).toBe(0);
    expect(await pipeline.getLead(orgId + 1_000_000, lowestRankedId)).toBeNull();
  });
});
