/**
 * A comps lookup that failed costs nothing.
 *
 * ── THE DEFECT ──────────────────────────────────────────────────────────────
 * Both comps routes (`GET /api/properties/:id/comps`, `POST /api/comps/search`)
 * recorded a ten-cent `comps_query` usage row whenever the lookup was not on
 * the org's own Regrid key and not the residential seam. Neither route checked
 * whether the lookup SUCCEEDED. `getComparableProperties` answers
 * `success: false` with no comps when the platform has no Regrid key, when
 * Regrid refuses the radius search (402/403), and when the fetch throws. Each
 * of those charged the customer for an answer they never got. The comment
 * above both charges said "after successful comps query".
 *
 * ── THE RULE ────────────────────────────────────────────────────────────────
 * `compsQueryIsBillable` (server/services/comps.ts) is the one predicate both
 * routes call. These tests drive the REAL routes with the comps service's
 * lookup stubbed and the predicate left real, then read the usage rows the
 * routes recorded.
 *
 * ── WHAT IS NOT CHANGED ─────────────────────────────────────────────────────
 * A successful platform-key lookup still bills, and so does an honest empty
 * answer (Regrid 404, no parcels in the radius): the query ran. BYOK and the
 * residential seam stay unbilled here, exactly as before.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";
import { compsQueryIsBillable, type CompsSearchResult } from "../../server/services/comps";

const h = vi.hoisted(() => ({
  outcome: null as unknown,
  radii: [] as number[],
  recordUsage: vi.fn(async () => undefined),
  storage: {
    logApiUsage: vi.fn(async () => undefined),
    getProperty: vi.fn(async () => ({
      id: 3,
      organizationId: 7,
      apn: "APN-3",
      address: "1 Test Rd",
      sizeAcres: "10",
      latitude: "35.1",
      longitude: "-106.6",
      parcelCentroid: null,
    })),
  },
}));

async function app() {
  vi.resetModules();
  vi.doMock("../../server/auth", () => ({
    isAuthenticated: (req: any, _s: unknown, n: () => void) => {
      req.user = { id: "u1" };
      n();
    },
  }));
  vi.doMock("../../server/middleware/getOrCreateOrg", () => ({
    getOrCreateOrg: (req: any, _s: unknown, n: () => void) => {
      req.organization = { id: 7, subscriptionTier: "pro" };
      n();
    },
  }));
  vi.doMock("../../server/middleware/expensiveEndpointGuard", () => ({
    compsGuard: (_q: unknown, _s: unknown, n: () => void) => n(),
  }));
  vi.doMock("../../server/storage", () => ({ storage: h.storage, db: {} }));
  vi.doMock("../../server/services/credits", () => ({
    usageMeteringService: { calculateCost: async () => 10, recordUsage: h.recordUsage },
    creditService: { hasEnoughCredits: async () => true, getBalance: async () => 1000 },
  }));
  vi.doMock("../../server/services/residentialComps", () => ({ getOrgBusinessType: async () => "land_investor" }));
  vi.doMock("../../server/services/providers/resolveProviderCredential", () => ({
    resolveProviderCredential: async () => null,
  }));
  vi.doMock("../../server/services/comps", async () => {
    const actual = await vi.importActual<typeof import("../../server/services/comps")>("../../server/services/comps");
    return { ...actual, getPropertyComps: async (_lat: number, _lng: number, _acres: number, radius: number) => { h.radii.push(radius); return h.outcome; } };
  });
  const { registerPropertyRoutes } = await import("../../server/routes-properties");
  const a = express();
  a.use(express.json());
  registerPropertyRoutes(a);
  return a;
}

const FAILED: Record<string, CompsSearchResult> = {
  "no platform Regrid key": { success: false, comps: [], error: "Regrid API key not configured." },
  "Regrid tier refusal (402/403)": {
    success: false,
    comps: [],
    error: "Regrid API access limited.",
    limitedData: true,
    credentialSource: "platform",
  },
  "fetch threw": { success: false, comps: [], error: "Regrid API error: 500", credentialSource: "platform" },
};

const OK: CompsSearchResult = { success: true, comps: [], limitedData: true, credentialSource: "platform" };

const ROUTES = [
  { name: "GET /api/properties/:id/comps", call: async () => request(await app()).get("/api/properties/3/comps") },
  {
    name: "POST /api/comps/search",
    call: async () => request(await app()).post("/api/comps/search").send({ lat: 35.1, lng: -106.6, subjectAcreage: 10 }),
  },
];

describe("the comps routes search no further than Regrid does", () => {
  it.each([[10, 5], [3, 3]])("a radius of %s miles is searched, and kept, as %s", async (asked, searched) => {
    h.outcome = { ...OK };
    h.radii.length = 0;
    expect((await request(await app()).get(`/api/properties/3/comps?radius=${asked}`)).status).toBe(200);
    expect((await request(await app()).post("/api/comps/search").send({ lat: 35.1, lng: -106.6, subjectAcreage: 10, radius: asked })).status).toBe(200);
    expect(h.radii).toEqual([searched, searched]);
  });
});

describe("the comps routes charge only a lookup that succeeded", () => {
  beforeEach(() => {
    h.recordUsage.mockClear();
  });

  for (const route of ROUTES) {
    for (const [why, outcome] of Object.entries(FAILED)) {
      it(`${route.name}: a failed lookup (${why}) records no comps_query`, async () => {
        h.outcome = { ...outcome };
        const res = await route.call();
        expect(res.status).toBe(200);
        expect(res.body.success).toBe(false);
        expect(h.recordUsage, "charged for a lookup that returned no answer").not.toHaveBeenCalled();
      });
    }

    it(`${route.name}: a successful platform-key lookup still records one comps_query`, async () => {
      h.outcome = { ...OK };
      const res = await route.call();
      expect(res.status).toBe(200);
      expect(h.recordUsage).toHaveBeenCalledTimes(1);
      expect(h.recordUsage.mock.calls[0]).toEqual(expect.arrayContaining([7, "comps_query", 1]));
    });

    it(`${route.name}: the same search answered from our own copy is not charged again`, async () => {
      h.outcome = { ...OK, cached: true };
      expect((await route.call()).status).toBe(200);
      expect(h.recordUsage).not.toHaveBeenCalled();
    });

    it(`${route.name}: a BYOK lookup and a residential lookup stay unbilled`, async () => {
      h.outcome = { ...OK, credentialSource: "organization" };
      await route.call();
      h.outcome = { ...OK, residential: true };
      await route.call();
      expect(h.recordUsage).not.toHaveBeenCalled();
    });
  }
});

describe("compsQueryIsBillable", () => {
  // 2026-12-31: the copy we keep for an hour cost nothing the second time, and
  // the customer was charged ten cents for it again.
  it("a repeated search is marked as our own copy, for one organization only", async () => {
    vi.resetModules();
    vi.doMock("../../server/services/residentialComps", () => ({ getOrgBusinessType: async () => "land_investor" }));
    vi.doMock("../../server/services/providers/resolveProviderCredential", () => ({ resolveProviderCredential: async () => null }));
    vi.stubEnv("REGRID_API_KEY", "test-key");
    const asked = vi.fn(async () => new Response(JSON.stringify({ results: [] }), { status: 200 }));
    vi.stubGlobal("fetch", asked);
    try {
      const { getComparableProperties } = await vi.importActual<typeof import("../../server/services/comps")>("../../server/services/comps");
      const first = await getComparableProperties(35.1, -106.6, 5, { minAcreage: 3 }, 7);
      const again = await getComparableProperties(35.1, -106.6, 5, { minAcreage: 3 }, 7);
      const other = await getComparableProperties(35.1, -106.6, 5, { minAcreage: 3 }, 8);
      expect([first, again, other].map((r) => [r.success, Boolean(r.cached), compsQueryIsBillable(r)])).toEqual([[true, false, true], [true, true, false], [true, false, true]]);
      expect(asked).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("bills only success on the platform key outside the residential seam", () => {
    expect(compsQueryIsBillable({ success: true, credentialSource: "platform" })).toBe(true);
    expect(compsQueryIsBillable({ success: true })).toBe(true);
    expect(compsQueryIsBillable({ success: false, credentialSource: "platform" })).toBe(false);
    expect(compsQueryIsBillable({ success: false })).toBe(false);
    expect(compsQueryIsBillable({ success: true, credentialSource: "organization" })).toBe(false);
    expect(compsQueryIsBillable({ success: true, residential: true })).toBe(false);
    expect(compsQueryIsBillable({ success: true, credentialSource: "platform", cached: true })).toBe(false);
  });
});
