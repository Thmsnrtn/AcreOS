/**
 * Open deals come to one figure, whichever screen adds them up (2027-01-01).
 *
 * Today read the offer alone, the Deals header the agreed price alone, and the
 * Deals card the offer first, so one book of three deals came to $30K, $12K
 * and $30,000. Each figure below is asked for the way its screen asks, on one
 * book in a real database; the Deals header's own rendering is in
 * pipelineFunnelCountsEveryLead.test.tsx.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { dealValueCents, openDealsValue } from "@shared/deals/dealValue";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("openDealsAreWorthOneFigure.realdb.test.ts");
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: unknown, _res: unknown, next: () => void) => next() }));
// The headline's AI composition stays off; the template is deterministic.
vi.mock("../../server/services/aiRouter", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, routeAITask: async () => { throw new Error("no provider (test)"); } };
});

const tag = `odv-${randomUUID().slice(0, 8)}`;

describe("what one deal is worth", () => {
  it("is the agreed price, else the offer, else not known yet", () => {
    expect(dealValueCents({ acceptedAmount: "12000.00", offerAmount: "10000.00" })).toBe(1_200_000);
    expect(dealValueCents({ acceptedAmount: null, offerAmount: "10000.50" })).toBe(1_000_050);
    expect(dealValueCents({ acceptedAmount: "0.00", offerAmount: 10000 })).toBe(1_000_000);
    for (const none of [{}, { acceptedAmount: null, offerAmount: null }, { acceptedAmount: "0", offerAmount: "0.00" }, { offerAmount: "abc" }]) {
      expect(dealValueCents(none), JSON.stringify(none)).toBeNull();
    }
  });
});

describe.runIf(realDbAvailable)("every screen adds up the same open deals", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
  let app: express.Express;
  let orgId = 0;
  let parcelId = 0;

  // $12,000 agreed over a $10,000 offer, two $10,000 offers, one not priced yet.
  const OPEN = [
    { status: "accepted", offerAmount: "10000", acceptedAmount: "12000" },
    { status: "offer_sent", offerAmount: "10000", acceptedAmount: null },
    { status: "offer_sent", offerAmount: "10000", acceptedAmount: "0" },
    { status: "negotiating", offerAmount: null, acceptedAmount: null },
  ];
  const NOT_OPEN = [
    { status: "closed", offerAmount: "70000", acceptedAmount: "71000" },
    { status: "cancelled", offerAmount: "80000", acceptedAmount: null },
    { status: "deleted", offerAmount: "90000", acceptedAmount: null },
  ];

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const s = await import("@shared/schema");
    const [org] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning();
    orgId = org.id;
    const [parcel] = await db.insert(s.properties).values({ organizationId: orgId, apn: tag, county: "Test", state: "AZ", sizeAcres: "1" } as never).returning();
    parcelId = parcel.id;
    await db.insert(s.deals).values([...OPEN, ...NOT_OPEN].map((d) => ({ organizationId: orgId, propertyId: parcelId, type: "acquisition", ...d })) as never);

    const { default: today } = await import("../../server/routes-today");
    const { registerDealRoutes } = await import("../../server/routes-deals");
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { organization: org, organizationId: orgId, user: { id: `${tag}-o` } });
      next();
    });
    app.use("/api/today", today);
    registerDealRoutes(app);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    if (orgId) {
      await deleteOrgRows(db, [orgId]);
      await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
    }
    await pool.end();
  });

  it("Today's cash strip, and the last point of its line", async () => {
    const res = await request(app).get("/api/today?tz=0");
    expect(res.status).toBe(200);
    expect(res.body.cash).toMatchObject({ openDealsValue: 32000, openDealsCount: 4 });
    expect(res.body.cash.openDealsValueHistory.at(-1)).toBe(32000);
  });

  it("the Deals card, which also says one deal has no price", async () => {
    const res = await request(app).get("/api/deals/aggregates");
    expect(res.status).toBe(200);
    expect(res.body.totals).toMatchObject({ totalPipelineValue: 32000, openWithoutPriceCount: 1, closedValue: 71000 });
  });

  it("the rows the Deals header reads", async () => {
    const res = await request(app).get("/api/deals?page=1&pageSize=100");
    expect(res.status).toBe(200);
    const rows = Array.isArray(res.body) ? res.body : res.body.data;
    expect(openDealsValue(rows)).toEqual({ count: 4, cents: 3_200_000, withoutPrice: 1 });
  });

  it("Reports, Pax and the connected-assistant summary", async () => {
    const { storage } = await import("../../server/storage");
    const pipeline = await storage.getPipelineValue(orgId);
    expect(pipeline.totalValue).toBe(32000);
    const { dealsByStage } = await storage.getDealMetrics(orgId, { startDate: new Date(0), endDate: new Date() });
    expect(Object.fromEntries(dealsByStage.map((d: { stage: string; value: number }) => [d.stage, d.value]))).toEqual({
      accepted: 12000, offer_sent: 20000, negotiating: 0, closed: 71000, cancelled: 0,
    });
    const { paxBookContext } = await import("../../server/storage/paxBookContext");
    expect((await paxBookContext(orgId, new Date(0))).deals.totalPipelineValue).toBe(32000);
    const { mcpBookCounts } = await import("../../server/storage/mcpBookReads");
    expect((await mcpBookCounts(orgId)).dealPipelineValue).toBe(32000);
  });

  it("the database's copy of the rule answers as the shared one does, deal by deal", async () => {
    const { db } = await import("../../server/db");
    const { deals } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    const { dealValueCentsSql } = await import("../../server/storage/dealValueSql");
    const odd = [
      { acceptedAmount: "-5", offerAmount: "700.25" },
      { acceptedAmount: "0.01", offerAmount: "700" },
      { acceptedAmount: null, offerAmount: "-1" },
    ];
    await db.insert(deals).values(odd.map((d) => ({ organizationId: orgId, propertyId: parcelId, type: "acquisition", status: "deleted", ...d })) as never);
    const rows = await db
      .select({ acceptedAmount: deals.acceptedAmount, offerAmount: deals.offerAmount, cents: dealValueCentsSql() })
      .from(deals)
      .where(eq(deals.organizationId, orgId));
    expect(rows).toHaveLength(OPEN.length + NOT_OPEN.length + odd.length);
    for (const row of rows) expect(row.cents === null ? null : Number(row.cents), JSON.stringify(row)).toBe(dealValueCents(row));
  });
});
