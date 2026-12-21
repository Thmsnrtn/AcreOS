/**
 * DEFECT-0171 slice 16 — the bulk parcel lookup selects from the WHOLE
 * property book and says how many are left.
 *
 * `POST /api/properties/fetch-all-parcels` filtered getProperties(), capped at
 * 5000 rows NEWEST first, for properties with no parcel boundary. Past 5000
 * the oldest were never looked up, and when every fresh row already had a
 * boundary the route answered "All properties already have parcel
 * boundaries" while older ones had none.
 *
 * Org A: 5000 fresh properties that already have a boundary, in front of two
 * old ones that do not, plus old rows the route's own filter excludes (no
 * APN, no county, soft-deleted, already located). Org B holds an old
 * unlocated property of its own. Org C has 5002 unlocated properties, more
 * than one run attempts, so the answer must name the two left over.
 *
 * Driven through `backfillParcelBoundaries`, the route's whole body, with a
 * stub lookup in place of the parcel provider.
 *
 * Skips without ACREOS_REAL_DATABASE_URL.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("parcelBackfillReadsWholeBook.realdb.test.ts");

const tag = `pbf-${randomUUID().slice(0, 8)}`;
const FRESH = 5000;
const BOUNDARY = { type: "Polygon" as const, coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]] };
const ids = {
  a: 0,
  b: 0,
  c: 0,
  oldMissing: [] as number[],
  excluded: [] as number[],
  otherOrg: 0,
  cOld: [] as number[],
};

function stubLookup(found: boolean) {
  const calls: string[] = [];
  const fn = vi.fn(async (apn: string, _path?: string, _orgId?: number) => {
    calls.push(apn);
    return found
      ? { found: true, source: "county_gis", parcel: { apn, boundary: BOUNDARY, centroid: { lat: 30.1, lng: -97.2 }, data: {} } }
      : { found: false, error: "not found" };
  });
  return { fn, calls };
}

describe.runIf(realDbAvailable)("the bulk parcel lookup reads the whole property book (real DB)", () => {
  vi.setConfig({ testTimeout: 180_000, hookTimeout: 240_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, properties } = await import("@shared/schema");
    const mk = async (suffix: string) =>
      (await db.insert(organizations).values({ name: `${tag}-${suffix}`, slug: `${tag}-${suffix}`, ownerId: `${tag}-${suffix}-o` } as never).returning())[0].id as number;
    ids.a = await mk("a");
    ids.b = await mk("b");
    ids.c = await mk("c");

    const base = (orgId: number, apn: string) => ({ organizationId: orgId, apn, county: "Travis", state: "TX", sizeAcres: "10", status: "owned" });
    const ins = async (v: Record<string, unknown>) => (await db.insert(properties).values(v as never).returning())[0].id as number;
    const old = new Date("2019-06-01T12:00:00Z");

    // Org A's OLD rows. Two need a location; the rest the route's filter excludes.
    ids.oldMissing.push(await ins({ ...base(ids.a, `${tag}-OM1`), createdAt: old }));
    ids.oldMissing.push(await ins({ ...base(ids.a, `${tag}-OM2`), createdAt: new Date("2019-07-01T12:00:00Z") }));
    ids.excluded.push(await ins({ ...base(ids.a, ""), createdAt: old }));
    ids.excluded.push(await ins({ ...base(ids.a, `${tag}-NOCOUNTY`), county: "", createdAt: old }));
    ids.excluded.push(await ins({ ...base(ids.a, `${tag}-NOSTATE`), state: "", createdAt: old }));
    ids.excluded.push(await ins({ ...base(ids.a, `${tag}-DEL`), status: "deleted", createdAt: old }));
    ids.excluded.push(await ins({ ...base(ids.a, `${tag}-HAS`), parcelBoundary: BOUNDARY, createdAt: old }));
    // Org B's own unlocated property: never Org A's lookup.
    ids.otherOrg = await ins({ ...base(ids.b, `${tag}-OB`), createdAt: old });

    // 5000 FRESH Org A properties in front of them, all already located.
    const t0 = Date.now();
    for (let start = 1; start <= FRESH; start += 1000) {
      const gs = Array.from({ length: Math.min(1000, FRESH - start + 1) }, (_, k) => start + k);
      await db.insert(properties).values(
        gs.map((g) => ({ ...base(ids.a, `${tag}-F${g}`), parcelBoundary: BOUNDARY, createdAt: new Date(t0 + g * 1000) })) as never,
      );
    }

    // Org C: two old unlocated rows behind 5000 fresh unlocated ones.
    ids.cOld.push(await ins({ ...base(ids.c, `${tag}-CO1`), createdAt: old }));
    ids.cOld.push(await ins({ ...base(ids.c, `${tag}-CO2`), createdAt: old }));
    for (let start = 1; start <= FRESH; start += 1000) {
      const gs = Array.from({ length: Math.min(1000, FRESH - start + 1) }, (_, k) => start + k);
      await db.insert(properties).values(
        gs.map((g) => ({ ...base(ids.c, `${tag}-CF${g}`), createdAt: new Date(t0 + g * 1000) })) as never,
      );
    }
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { organizations, properties } = await import("@shared/schema");
    const { inArray } = await import("drizzle-orm");
    const orgIds = [ids.a, ids.b, ids.c].filter(Boolean);
    if (orgIds.length) {
      await db.delete(properties).where(inArray(properties.organizationId, orgIds));
      await db.delete(organizations).where(inArray(organizations.id, orgIds));
    }
    await pool.end();
  });

  it("the capped list really does drop the old unlocated properties (the defect's premise)", async () => {
    const { storage } = await import("../../server/storage");
    const capped = await storage.getProperties(ids.a);
    expect(capped).toHaveLength(5000);
    expect(capped.filter((p) => !p.parcelBoundary && p.apn && p.state && p.county)).toHaveLength(0);
    const seen = new Set(capped.map((p) => p.id));
    for (const id of ids.oldMissing) expect(seen.has(id)).toBe(false);
  });

  it("looks up exactly the old unlocated properties, writes their boundaries, and says none are left", async () => {
    const { backfillParcelBoundaries } = await import("../../server/services/parcelBoundaryBackfill");
    const { fn, calls } = stubLookup(true);
    const out = await backfillParcelBoundaries(ids.a, fn as never);

    expect(calls.sort()).toEqual([`${tag}-OM1`, `${tag}-OM2`]);
    for (const c of fn.mock.calls) {
      expect(c[1]).toBe("/us/tx/travis");
      expect(c[2]).toBe(ids.a);
    }
    expect(out).toMatchObject({ updated: 2, failed: 0, remaining: 0, message: "Updated 2 properties with parcel data" });
    expect(out.results.map((r) => r.propertyId).sort((x, y) => x - y)).toEqual([...ids.oldMissing].sort((x, y) => x - y));

    const { db } = await import("../../server/db");
    const { properties } = await import("@shared/schema");
    const { inArray, eq } = await import("drizzle-orm");
    const after = await db.select().from(properties).where(inArray(properties.id, ids.oldMissing));
    for (const p of after) expect(p.parcelBoundary).toEqual(BOUNDARY);
    // The other org's unlocated property is untouched.
    const [other] = await db.select().from(properties).where(eq(properties.id, ids.otherOrg));
    expect(other.parcelBoundary).toBeNull();
  });

  it("says every property is located only once that is true of the whole book", async () => {
    const { backfillParcelBoundaries } = await import("../../server/services/parcelBoundaryBackfill");
    const { fn } = stubLookup(true);
    const out = await backfillParcelBoundaries(ids.a, fn as never);
    expect(fn).not.toHaveBeenCalled();
    expect(out).toEqual({
      message: "All properties already have parcel boundaries",
      updated: 0,
      failed: 0,
      remaining: 0,
      timedOut: false,
      continueAfterId: null,
      results: [],
    });
  });

  // One click was bounded at 5000 lookups (LIST_READ_CAP); founder ruling
  // 2026-12-17B item 6 time-boxes it to 25 (parcelFetchIsTimeBoxed.realdb).
  // The invariant this case held is unchanged: past one run's bound the
  // answer names how many of the WHOLE book are left.
  it("past one run's bound, attempts the newest and names how many are left", async () => {
    const { backfillParcelBoundaries, PARCEL_FETCH_MAX_PER_CLICK: CLICK } = await import("../../server/services/parcelBoundaryBackfill");
    const { fn, calls } = stubLookup(false);
    const out = await backfillParcelBoundaries(ids.c, fn as never);
    expect(calls).toHaveLength(CLICK);
    expect(calls).not.toContain(`${tag}-CO1`);
    expect(calls).not.toContain(`${tag}-CO2`);
    const left = FRESH + 2 - CLICK;
    expect(out).toMatchObject({ updated: 0, failed: CLICK, remaining: left });
    expect(out.message).toBe(`Updated 0 properties with parcel data, ${CLICK} not found or failed. ${left} more still need a location; run it again to continue`);
  });
});
