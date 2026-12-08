/**
 * dealMachineOvernightRun.test.ts — what one overnight run does, per org.
 *
 * (Was dealMachineScoresOnlyMeasuredSignals.test.ts in PR 1, which pinned the
 * scraped-deal scorer: unknowns undefined, named in a lead's notes. PR 2
 * removed that scorer — the machine no longer reads `scraped_deals` or
 * creates leads — and the same invariant now lives where scoring does:
 * dealMachineFeedstock.test.ts. The engine-level permit rule stays here.)
 *
 * Driven through the REAL `runAutonomousDealMachineOnce`, with the feedstock
 * service, the deal-feed engine and the database mocked:
 *   - each org's matches are recorded in ITS OWN slice of the run row;
 *   - the run creates no lead and enrols nothing (follow-up quarantined);
 *   - today's deal feed is generated only when the org has none yet, and the
 *     existence check names the org;
 *   - one org failing is isolated and counted; the next still runs.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { getTableName, type SQL } from "drizzle-orm";

const dialect = new PgDialect();

const h = vi.hoisted(() => ({
  orgs: [] as Array<{ id: number }>,
  feedToday: [] as Array<{ opportunities: unknown[] }>,
  feedWheres: [] as unknown[],
  generated: [] as number[],
  failOrg: null as number | null,
  matchesByOrg: {} as Record<number, unknown>,
  inserts: [] as string[],
  runResult: null as Record<string, unknown> | null,
}));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/orgOperating", () => ({ orgMayActFilter: () => undefined }));
vi.mock("../../server/services/paxControls", () => ({
  getPaxControls: async () => ({ stance: "ask_before_sending", paused: false, checkFailed: false }),
}));
vi.mock("../../server/services/emailService", () => ({
  emailService: { sendEmail: () => { throw new Error("the overnight run must not send"); } },
}));
vi.mock("../../server/services/atlasMemory", () => ({ getRelevantMemories: async () => [], formatMemoriesForContext: () => "" }));
vi.mock("../../server/services/dealMachineFeedstock", () => ({
  matchOrgTaxListings: async (orgId: number) => {
    if (orgId === h.failOrg) throw new Error("org read failed");
    return h.matchesByOrg[orgId] ?? { ok: false, reason: "no_buy_box" };
  },
}));
vi.mock("../../server/services/dealFeedEngine", () => ({
  generateDealFeed: async (orgId: number) => {
    h.generated.push(orgId);
    return [{}, {}, {}];
  },
}));
vi.mock("../../server/db", () => ({
  db: {
    select: () => {
      let table = "";
      const chain: Record<string, unknown> = {};
      chain.from = (t: unknown) => {
        table = getTableName(t as never);
        return chain;
      };
      chain.where = (w: unknown) => {
        if (table === "daily_deal_feed") h.feedWheres.push(w);
        return chain;
      };
      chain.orderBy = () => chain;
      const rows = () => (table === "organizations" ? h.orgs : table === "daily_deal_feed" ? h.feedToday : []);
      chain.limit = async () => rows();
      chain.then = (res: (v: unknown) => unknown) => Promise.resolve(rows()).then(res);
      return chain;
    },
    insert: (t: unknown) => {
      const name = getTableName(t as never);
      if (name !== "background_jobs") h.inserts.push(name);
      return { values: () => ({ returning: async () => [{ id: 7 }] }) };
    },
    update: () => ({
      set: (v: Record<string, unknown>) => {
        h.runResult = (v.result as Record<string, unknown>) ?? h.runResult;
        return { where: async () => undefined };
      },
    }),
  },
}));

const match = (listingId: number, score: number) => ({
  listingId, apn: `a-${listingId}`, county: "Mohave", state: "AZ", score, grade: "A", topSignals: ["Tax Delinquent"], unknownSignals: ["ownership tenure"],
});

beforeEach(() => {
  h.orgs = [{ id: 11 }, { id: 12 }];
  h.feedToday = [];
  h.feedWheres = [];
  h.generated = [];
  h.failOrg = null;
  h.matchesByOrg = {
    11: { ok: true, considered: 4, matches: [match(1, 91), match(2, 70)] },
  };
  h.inserts = [];
  h.runResult = null;
});

async function runOnce() {
  const { runAutonomousDealMachineOnce } = await import("../../server/jobs/autonomousDealMachine");
  await runAutonomousDealMachineOnce({ source: "test" });
  return h.runResult as Record<string, Record<string, Record<string, unknown>>>;
}

describe("one overnight run, per org", () => {
  it("each org's matches land in its own slice; an org with no buy box says so", async () => {
    const r = await runOnce();
    expect(r.perOrg["11"]).toEqual({ newDealsFound: 2, hotDealsFound: 1, leadsAutoEnrolled: 0, followUpsScheduled: 0 });
    expect(r.perOrgFeedstock["11"]).toMatchObject({ buyBox: "set", listingsConsidered: 4, feedOpportunities: 3 });
    expect((r.perOrgFeedstock["11"].matches as unknown[]).length).toBe(2);
    expect(r.perOrgFeedstock["12"]).toMatchObject({ buyBox: "none", matches: [] });
  });

  it("creates no lead, no campaign and no enrolment", async () => {
    await runOnce();
    expect(h.inserts).toEqual([]);
  });

  it("today's deal feed is built only when the org has none, and the check names the org", async () => {
    await runOnce();
    expect(h.generated).toEqual([11, 12]);
    const q = dialect.sqlToQuery(h.feedWheres[0] as SQL);
    expect(q.sql).toMatch(/"daily_deal_feed"\."organization_id" = \$1/);
    expect(q.params[0]).toBe(11);
    h.generated = [];
    h.feedToday = [{ opportunities: [{}, {}] }];
    const r = await runOnce();
    expect(h.generated).toEqual([]);
    expect(r.perOrgFeedstock["11"]).toMatchObject({ feedOpportunities: 2 });
  });

  it("one org failing is isolated and counted; the next org still runs", async () => {
    h.failOrg = 11;
    const r = await runOnce();
    expect(r).toMatchObject({ orgsProcessed: 1, orgsFailed: 1 });
    expect(Object.keys(r.perOrg)).toEqual(["12"]);
  });
});

describe("the engine awards a factor only for what was measured", () => {
  it("'No Permit Activity' needs hasRecentPermit === false", async () => {
    const { computeSellerMotivationScore } = await import("../../server/services/sellerMotivationEngine");
    const names = (i: Parameters<typeof computeSellerMotivationScore>[0]) => computeSellerMotivationScore(i).factors.map((f) => f.name);
    expect(names({ isTaxDelinquent: true })).not.toContain("No Permit Activity");
    expect(names({ isTaxDelinquent: true, hasRecentPermit: false })).toContain("No Permit Activity");
    expect(names({ isTaxDelinquent: true, hasRecentPermit: true })).not.toContain("No Permit Activity");
  });
});
