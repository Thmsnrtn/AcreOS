/**
 * dealMachineFeedstock.test.ts — the deal machine's candidates are the org's
 * OWN tax-sale listings, inside the buy box the org already set, scored on
 * what was measured (PR 2; founder decision 2026-12-07 "converge").
 *
 * Driven through the real `matchOrgTaxListings` and the real Seller
 * Motivation Engine; only the database is mocked, and every WHERE it receives
 * is rendered with Drizzle's PgDialect so the assertions read the SQL that
 * would reach Postgres.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { getTableName, type SQL } from "drizzle-orm";

const dialect = new PgDialect();

const h = vi.hoisted(() => ({
  rows: {} as Record<string, Array<Record<string, unknown>>>,
  wheres: {} as Record<string, unknown[]>,
}));

vi.mock("../../server/utils/clock", () => ({
  clock: { now: () => new Date("2026-12-07T01:30:00Z"), nowMs: () => new Date("2026-12-07T01:30:00Z").getTime() },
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
        (h.wheres[table] ??= []).push(w);
        return chain;
      };
      chain.limit = async () => h.rows[table] ?? [];
      chain.then = (res: (v: unknown) => unknown) => Promise.resolve(h.rows[table] ?? []).then(res);
      return chain;
    },
    insert: () => {
      throw new Error("feedstock must not write");
    },
    update: () => {
      throw new Error("feedstock must not write");
    },
  },
}));

const ORG = 21;
const listing = (over: Record<string, unknown> = {}) => ({
  id: 1,
  organizationId: ORG,
  apn: "100-1",
  county: "Mohave",
  state: "AZ",
  status: "available",
  saleDate: "2026-12-20",
  taxYearsDelinquent: ["2023", "2024"],
  totalTaxOwed: "1800",
  totalAmountDue: "2100",
  minimumBid: "2100",
  openingBid: null,
  assessedValue: "15000",
  marketValue: null,
  acreage: "5",
  ownerIsOutOfState: null,
  ownerIsCorporate: false,
  ...over,
});

beforeEach(() => {
  h.rows = {
    target_counties: [{ name: "Mohave", state: "AZ", status: "active" }],
    territories: [],
    radar_configs: [],
    tax_sale_listings: [listing()],
    leads: [],
  };
  h.wheres = {};
});

async function run() {
  const { matchOrgTaxListings } = await import("../../server/services/dealMachineFeedstock");
  return matchOrgTaxListings(ORG);
}

describe("the buy box is the criteria the org already set", () => {
  it("no target counties, territories or radar criteria → no buy box, and no listing is read", async () => {
    h.rows.target_counties = [];
    expect(await run()).toEqual({ ok: false, reason: "no_buy_box" });
    expect(h.wheres.tax_sale_listings).toBeUndefined();
  });

  it("a paused or exhausted target county is not in the buy box", async () => {
    h.rows.target_counties = [{ name: "Mohave", state: "AZ", status: "paused" }];
    expect(await run()).toEqual({ ok: false, reason: "no_buy_box" });
  });

  it("territories and radar targetCriteria count as geography", async () => {
    h.rows.target_counties = [];
    h.rows.territories = [{ stateCode: "AZ", counties: ["Mohave"] }];
    expect((await run()).ok && (await run())).toMatchObject({ ok: true, matches: [{ listingId: 1 }] });
    h.rows.territories = [];
    h.rows.radar_configs = [{ targetCriteria: { states: ["az"] } }];
    expect(await run()).toMatchObject({ ok: true, matches: [{ listingId: 1 }] });
  });

  it("a listing outside the geography, acreage band or price ceiling does not match", async () => {
    h.rows.tax_sale_listings = [listing({ id: 2, county: "Yavapai" })];
    expect(await run()).toMatchObject({ ok: true, matches: [] });

    h.rows.radar_configs = [{ targetCriteria: { minAcres: 10 } }];
    h.rows.tax_sale_listings = [listing({ id: 3, acreage: "5" }), listing({ id: 4, acreage: null })];
    expect(await run()).toMatchObject({ ok: true, matches: [] });

    h.rows.radar_configs = [{ targetCriteria: { maxPrice: 2000 } }];
    h.rows.tax_sale_listings = [listing({ id: 5, minimumBid: "2100" }), listing({ id: 6, minimumBid: "1500", apn: "100-6" })];
    expect(await run()).toMatchObject({ ok: true, matches: [{ listingId: 6 }] });
  });
});

describe("candidates are the org's own, and not already its leads", () => {
  it("the listing read and the lead read both name the org", async () => {
    await run();
    const listingQ = dialect.sqlToQuery(h.wheres.tax_sale_listings[0] as SQL);
    expect(listingQ.sql).toMatch(/"tax_sale_listings"\."organization_id" = \$1/);
    expect(listingQ.params[0]).toBe(ORG);
    expect(listingQ.sql).toMatch(/"tax_sale_listings"\."status" = \$2/);
    const leadQ = dialect.sqlToQuery(h.wheres.leads[0] as SQL);
    expect(leadQ.sql).toMatch(/"leads"\."organization_id" = \$1/);
    expect(leadQ.params[0]).toBe(ORG);
  });

  it("a listing already among the org's leads (same state, county, APN) is skipped; same APN in another county is not", async () => {
    h.rows.tax_sale_listings = [listing({ id: 7, apn: "200-1" }), listing({ id: 8, apn: "200-2" })];
    h.rows.leads = [
      { apn: "200-1", county: "Mohave County", state: "az" },
      { apn: "200-2", county: "Yavapai", state: "AZ" },
    ];
    const r = await run();
    expect(r).toMatchObject({ ok: true });
    expect(r.ok && r.matches.map((m) => m.listingId)).toEqual([8]);
  });
});

describe("scored on measured signals only", () => {
  it("unknown signals are named, and the score has no factor for them", async () => {
    const r = await run();
    expect(r.ok).toBe(true);
    const m = r.ok ? r.matches[0] : null;
    expect(m?.unknownSignals).toEqual(
      expect.arrayContaining(["out-of-state owner", "ownership tenure", "permit activity", "county competition", "market value"]),
    );
    expect(m?.unknownSignals).not.toContain("years delinquent");
    expect(m?.unknownSignals).not.toContain("corporate owner");
    expect(m?.topSignals.join(" ")).not.toMatch(/Out-of-State|Year Owner|No Permit|Competition County/);
  });

  it("an out-of-state owner the import recorded is scored; one it did not record is not", async () => {
    h.rows.tax_sale_listings = [listing({ id: 9, ownerIsOutOfState: true })];
    const known = await run();
    h.rows.tax_sale_listings = [listing({ id: 9, ownerIsOutOfState: null })];
    const unknown = await run();
    const score = (r: Awaited<ReturnType<typeof run>>) => (r.ok ? r.matches[0].score : -1);
    expect(score(known)).toBeGreaterThan(score(unknown));
    expect(unknown.ok && unknown.matches[0].unknownSignals).toContain("out-of-state owner");
    expect(known.ok && known.matches[0].unknownSignals).not.toContain("out-of-state owner");
  });
});
