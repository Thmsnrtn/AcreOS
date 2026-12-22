/**
 * The county page's tiles count what they say, on a real database.
 *
 * "Delinquent leads" counted every lead in the county, deleted ones too, plus
 * every lead in the state with no county. "Worksheet items" counted only lots
 * with a bid amount, which is written when a lot is won. This drives the real
 * route, and holds the delinquent tile to the list it links to.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("countySummaryTilesCountWhatTheySay.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `cst${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
const orgs: number[] = [];

async function summary(orgId: number, county: string): Promise<any> {
  const router = (await import("../../server/routes-tax-researcher")).default as any;
  const layer = router.stack.find((l: any) => l.route?.path === "/county-summary" && l.route.methods.get);
  const res: any = { statusCode: 200 };
  res.status = (c: number) => ((res.statusCode = c), res);
  res.json = (b: unknown) => ((res.body = b), res);
  await layer.route.stack.at(-1).handle({ query: { state: "tn", county }, organization: { id: orgId } }, res);
  expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

describe.runIf(realDbAvailable)("county page tiles (real database)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const s = await import("@shared/schema");
    for (const k of ["a", "b"]) {
      const [o] = await db.insert(s.organizations).values({ name: `${tag}-${k}`, slug: `${tag}-${k}`, ownerId: `${tag}-${k}` }).returning();
      orgs.push(o.id);
    }
    const [org, other] = orgs;
    const lead = (extra: Partial<typeof s.leads.$inferInsert>) => ({ organizationId: org, firstName: "Pat", lastName: tag, state: "TN", ...extra });
    const listed = ["tax_delinquent"];
    await db.insert(s.leads).values([
      lead({ county: "Shelby", tags: listed }),
      lead({ county: "Shelby County", tags: [...listed, "Shelby County"] }),
      lead({ county: "Shelby", tags: listed, deletedAt: new Date() }), // deleted
      lead({ county: "Shelby" }), // never on a delinquent list
      lead({ county: null, tags: listed }), // county not on file
      lead({ county: "Knox", tags: listed }),
      lead({ county: "Shelby", state: "AL", tags: listed }),
      lead({ organizationId: other, county: "Shelby", tags: listed }),
    ]);
    const lot = (i: number, extra: Partial<typeof s.taxSaleListings.$inferInsert> = {}) => ({
      organizationId: org, apn: `${tag}-${i}`, county: "Shelby", state: "TN", saleType: "deed", ...extra,
    });
    await db.insert(s.taxSaleListings).values([
      lot(1), lot(2), lot(3, { bidAmount: "1200.00" }), lot(4, { county: "Knox" }), lot(5, { organizationId: other }),
    ]);
  });

  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    for (const org of orgs) {
      await db.execute(sql`DELETE FROM tax_sale_listings WHERE organization_id = ${org}`);
      await db.execute(sql`DELETE FROM leads WHERE organization_id = ${org}`);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${org}`);
    }
  });

  it("delinquent leads are the live leads on the tax-delinquent list, in that county", async () => {
    expect((await summary(orgs[0], "Shelby")).delinquentLeadsCount).toBe(2);
    expect((await summary(orgs[0], "Knox")).delinquentLeadsCount).toBe(1);
    expect((await summary(orgs[1], "Shelby County")).delinquentLeadsCount).toBe(1);
    // The list the tile opens holds the two, Knox's and the one with no county.
    const { taxDelinquentPipeline } = await import("../../server/services/taxDelinquentPipeline");
    expect((await taxDelinquentPipeline.listDelinquentLeads({ organizationId: orgs[0], stateCode: "TN" })).total).toBe(4);
  });

  it("worksheet items are every lot listed for the county, won or not", async () => {
    expect((await summary(orgs[0], "Shelby")).worksheetItemsCount).toBe(3);
    expect((await summary(orgs[1], "Shelby")).worksheetItemsCount).toBe(1);
  });
});
