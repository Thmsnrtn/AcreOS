/**
 * GET /api/deals?type= filters the whole book, so its total and pages match
 * GET /api/deals/aggregates?type= above them. The page used to filter the 25
 * rows it had been sent. Real route, real database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("dealsListTypeFilterReadsTheBook.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `dtf${Date.now()}${Math.random().toString(36).slice(2, 7)}`;
let org = 0;
const routes: Array<{ path: string; args: unknown[] }> = [];
async function get(path: string, query: Record<string, string>): Promise<any> {
  const r = routes.find((x) => x.path === path)!;
  const res: any = { statusCode: 200 };
  res.status = (c: number) => ((res.statusCode = c), res);
  res.json = (b: unknown) => ((res.body = b), res);
  await (r.args.at(-1) as (q: unknown, s: unknown) => Promise<unknown>)({ query, params: {}, organization: { id: org }, organizationId: org }, res);
  return { status: res.statusCode, ...res.body };
}

describe.runIf(realDbAvailable)("the deals list by type (real database)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const s = await import("@shared/schema");
    const app: Record<string, unknown> = {};
    for (const m of ["get", "post", "patch", "put", "delete", "use"]) {
      app[m] = (path: string, ...args: unknown[]) => { if (m === "get") routes.push({ path, args }); };
    }
    (await import("../../server/routes-deals")).registerDealRoutes(app as never);
    org = (await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: tag }).returning())[0].id;
    const [p] = await db.insert(s.properties).values({ organizationId: org, apn: tag, county: "Shelby", state: "TN", sizeAcres: "5" }).returning();
    // Two dispositions, both older than 30 acquisitions: off the first page.
    const deal = (type: string, i: number) => ({ organizationId: org, propertyId: p.id, type, status: "negotiating", createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)) });
    await db.insert(s.deals).values([deal("disposition", 0), deal("disposition", 1), ...Array.from({ length: 30 }, (_, i) => deal("acquisition", 10 + i))]);
  });
  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    await db.execute(sql`DELETE FROM deals WHERE organization_id = ${org}`);
    await db.execute(sql`DELETE FROM properties WHERE organization_id = ${org}`);
    await db.execute(sql`DELETE FROM organizations WHERE id = ${org}`);
  });

  it("lists the type's own deals and totals, the same count as the header", async () => {
    const d = await get("/api/deals", { type: "disposition" });
    expect(d.data.map((x: { type: string }) => x.type)).toEqual(["disposition", "disposition"]);
    expect(d).toMatchObject({ total: 2, totalPages: 1 });
    expect((await get("/api/deals/aggregates", { type: "disposition" })).totals.totalDeals).toBe(2);
    expect(await get("/api/deals", { type: "acquisition", page: "2" })).toMatchObject({ total: 30, totalPages: 2 });
    expect((await get("/api/deals", {})).total).toBe(32);
  });

  it("refuses a type it does not know rather than ignoring it", async () => {
    expect((await get("/api/deals", { type: "nonsense" })).status).toBe(400);
  });
});
