/**
 * Founder ruling 2026-12-17B item 6: one "fetch boundaries" click is
 * time-boxed — at most 25 properties and about 20 seconds — and the false
 * "your existing property records are unchanged" timeout message goes.
 *
 * Before: one click attempted up to 5,000 provider lookups in sequence. The
 * browser abandons every request at 30 s, so a big book always ended in a
 * timeout toast claiming nothing had changed while the server kept writing.
 *
 * Proved here, on a real database and through the real route
 * (POST /api/properties/fetch-all-parcels) with the parcel provider replaced:
 *
 *  1. a click looks up at most 25 properties, and the next click (passing the
 *     answer's continueAfterId back) continues with the NEXT ones;
 *  2. parcels no provider can find do not soak up every click: the second
 *     click never retries the first click's 25;
 *  3. when the pass reaches the end, the next click starts again from the top;
 *  4. a cursor naming another org's property reads nothing of that org and
 *     restarts this org's own pass;
 *  5. when the box closes mid-lookup, the answer arrives without waiting for
 *     it, says it stopped, names what is left, writes nothing for the
 *     abandoned property even after its lookup later succeeds, and never
 *     STARTS another lookup;
 *  6. a caller cannot widen the box past 25;
 *  7. a malformed afterId is refused before any lookup;
 *  8. the box is shorter than the browser's request timeout, read from the
 *     client source, so the answer arrives before the browser gives up.
 *
 * Skips without ACREOS_REAL_DATABASE_URL (except 8, which reads source).
 */
import fs from "node:fs";
import path from "node:path";
import express from "express";
import request from "supertest";
import ts from "typescript";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("parcelFetchIsTimeBoxed.realdb.test.ts");

const BOUNDARY = { type: "Polygon" as const, coordinates: [[[0, 0], [0, 1], [1, 1], [0, 0]]] };

type LookupResult = { found: boolean; source?: string; error?: string; parcel?: unknown };
const h = vi.hoisted(() => ({
  org: { id: 0 } as { id: number },
  user: { id: "pftb-user", claims: { sub: "pftb-user" } },
  lookup: null as null | ((apn: string, path?: string, orgId?: number) => Promise<LookupResult>),
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (req: any, _res: any, next: any) => { req.user = h.user; next(); } }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = h.org; req.organizationId = h.org.id; next(); } }));
vi.mock("../../server/utils/permissions", () => ({ requirePermission: () => (_req: any, _res: any, next: any) => next(), attachPermissionContext: () => (_req: any, _res: any, next: any) => next() }));
vi.mock("../../server/services/parcel", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  lookupParcelByAPN: (apn: string, p?: string, orgId?: number) => h.lookup!(apn, p, orgId),
}));

const tag = `pftb-${Math.random().toString(36).slice(2, 8)}`;
const N = 30;
const orgs = { a: 0, b: 0 };
/** Org A's properties, NEWEST first (the order a pass walks). */
let aIds: number[] = [];
let bId = 0;
let app: express.Express;

const found = (apn: string): LookupResult => ({
  found: true,
  source: "county_gis",
  parcel: { apn, boundary: BOUNDARY, centroid: { lat: 30.1, lng: -97.2 }, data: {} },
});

function recorder(impl: (apn: string) => Promise<LookupResult>) {
  const calls: string[] = [];
  h.lookup = async (apn) => {
    calls.push(apn);
    return impl(apn);
  };
  return calls;
}

const apnOf = (i: number) => `${tag}-A${String(i).padStart(2, "0")}`;
/** apns of org A, newest first. */
const newestFirst = Array.from({ length: N }, (_, k) => apnOf(N - 1 - k));

async function click(afterId?: number | null | string) {
  return request(app)
    .post("/api/properties/fetch-all-parcels")
    .send(afterId === undefined || afterId === null ? {} : { afterId });
}

async function resetBoundaries() {
  const { db } = await import("../../server/db");
  const { properties } = await import("@shared/schema");
  const { inArray } = await import("drizzle-orm");
  await db.update(properties).set({ parcelBoundary: null } as never).where(inArray(properties.id, [...aIds, bId]));
}

async function boundaryOf(id: number) {
  const { db } = await import("../../server/db");
  const { properties } = await import("@shared/schema");
  const { eq } = await import("drizzle-orm");
  const [p] = await db.select({ b: properties.parcelBoundary }).from(properties).where(eq(properties.id, id));
  return p.b;
}

