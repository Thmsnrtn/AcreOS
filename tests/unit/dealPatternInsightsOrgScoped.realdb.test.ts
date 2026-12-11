/**
 * `POST /api/deal-patterns/insights/:matchId` derives insights for one saved
 * match — org-first, on a real database.
 *
 * Until 2026-12-10 the route passed `{ matchId }` where a PatternMatchResult
 * belongs, so `deriveInsights` threw on every call and the handler answered
 * 400 with the raw internal error text (G-1 internal review 2026-12-08, Info).
 * `deriveInsightsForMatch(orgId, matchId)` now loads the match and its pattern,
 * each predicated on `organizationId`. A mock cannot evaluate those WHERE
 * clauses, so this runs against Postgres.
 */
import { describe, it, expect, vi, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("dealPatternInsightsOrgScoped.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `dpi-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const orgs: number[] = [];

const FINGERPRINT = {
  property: { acreage: 10 },
  deal: { offerToAskRatio: 0.5, daysToClose: 30 },
  market: { pricePerAcre: 2000 },
};

describe.runIf(realDbAvailable)("deal-pattern insights are org-first (real database)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  async function seedOrg(n: string) {
    const { db } = await import("../../server/db");
    const s = await import("@shared/schema");
    const org = (await db.insert(s.organizations).values({ name: `${tag}${n}`, slug: `${tag}${n}`, ownerId: `${tag}${n}` } as any).returning())[0].id;
    orgs.push(org);
    const prop = (await db.insert(s.properties).values({ organizationId: org, apn: `REAL-${tag}-${n}`, county: "X", state: "TX", sizeAcres: "10", status: "prospect" } as any).returning())[0].id;
    const deal = (await db.insert(s.deals).values({ organizationId: org, propertyId: prop, type: "acquisition", status: "closed" } as any).returning())[0].id;
    const pattern = (await db.insert(s.dealPatterns).values({ organizationId: org, dealId: deal, fingerprint: FINGERPRINT, outcome: "success" } as any).returning())[0].id;
    return { org, pattern };
  }

  async function seedMatch(org: number, patternId: number) {
    const { db } = await import("../../server/db");
    const s = await import("@shared/schema");
    return (await db.insert(s.dealPatternMatches).values({
      organizationId: org,
      patternId,
      similarityScore: "0.9",
      matchedDimensions: { propertyMatch: 1, dealMatch: 1, sellerMatch: 0, marketMatch: 1 },
    } as any).returning())[0].id;
  }

  const insights = async (org: number, match: number) =>
    (await import("../../server/services/dealPatternCloning")).dealPatternCloningService.deriveInsightsForMatch(org, match);

  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { eq } = await import("drizzle-orm");
    const s = await import("@shared/schema");
    for (const o of orgs) {
      await db.delete(s.dealPatternMatches).where(eq(s.dealPatternMatches.organizationId, o)).catch(() => undefined);
      await db.delete(s.dealPatterns).where(eq(s.dealPatterns.organizationId, o)).catch(() => undefined);
      await db.delete(s.deals).where(eq(s.deals.organizationId, o)).catch(() => undefined);
      await db.delete(s.properties).where(eq(s.properties.organizationId, o)).catch(() => undefined);
      await db.delete(s.organizations).where(eq(s.organizations.id, o)).catch(() => undefined);
    }
  });

  it("the owning org gets insights computed from the pattern", async () => {
    const a = await seedOrg("a");
    const m = await seedMatch(a.org, a.pattern);
    const got = await insights(a.org, m);
    expect(got).not.toBeNull();
    expect(got!.recommendedOffer).toBe(2000 * 10 * 0.5);
    expect(got!.estimatedDaysToClose).toBe(30);
  });

  it("another org gets null for the same match id", async () => {
    const a = await seedOrg("b");
    const other = await seedOrg("c");
    const m = await seedMatch(a.org, a.pattern);
    expect(await insights(other.org, m)).toBeNull();
  });

  it("another org's match pointing at the CALLER's own pattern still yields null (the match predicate alone decides)", async () => {
    // Without this case the pattern predicate masks the match predicate: every
    // other cross-org case also fails the pattern lookup.
    const owner = await seedOrg("g");
    const caller = await seedOrg("h");
    const m = await seedMatch(owner.org, caller.pattern);
    expect(await insights(caller.org, m)).toBeNull();
  });

  it("a match whose pattern belongs to another org yields null, not that org's pattern", async () => {
    const a = await seedOrg("d");
    const foreign = await seedOrg("e");
    const m = await seedMatch(a.org, foreign.pattern);
    expect(await insights(a.org, m)).toBeNull();
  });

  it("an unknown match id yields null", async () => {
    const a = await seedOrg("f");
    expect(await insights(a.org, 2_000_000_000)).toBeNull();
  });
});
