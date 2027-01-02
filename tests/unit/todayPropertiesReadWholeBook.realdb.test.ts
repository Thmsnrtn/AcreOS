/**
 * DEFECT-0171 slice 15 — Today reads the WHOLE property book.
 *
 * GET /api/today loaded getProperties(), capped at 5000 rows NEWEST first,
 * and used it for the "Review listing" suggestions (the two listings
 * untouched longest), the brief's "Since the {address} deal" prefix (the
 * property of the org's FIRST close) and whether the org has any data. Past
 * 5000 properties the OLDEST were never seen — exactly the listings sitting
 * longest and the property of the first close.
 *
 * Seed: two old listings (2020), an old property whose deal was the org's
 * first close, and an old property under a live negotiation, all behind 5000
 * fresh properties, two of which are listings untouched for 45 days. Another
 * org holds an even older listing. Driven through the mounted router.
 *
 * Skips without ACREOS_REAL_DATABASE_URL.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("todayPropertiesReadWholeBook.realdb.test.ts");

const tag = `today-props-${randomUUID().slice(0, 8)}`;
const FRESH = 5000;
const DAY = 24 * 60 * 60 * 1000;
const ids = {
  a: 0,
  b: 0,
  c: 0,
  d: 0,
  oldListedA: 0,
  oldListedB: 0,
  freshListed: [] as number[],
  firstClose: 0,
  negotiating: 0,
  negotiatingDeal: 0,
  otherOrgListed: 0,
};

describe.runIf(realDbAvailable)("Today reads the whole property book (real DB)", () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 180_000 });
  let app: express.Express;

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, properties, deals } = await import("@shared/schema");
    const mk = async (suffix: string) =>
      (await db.insert(organizations).values({ name: `${tag}-${suffix}`, slug: `${tag}-${suffix}`, ownerId: `${tag}-${suffix}-o` } as never).returning())[0];
    const orgA = await mk("a");
    const orgB = await mk("b");
    const orgC = await mk("c");
    const orgD = await mk("d");
    ids.a = orgA.id;
    ids.b = orgB.id;
    ids.c = orgC.id;
    ids.d = orgD.id;

    const base = (orgId: number, apn: string) => ({ organizationId: orgId, apn, county: "Test", state: "TX", sizeAcres: "10" });
    const ins = async (v: Record<string, unknown>) => (await db.insert(properties).values(v as never).returning())[0].id as number;
    const old = new Date("2019-06-01T12:00:00Z");

    // The OLD rows — created long before the fresh 5000.
    ids.oldListedA = await ins({ ...base(ids.a, `${tag}-LA`), address: "1 Old Listing Ln, Town, TX", status: "listed", createdAt: old, updatedAt: new Date("2020-01-10T12:00:00Z") });
    ids.oldListedB = await ins({ ...base(ids.a, `${tag}-LB`), address: "2 Old Listing Ln, Town, TX", status: "listed", createdAt: old, updatedAt: new Date("2020-03-10T12:00:00Z") });
    ids.firstClose = await ins({ ...base(ids.a, `${tag}-FC`), address: "12 Oak Rd, Town, TX", status: "owned", createdAt: old });
    ids.negotiating = await ins({ ...base(ids.a, `${tag}-NG`), address: "7 Haggle Way, Town, TX", status: "under_contract", createdAt: old });
    // Another org's even older listing: never Org A's suggestion.
    ids.otherOrgListed = await ins({ ...base(ids.b, `${tag}-OB`), address: "9 Other Org Ave, Town, TX", status: "listed", createdAt: old, updatedAt: new Date("2019-07-01T12:00:00Z") });
    // Org C has only a soft-deleted property: no data. Org D has one old live property.
    await ins({ ...base(ids.c, `${tag}-DEL`), address: "3 Gone St", status: "deleted", createdAt: old });
    await ins({ ...base(ids.d, `${tag}-LIVE`), address: "4 Kept St", status: "owned", createdAt: old });

    // 5000 FRESH properties in front of them; two are listings untouched for 45 days.
    const t0 = Date.now();
    for (let start = 1; start <= FRESH; start += 1000) {
      const gs = Array.from({ length: Math.min(1000, FRESH - start + 1) }, (_, k) => start + k);
      await db.insert(properties).values(
        gs.map((g) => ({ ...base(ids.a, `${tag}-F${g}`), address: `${g} Fresh St, Town, TX`, status: "owned", createdAt: new Date(t0 + g * 1000) })) as never,
      );
    }
    for (const g of [1, 2]) {
      const [row] = await db
        .insert(properties)
        .values({ ...base(ids.a, `${tag}-FL${g}`), address: `${g} Fresh Listing St, Town, TX`, status: "listed", createdAt: new Date(t0 + (FRESH + g) * 1000), updatedAt: new Date(t0 - 45 * DAY) } as never)
        .returning();
      ids.freshListed.push(row.id);
    }

    // The org's FIRST close is on the old property; a later close is on a fresh one.
    const freshOne = (await db.select({ id: properties.id }).from(properties).where((await import("drizzle-orm")).eq(properties.apn, `${tag}-F1`)))[0].id;
    await db.insert(deals).values([
      { organizationId: ids.a, propertyId: ids.firstClose, type: "acquisition", status: "closed", closingDate: new Date("2020-02-01T12:00:00Z") },
      { organizationId: ids.a, propertyId: freshOne, type: "acquisition", status: "closed", closingDate: new Date("2024-02-01T12:00:00Z") },
    ] as never);
    const [neg] = await db
      .insert(deals)
      .values({ organizationId: ids.a, propertyId: ids.negotiating, type: "acquisition", status: "negotiating" } as never)
      .returning();
    ids.negotiatingDeal = neg.id;

    const orgs: Record<string, unknown> = { a: orgA, b: orgB, c: orgC, d: orgD };
    const { default: router } = await import("../../server/routes-today");
    app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      const which = String(req.headers["x-test-org"] ?? "a");
      req.organization = orgs[which];
      req.organizationId = (orgs[which] as { id: number }).id;
      req.user = { id: `${tag}-${which}-o` };
      next();
    });
    app.use("/api/today", router);
  });

  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, properties, deals, paxMorningBriefs, systemAlerts } = await import("@shared/schema");
    const { inArray } = await import("drizzle-orm");
    const orgIds = [ids.a, ids.b, ids.c, ids.d].filter(Boolean);
    if (orgIds.length === 0) return;
    await db.delete(paxMorningBriefs).where(inArray(paxMorningBriefs.organizationId, orgIds)).catch(() => undefined);
    // GET /api/today refreshes portfolio alerts, which can write system_alerts rows.
    await db.delete(systemAlerts).where(inArray(systemAlerts.organizationId, orgIds));
    await db.delete(deals).where(inArray(deals.organizationId, orgIds));
    await db.delete(properties).where(inArray(properties.organizationId, orgIds));
    await db.delete(organizations).where(inArray(organizations.id, orgIds));
  });

  it("the capped list really does drop the old properties (the defect's premise)", async () => {
    const { storage } = await import("../../server/storage");
    const capped = await storage.getProperties(ids.a);
    expect(capped).toHaveLength(5000);
    const seen = new Set(capped.map((p: { id: number }) => p.id));
    for (const id of [ids.oldListedA, ids.oldListedB, ids.firstClose, ids.negotiating]) expect(seen.has(id)).toBe(false);
    for (const id of ids.freshListed) expect(seen.has(id)).toBe(true);
  });

  it("suggests the two listings sitting longest, the old deal by its address, and the first close's prefix", async () => {
    const res = await request(app).get("/api/today?tz=0").set("x-test-org", "a");
    expect(res.status).toBe(200);
    const queue = res.body.queue as Array<{ id: string; title: string }>;
    const listingIds = queue.filter((q) => q.id.startsWith("ai-property-")).map((q) => q.id);
    // The two OLD listings (2020), oldest first — not the fresh ones, not the other org's.
    expect(listingIds).toEqual([`ai-property-${ids.oldListedA}.2020-01-10`, `ai-property-${ids.oldListedB}.2020-03-10`]);
    expect(queue.find((q) => q.id === `ai-property-${ids.oldListedA}.2020-01-10`)?.title).toBe("Review listing for 1 Old Listing Ln, Town, TX");
    // The negotiation on an old property is named by its address, not "Property #N".
    expect(queue.find((q) => q.id === `ai-review-deal-${ids.negotiatingDeal}-negotiating`)?.title).toBe("Review offer on 7 Haggle Way, Town, TX");
    // The brief opens on the FIRST close (2020, the old property), not the 2024 one.
    expect(res.body.brief).toMatch(/^Since the 12 Oak deal — /);
    expect(res.body.meta.hasAnyData).toBe(true);
  });

  it("whether the org has data reads the whole book with the live predicate", async () => {
    const onlyDeleted = await request(app).get("/api/today?tz=0").set("x-test-org", "c");
    expect(onlyDeleted.status).toBe(200);
    expect(onlyDeleted.body.meta.hasAnyData).toBe(false);
    expect(onlyDeleted.body.brief).toBeNull();
    const oneLive = await request(app).get("/api/today?tz=0").set("x-test-org", "d");
    expect(oneLive.status).toBe(200);
    expect(oneLive.body.meta.hasAnyData).toBe(true);
  });

  it("a deleted first-close property gives no prefix (the capped list's predicate)", async () => {
    const { db } = await import("../../server/db");
    const { properties } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    await db.update(properties).set({ status: "deleted" } as never).where(eq(properties.id, ids.firstClose));
    try {
      const res = await request(app).get("/api/today?tz=0").set("x-test-org", "a");
      expect(res.status).toBe(200);
      expect(res.body.brief).not.toMatch(/^Since the /);
    } finally {
      await db.update(properties).set({ status: "owned" } as never).where(eq(properties.id, ids.firstClose));
    }
  });
});