describe.runIf(realDbAvailable)("one parcel-fetch click is time-boxed and continues the pass — real database, real route", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, properties } = await import("@shared/schema");
    for (const k of ["a", "b"] as const) {
      const [o] = await db.insert(organizations).values({ name: `${tag}-${k}`, slug: `${tag}-${k}`, ownerId: `${tag}-${k}` } as never).returning();
      orgs[k] = o.id;
    }
    const base = (orgId: number, apn: string, createdAt: Date) =>
      ({ organizationId: orgId, apn, county: "Travis", state: "TX", sizeAcres: "10", status: "owned", createdAt }) as never;
    const ids: number[] = [];
    for (let i = 0; i < N; i++) {
      const [r] = await db.insert(properties).values(base(orgs.a, apnOf(i), new Date(Date.UTC(2020, 0, 1 + i)))).returning({ id: properties.id });
      ids.push(r.id);
    }
    aIds = ids.reverse();
    // Org B's property sits in the MIDDLE of org A's pass by date, so a cursor
    // that resolved it outside org A would visibly skip A's newer half.
    const [b] = await db.insert(properties).values(base(orgs.b, `${tag}-B`, new Date(Date.UTC(2020, 0, 15, 12)))).returning({ id: properties.id });
    bId = b.id;

    const { registerPropertyRoutes } = await import("../../server/routes-properties");
    app = express();
    app.use(express.json());
    registerPropertyRoutes(app);
  });

  beforeEach(async () => {
    h.org = { id: orgs.a };
    await resetBoundaries();
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { organizations, properties } = await import("@shared/schema");
    const { inArray } = await import("drizzle-orm");
    const orgIds = [orgs.a, orgs.b].filter(Boolean);
    if (orgIds.length) {
      await db.delete(properties).where(inArray(properties.organizationId, orgIds));
      await db.delete(organizations).where(inArray(organizations.id, orgIds));
    }
    await pool.end();
  });

  it("1. a click looks up at most 25; the next click continues with the next ones, and then all are located", async () => {
    const calls = recorder(async (apn) => found(apn));
    const r1 = await click();
    expect(r1.status).toBe(200);
    expect(calls).toEqual(newestFirst.slice(0, 25));
    expect(r1.body).toMatchObject({ updated: 25, failed: 0, remaining: 5, timedOut: false, continueAfterId: aIds[24] });
    expect(r1.body.message).toBe("Updated 25 properties with parcel data. 5 more still need a location; run it again to continue");

    calls.length = 0;
    const r2 = await click(r1.body.continueAfterId);
    expect(calls).toEqual(newestFirst.slice(25));
    expect(r2.body).toMatchObject({ updated: 5, remaining: 0, timedOut: false, continueAfterId: null });
    for (const id of aIds) expect(await boundaryOf(id)).toEqual(BOUNDARY);

    calls.length = 0;
    const r3 = await click(r2.body.continueAfterId);
    expect(calls).toEqual([]);
    expect(r3.body.message).toBe("All properties already have parcel boundaries");
  });

  it("2 + 3. parcels nobody can find do not soak up every click; at the end of the pass the next click starts again from the top", async () => {
    const calls = recorder(async () => ({ found: false, error: "not found" }));
    const r1 = await click();
    expect(calls).toEqual(newestFirst.slice(0, 25));
    expect(r1.body).toMatchObject({ updated: 0, failed: 25, remaining: 5, continueAfterId: aIds[24] });

    calls.length = 0;
    const r2 = await click(r1.body.continueAfterId);
    expect(calls).toEqual(newestFirst.slice(25));
    expect(r2.body).toMatchObject({ failed: 5, remaining: 0, continueAfterId: null });

    calls.length = 0;
    await click(r2.body.continueAfterId);
    expect(calls).toEqual(newestFirst.slice(0, 25));

    // A cursor at the very end of the pass (nothing after it) also restarts.
    calls.length = 0;
    await click(aIds[N - 1]);
    expect(calls).toEqual(newestFirst.slice(0, 25));
  });

  it("4. a cursor naming another org's property reads nothing of that org and restarts this org's pass", async () => {
    const calls = recorder(async (apn) => found(apn));
    await click(bId);
    expect(calls).toEqual(newestFirst.slice(0, 25));
    expect(calls).not.toContain(`${tag}-B`);
    expect(await boundaryOf(bId)).toBeNull();
  });

  it("5. when the box closes mid-lookup the answer does not wait, says so, writes nothing for the abandoned property, and starts no further lookup", async () => {
    const { backfillParcelBoundaries } = await import("../../server/services/parcelBoundaryBackfill");
    let release!: () => void;
    const late = new Promise<void>((r) => { release = r; });
    let n = 0;
    const calls: string[] = [];
    const lookup = async (apn: string) => {
      calls.push(apn);
      n += 1;
      if (n <= 2) return found(apn);
      await late; // the third lookup is still running when the box closes …
      return found(apn); // … and succeeds afterwards.
    };
    const t0 = Date.now();
    const out = await backfillParcelBoundaries(orgs.a, lookup as never, { timeBoxMs: 300 });
    const took = Date.now() - t0;

    expect(took).toBeLessThan(2_000);
    expect(calls).toEqual(newestFirst.slice(0, 3)); // never STARTED a fourth
    expect(out).toMatchObject({ updated: 2, failed: 0, remaining: N - 2, timedOut: true, continueAfterId: aIds[1] });
    expect(out.results.map((r) => r.propertyId)).toEqual([aIds[0], aIds[1]]);
    expect(out.message).toMatch(/^Updated 2 properties with parcel data\. Stopped at the \d+-second limit for one run\. 28 more still need a location; run it again to continue$/);

    release();
    await new Promise((r) => setTimeout(r, 200));
    expect(await boundaryOf(aIds[2])).toBeNull();
    // The next click resumes WITH the abandoned property.
    const next = recorder(async (apn) => found(apn));
    await click(out.continueAfterId);
    expect(next[0]).toBe(newestFirst[2]);
  });

  it("5b. once the box has closed, no further lookup is STARTED (it could be a paid one)", async () => {
    const { backfillParcelBoundaries } = await import("../../server/services/parcelBoundaryBackfill");
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    const calls: string[] = [];
    try {
      const out = await backfillParcelBoundaries(orgs.a, (async (apn: string) => {
        calls.push(apn);
        // The first lookup answers at once, but the clock has moved past the box.
        setSimulatedClockOffset(60 * 60 * 1000);
        return found(apn);
      }) as never);
      expect(calls).toEqual([newestFirst[0]]);
      expect(out).toMatchObject({ updated: 1, timedOut: true, remaining: N - 1, continueAfterId: aIds[0] });
    } finally {
      setSimulatedClockOffset(0);
    }
  });

  it("6. a caller cannot widen the box past 25 properties", async () => {
    const { backfillParcelBoundaries } = await import("../../server/services/parcelBoundaryBackfill");
    const calls: string[] = [];
    await backfillParcelBoundaries(orgs.a, (async (apn: string) => { calls.push(apn); return { found: false }; }) as never, { maxRecords: 1000 });
    expect(calls).toHaveLength(25);
  });

  it("7. a malformed afterId is refused before any lookup", async () => {
    const calls = recorder(async (apn) => found(apn));
    for (const bad of ["12", -3, 1.5]) {
      const r = await click(bad as never);
      expect(r.status).toBe(400);
    }
    expect(calls).toEqual([]);
  });
});

describe("the time box closes before the browser gives up", () => {
  it("8. PARCEL_FETCH_TIME_BOX_MS leaves at least 5 s under the client's REQUEST_TIMEOUT_MS", async () => {
    const file = path.resolve(__dirname, "../../client/src/lib/queryClient.ts");
    const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    let clientMs: number | null = null;
    sf.forEachChild(function walk(n): void {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === "REQUEST_TIMEOUT_MS" && n.initializer && ts.isNumericLiteral(n.initializer)) {
        clientMs = Number(n.initializer.text.replace(/_/g, ""));
      }
      ts.forEachChild(n, walk);
    });
    expect(clientMs, "REQUEST_TIMEOUT_MS not found as a numeric literal in queryClient.ts").not.toBeNull();
    const { PARCEL_FETCH_TIME_BOX_MS, PARCEL_FETCH_MAX_PER_CLICK } = await import("../../server/services/parcelBoundaryBackfill");
    expect(PARCEL_FETCH_MAX_PER_CLICK).toBe(25);
    expect(PARCEL_FETCH_TIME_BOX_MS).toBeLessThanOrEqual(20_000);
    expect(PARCEL_FETCH_TIME_BOX_MS + 5_000).toBeLessThanOrEqual(clientMs!);
  });
});
