/**
 * dealMachineScoresOnlyMeasuredSignals.test.ts — the overnight run, now wired
 * (2026-12-07), scores a deal on what was measured and says what was not.
 *
 * The scorer used to read six fields `scraped_deals` does not have, through
 * `as any`, and default them: `ownershipYears: 3` ("3-Year Owner", +3),
 * `countyCompetitionLevel: "medium"` ("Medium-Competition County", +3) and
 * `hasRecentPermit: false` ("No Permit Activity", +5) — facts nobody measured,
 * written into a lead's score and notes. Driven here through the REAL
 * `runAutonomousDealMachineOnce` and the REAL Seller Motivation Engine, with
 * only the database mocked:
 *
 *   - the engine receives undefined for every signal the row lacks — never a
 *     guessed value — and the created lead's notes name those signals as
 *     unknown;
 *   - the engine awards "No Permit Activity" only for a known `false`;
 *   - the lead dedup read is scoped to the org being run (rendered SQL);
 *   - one org failing does not stop the next, and the run row counts it;
 *   - the follow-up engine stays quarantined: it enrols nothing.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { getTableName, type SQL } from "drizzle-orm";

const dialect = new PgDialect();

const h = vi.hoisted(() => ({
  orgs: [] as Array<{ id: number }>,
  deals: [] as Array<Record<string, unknown>>,
  rules: [] as Array<Record<string, unknown>>,
  failOrg: null as number | null,
  currentOrg: 0,
  inputs: [] as Array<Record<string, unknown>>,
  leadInserts: [] as Array<Record<string, unknown>>,
  leadReadWheres: [] as unknown[],
  runResult: null as Record<string, unknown> | null,
  otherInserts: [] as string[],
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
vi.mock("../../server/services/trust/ownerSuppression", () => ({
  stampOwnerSuppression: async (rows: unknown[]) => ({ rows, suppressedCount: 0 }),
}));
// The real engine, with its input recorded and the score lifted to "hot" so
// the lead-creation path runs; every FACTOR is still the real engine's.
vi.mock("../../server/services/sellerMotivationEngine", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/services/sellerMotivationEngine")>();
  return {
    ...real,
    computeSellerMotivationScore: (input: Parameters<typeof real.computeSellerMotivationScore>[0]) => {
      h.inputs.push({ ...input });
      return { ...real.computeSellerMotivationScore(input), score: 90, grade: "A" };
    },
  };
});
vi.mock("../../server/db", async () => {
  const { PgDialect: Dialect } = await import("drizzle-orm/pg-core");
  const render = new Dialect();
  const select = () => {
    let table = "";
    const chain: Record<string, unknown> = {};
    chain.from = (t: unknown) => {
      table = getTableName(t as never);
      return chain;
    };
    chain.where = (w: unknown) => {
      if (table === "leads") h.leadReadWheres.push(w);
      // The rules read is org-filtered; its first bound param is the org.
      if (table === "auto_bid_rules") h.currentOrg = Number(render.sqlToQuery(w as never).params[0]);
      return chain;
    };
    chain.orderBy = () => chain;
    const rows = () => {
      if (table === "organizations") return h.orgs;
      if (table === "scraped_deals") return h.deals;
      if (table === "auto_bid_rules") {
        if (h.failOrg !== null && h.currentOrg === h.failOrg) throw new Error("org read failed");
        return h.rules;
      }
      return [];
    };
    chain.limit = async () => rows();
    chain.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
      try {
        return Promise.resolve(rows()).then(res, rej);
      } catch (e) {
        return Promise.reject(e).then(res, rej);
      }
    };
    return chain;
  };
  return {
    db: {
      select,
      insert: (t: unknown) => {
        const name = getTableName(t as never);
        return {
          values: (v: Record<string, unknown>) => {
            if (name === "leads") h.leadInserts.push(v);
            else if (name !== "background_jobs") h.otherInserts.push(name);
            return { returning: async () => [{ id: 7 }] };
          },
        };
      },
      update: () => ({
        set: (v: Record<string, unknown>) => {
          h.runResult = (v.result as Record<string, unknown>) ?? h.runResult;
          return { where: async () => undefined };
        },
      }),
    },
  };
});

const deal = {
  id: 1,
  apn: "123-45",
  county: "Mohave",
  state: "AZ",
  sizeAcres: "5",
  ownerName: "Jane Doe",
  assessedValue: "12000",
  taxesOwed: "900",
  listPrice: null,
  distressFactors: { taxDelinquent: true, yearsDelinquent: 3 },
  distressScore: 70,
  scrapedAt: new Date("2026-12-07T00:00:00Z"),
};

beforeEach(() => {
  h.orgs = [{ id: 11 }];
  h.deals = [deal];
  h.rules = [{ id: 1, organizationId: 11, isActive: true, states: ["AZ"], counties: null, minAcres: null, maxAcres: null }];
  h.failOrg = null;
  h.inputs = [];
  h.leadInserts = [];
  h.leadReadWheres = [];
  h.runResult = null;
  h.otherInserts = [];
});

describe("the overnight run scores only what was measured", () => {
  it("unknown signals reach the engine as undefined, never as a guess", async () => {
    const { runAutonomousDealMachineOnce } = await import("../../server/jobs/autonomousDealMachine");
    await runAutonomousDealMachineOnce({ source: "test" });
    expect(h.inputs).toHaveLength(1);
    const input = h.inputs[0];
    expect(input).toMatchObject({ isTaxDelinquent: true, taxDelinquentYears: 3, taxDelinquentAmount: 900, assessedValue: 12000 });
    for (const unknown of ["ownershipYears", "hasRecentPermit", "countyCompetitionLevel", "isOutOfState", "lastSalePrice", "daysOnMarket"]) {
      expect(input[unknown], `${unknown} was given a value the row does not hold`).toBeUndefined();
    }
  });

  it("the created lead's notes name the unknown signals, and no invented factor", async () => {
    const { runAutonomousDealMachineOnce } = await import("../../server/jobs/autonomousDealMachine");
    await runAutonomousDealMachineOnce({ source: "test" });
    expect(h.leadInserts).toHaveLength(1);
    const notes = String(h.leadInserts[0].notes);
    expect(notes).toMatch(/Not known, so not scored: .*ownership tenure.*permit activity.*county competition/);
    expect(notes).not.toMatch(/Year Owner|Competition County|No Permit Activity/);
    expect(h.leadInserts[0].organizationId).toBe(11);
  });

  it("the engine awards 'No Permit Activity' only for a known false", async () => {
    const { computeSellerMotivationScore } = await vi.importActual<typeof import("../../server/services/sellerMotivationEngine")>(
      "../../server/services/sellerMotivationEngine",
    );
    const names = (i: Parameters<typeof computeSellerMotivationScore>[0]) => computeSellerMotivationScore(i).factors.map((f) => f.name);
    expect(names({ isTaxDelinquent: true })).not.toContain("No Permit Activity");
    expect(names({ isTaxDelinquent: true, hasRecentPermit: false })).toContain("No Permit Activity");
    expect(names({ isTaxDelinquent: true, hasRecentPermit: true })).not.toContain("No Permit Activity");
  });

  it("the lead dedup read is scoped to the org being run", async () => {
    const { runAutonomousDealMachineOnce } = await import("../../server/jobs/autonomousDealMachine");
    await runAutonomousDealMachineOnce({ source: "test" });
    expect(h.leadReadWheres.length).toBeGreaterThan(0);
    const q = dialect.sqlToQuery(h.leadReadWheres[0] as SQL);
    expect(q.sql).toMatch(/"leads"\."organization_id" = \$1/);
    expect(q.params[0]).toBe(11);
  });

  it("one org failing is isolated and counted; the next org still runs", async () => {
    h.orgs = [{ id: 11 }, { id: 12 }];
    h.failOrg = 11;
    const { runAutonomousDealMachineOnce } = await import("../../server/jobs/autonomousDealMachine");
    await runAutonomousDealMachineOnce({ source: "test" });
    expect(h.runResult).toMatchObject({ orgsProcessed: 1, orgsFailed: 1 });
    expect(Object.keys((h.runResult?.perOrg ?? {}) as object)).toEqual(["12"]);
  });

  it("the follow-up engine stays quarantined: no campaign, no enrolment", async () => {
    const { runAutonomousDealMachineOnce } = await import("../../server/jobs/autonomousDealMachine");
    await runAutonomousDealMachineOnce({ source: "test" });
    expect(h.otherInserts.filter((t) => t === "campaigns" || t === "campaign_leads")).toEqual([]);
  });
});
