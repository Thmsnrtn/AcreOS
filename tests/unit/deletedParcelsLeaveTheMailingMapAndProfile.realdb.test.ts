/**
 * A parcel or deal deleted through the product leaves the EDDM mailing map
 * and the context profile Pax reads.
 *
 * Deletion sets `status = 'deleted'` (storage.deleteProperty, which cascades
 * the property's deals). Two reads took every row:
 *
 *   - GET /api/outreach/mail/eddm/parcels drew deleted parcels on the
 *     mailing map, as parcels to mail around;
 *   - contextProfileService counted deleted properties and deals into the
 *     signals that pick the investor type and experience level (and the
 *     "Your N properties at a glance" widget copy), while its lead count
 *     already left deleted leads out.
 *
 * Every row is deleted through storage, never by writing the status.
 * Skips without ACREOS_REAL_DATABASE_URL.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: any, _res: any, next: any) => next() }));

useRealDb("deletedParcelsLeaveMapAndProfile");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const BBOX = "-97.76,30.24,-97.74,30.27";

describeReal("deleted parcels and deals leave the mailing map and the context profile (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let org = 0;
  let liveOrg = 0;
  let otherOrg = 0;
  const liveParcels: number[] = [];
  const deletedParcels: number[] = [];
  let otherOrgParcel = 0;

  const eddmApp = async (orgId: number) => {
    const { registerEddmRoutes } = await import("../../server/routes-eddm");
    const a = express();
    a.use(express.json());
    a.use((req: any, _res, next) => {
      req.organization = { id: orgId, name: "Mailing map", settings: {} };
      req.organizationId = orgId;
      req.user = { id: `mailing-map-${suffix}` };
      next();
    });
    registerEddmRoutes(a);
    return a;
  };

  beforeAll(async () => {
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    const { storage } = await import("../../server/storage");
    const newOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Mailing map ${tag} ${suffix}`, slug: `mailing-map-${tag}-${suffix}`, ownerId: `mailing-map-${tag}-${suffix}` })
          .returning()
      )[0].id as number;
    org = await newOrg("book");
    liveOrg = await newOrg("live");
    otherOrg = await newOrg("other");

    let n = 0;
    const newParcel = async (orgId: number) =>
      (
        await db
          .insert(schema.properties)
          .values({
            organizationId: orgId,
            apn: `MM-${suffix}-${++n}`,
            state: "TX",
            county: "Travis",
            sizeAcres: "5",
            status: "owned",
            latitude: String(30.25 + n / 10_000),
            longitude: String(-97.75 - n / 10_000),
          } as any)
          .returning()
      )[0].id as number;
    const newDeal = async (orgId: number, propertyId: number) =>
      db.insert(schema.deals).values({ organizationId: orgId, propertyId, type: "acquisition", status: "negotiating" } as any);

    // The book: 4 live parcels, and 8 parcels deleted through storage — six
    // of them carried a deal, which deleteProperty's cascade deletes too.
    for (let i = 0; i < 4; i++) liveParcels.push(await newParcel(org));
    for (let i = 0; i < 8; i++) {
      const id = await newParcel(org);
      if (i < 6) await newDeal(org, id);
      deletedParcels.push(id);
    }
    for (const id of deletedParcels) await storage.deleteProperty(id, org);

    // Control: an org whose 6 parcels and 4 deals are all live.
    for (let i = 0; i < 6; i++) {
      const id = await newParcel(liveOrg);
      if (i < 4) await newDeal(liveOrg, id);
    }
    // Another org's parcel inside the same box.
    otherOrgParcel = await newParcel(otherOrg);

    // Premise: deleted the way the product deletes — by status, not deleted_at.
    const { inArray } = await import("drizzle-orm");
    const rows = await db.select().from(schema.properties).where(inArray(schema.properties.id, deletedParcels));
    expect(rows).toHaveLength(8);
    for (const r of rows) {
      expect(r.status).toBe("deleted");
      expect(r.deletedAt).toBeNull();
    }
    const cascaded = await db.select().from(schema.deals).where(inArray(schema.deals.propertyId, deletedParcels));
    expect(cascaded).toHaveLength(6);
    for (const d of cascaded) expect(d.status).toBe("deleted");
  });

  afterAll(async () => {
    if (!db) return;
    const { inArray } = await import("drizzle-orm");
    const orgs = [org, liveOrg, otherOrg].filter(Boolean);
    await db.delete(schema.deals).where(inArray(schema.deals.organizationId, orgs));
    await db.delete(schema.properties).where(inArray(schema.properties.organizationId, orgs));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgs));
  });

  it("the EDDM parcel overlay draws the live parcels only", async () => {
    const res = await request(await eddmApp(org)).get(`/api/outreach/mail/eddm/parcels?bbox=${BBOX}`);
    expect(res.status).toBe(200);
    const ids = (res.body.features as Array<{ id: number }>).map((f) => f.id).sort((a, b) => a - b);
    expect(ids).toEqual([...liveParcels].sort((a, b) => a - b));
    expect(res.body.total).toBe(4);
    for (const id of deletedParcels) expect(ids).not.toContain(id);
  });

  it("control: another org's parcel in the same box never appears", async () => {
    const res = await request(await eddmApp(org)).get(`/api/outreach/mail/eddm/parcels?bbox=${BBOX}`);
    expect((res.body.features as Array<{ id: number }>).map((f) => f.id)).not.toContain(otherOrgParcel);
  });

  it("the context profile counts live parcels and deals only", async () => {
    const { contextProfileService } = await import("../../server/services/contextProfile");
    const profile = await contextProfileService.buildProfile(org);
    // 4 live parcels, 0 live deals, 0 leads: total 4 — a new investor and a
    // beginner. Counting the 8 deleted parcels and 6 cascaded deals read as a
    // fix-and-flip investor at intermediate level.
    expect(profile.investorType).toBe("new_investor");
    expect(profile.experienceLevel).toBe("beginner");
  });

  it("control: live parcels and deals still count", async () => {
    const { contextProfileService } = await import("../../server/services/contextProfile");
    const profile = await contextProfileService.buildProfile(liveOrg);
    // 6 live parcels + 4 live deals: total 10, deals > 3.
    expect(profile.investorType).toBe("fix_and_flip");
    expect(profile.experienceLevel).toBe("intermediate");
  });
});
