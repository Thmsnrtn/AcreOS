/**
 * The data-source broker reads external payloads through declared shapes, and
 * a thrown value is reported by its own text.
 *
 * server/services/data-source-broker.ts had 34 `: any` annotations: fifteen
 * `catch (error: any)`, the cache payload, a query-conditions list, and a
 * `(f: any) =>` callback for every external JSON service it maps (EPA TRI,
 * USGS earthquakes, NIFC wildfire perimeters, NHPN highways, the bridge
 * inventory, railroads, TIGER roads, USGS water sites and readings, USDA ERS
 * land values). This file pins:
 *
 *   1. SOURCE: one `: any` remains, `BrokerResult.data`, the payload contract
 *      28 modules read. It is a separate slice; this test lets it go and
 *      admits no other. No catch types its error `any` or reads
 *      `error.message`; thrown text goes through `thrownText`.
 *   2. BEHAVIOUR: each mapped service produces exactly what it produced
 *      before (outputs recorded from main's implementation with the same
 *      payloads), including the awkward cases: a numeric MTFCC road code, ERS
 *      rows in both capitalisations with numeric and string values, sparse
 *      water entries, and quake events with null fields.
 *   3. THROWN TEXT: an `Error` reads as its message, as before. A non-`Error`
 *      throw used to read as "undefined" and now reads as its own text.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import { stripComments } from "../helpers/stripComments";

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/db", () => {
  const proxy: any = new Proxy(function () {}, {
    get(_t, k) {
      if (k === "then") return (f: (v: unknown) => unknown) => Promise.resolve([]).then(f);
      if (k === "catch") return () => Promise.resolve(undefined);
      return () => proxy;
    },
  });
  return { db: proxy };
});
vi.mock("../../server/storage", () => ({ storage: {} }));

const SRC = stripComments(readFileSync("server/services/data-source-broker.ts", "utf8"));

describe("data-source-broker source", () => {
  it("keeps exactly one `: any`, on the BrokerResult payload contract", () => {
    const hits = [...SRC.matchAll(/:\s*any\b/g)].map((m) => {
      const lineStart = SRC.lastIndexOf("\n", m.index!) + 1;
      return SRC.slice(lineStart, SRC.indexOf("\n", m.index!)).trim();
    });
    expect(hits.length).toBeLessThanOrEqual(1);
    if (hits.length === 1) {
      expect(hits[0]).toBe("data: any;");
      const iface = /interface BrokerResult \{[\s\S]*?\n\}/.exec(SRC)?.[0] ?? "";
      expect(iface, "BrokerResult parsed").toContain("data: any;");
    }
    expect(SRC).not.toMatch(/\bas any\b/);
  });

  it("no catch types its error `any` or reads `error.message` directly", () => {
    expect(SRC).not.toMatch(/catch\s*\(\s*\w+\s*:\s*any\s*\)/);
    // A thrown value's `.message`, read without an instanceof-Error guard.
    // (`data.error.message` is a field of a service payload, not a throw.)
    const unguarded = [...SRC.matchAll(/(?<![.\w])error\??\.message\b/g)].filter(
      (m) => !/instanceof Error(?:\s*\?|\)\s*return)\s*$/.test(SRC.slice(Math.max(0, m.index! - 40), m.index!)),
    );
    expect(unguarded.map((m) => SRC.slice(m.index! - 30, m.index! + 20))).toEqual([]);
    // Population: the catches that report a failure still exist, and each
    // reports through thrownText.
    const reports = [...SRC.matchAll(/thrownText\(error\)/g)].length;
    expect(reports).toBeGreaterThanOrEqual(14);
  });

  it("every external-JSON map callback names its payload shape", () => {
    const callbacks = [...SRC.matchAll(/\.(?:map|some|find)\(\((\w+)(?::\s*([^)]+))?\)\s*=>/g)];
    expect(callbacks.length).toBeGreaterThanOrEqual(12);
    const untyped = callbacks.filter((m) => /^(f|site|ts)$/.test(m[1]) && !m[2]);
    expect(untyped.map((m) => m[0])).toEqual([]);
  });
});

const arc = (rows: Record<string, unknown>[]) => ({ features: rows.map((attributes) => ({ attributes })) });
const ROUTES: Array<[string, unknown]> = [
  ["tri_facility", [{ FACILITY_NAME: "Plant A", STREET_ADDRESS: "1 Main", CITY: "Town", STATE: "NM", EXTRA: 1 }, { FACILITY_NAME: "Plant B" }]],
  ["earthquake.usgs.gov", { features: [
    { properties: { mag: 3.1, place: "10km N", time: 1765843200000 }, geometry: { coordinates: [-106, 35, 7.5] } },
    { properties: { mag: null, place: null, time: "2026-12-01T00:00:00Z" }, geometry: { coordinates: [0, 0] } },
  ] }],
  ["WFIGS_Interagency_Perimeters", arc([{ poly_IncidentName: "Ridge", poly_GISAcres: 120.5, attr_FireDiscoveryDateTime: 1765000000000 }])],
  ["National_Highway_Planning_Network", arc([{ ROUTE_ID: "I25", ROUTE_NUMB: 25, ROUTE_NAME: "I-25", F_SYSTEM: 1 }])],
  ["National_Bridge_Inventory", arc([{ STRUCTURE_NUMBER_008: "B1", FACILITY_CARRIED_007: "Rd", FEATURES_DESC_006A: "Creek", YEAR_BUILT_027: 1970 }])],
  ["USA_Railroads", arc([{ RROWNER1: "BNSF", RROWNER2: null, TRACKS: 2 }])],
  ["tigerWMS_Current", arc([{ FULLNAME: "County Rd 1", MTFCC: "S1400", RTTYP: "C" }, { FULLNAME: "Trail", MTFCC: 1500, RTTYP: "O" }, { FULLNAME: "Jeep", MTFCC: "S1500" }])],
  ["nwis/site", { value: { timeSeries: [{ sourceInfo: { siteName: "Rio", siteCode: [{ value: "0833" }], geoLocation: { geogLocation: { latitude: 35.1, longitude: -106.6 } } } }, {}] } }],
  ["nwis/iv", { value: { timeSeries: [
    { sourceInfo: { siteName: "Rio" }, variable: { variableName: "Discharge", unit: { unitCode: "ft3/s" } }, values: [{ value: [{ value: "512", dateTime: "2026-12-15T12:00:00Z" }] }] },
    { variable: {} },
  ] } }],
  ["landvalues.json", [{ Year: 2023, State: "NM", Value: 650 }, { year: "2023", state: "u.s.", value: "4080" }, { Year: "2022", State: "NM", Value: "600" }, { Year: 2023, State: "TX", Value: 2400 }]],
];

type Broker = Record<string, (...a: unknown[]) => Promise<Record<string, unknown>>>;
let broker: Broker;
let throwWith: unknown = "boom-string";
const realFetch = global.fetch;

beforeAll(async () => {
  global.fetch = (async (url: string) => {
    if (String(url).includes("open-meteo")) throw throwWith;
    for (const [frag, body] of ROUTES) {
      if (String(url).includes(frag)) return { ok: true, status: 200, json: async () => body };
    }
    return { ok: false, status: 404, json: async () => ({}) };
  }) as unknown as typeof fetch;
  const { DataSourceBroker } = await import("../../server/services/data-source-broker");
  broker = new DataSourceBroker() as unknown as Broker;
});
afterAll(() => {
  global.fetch = realFetch;
});

describe("a source that did not answer is not a source that said no (2026-12-31)", () => {
  /** Each service's reply by a piece of its address: a feature list, an ArcGIS error body (sent as a 200), or silence. */
  const answering = (replies: Record<string, unknown>) => vi.spyOn(global, "fetch").mockImplementation((async (url: unknown) => {
    const hit = Object.entries(replies).find(([part]) => String(url).includes(part));
    if (!hit) throw new Error("no route to host");
    return { ok: true, status: 200, json: async () => hit[1] };
  }) as unknown as typeof fetch);
  const REFUSED = { error: { code: 400, message: "Invalid query parameters" } };
  const NONE = { features: [] };

  it("public land: yes from any one source, no only from all three, and silence stays silence", async () => {
    const on = { features: [{ attributes: { ADMIN_UNIT_NAME: "Safford", ADMIN_ST: "AZ" } }] };
    const spy = answering({ "gis.blm.gov": on, UNIT_: REFUSED });
    const yes = await broker.queryPublicLands(35, -110);
    expect([yes.isOnPublicLand, yes.managingAgency, yes.npsLand, yes.usfsLand]).toEqual([true, "BLM", undefined, undefined]);
    spy.mockRestore();
    const partly = answering({ "gis.blm.gov": NONE });
    expect((await broker.queryPublicLands(35, -110)).isOnPublicLand).toBeNull();
    partly.mockRestore();
    const all = answering({ "http": NONE });
    expect(await broker.queryPublicLands(35, -110)).toMatchObject({ isOnPublicLand: false, blmLand: null, npsLand: null, usfsLand: null });
    all.mockRestore();
    const refused = answering({ "http": REFUSED });
    await expect(broker.queryPublicLands(35, -110)).rejects.toThrow("None of the public land sources answered");
    refused.mockRestore();
  });

  it("highways: an empty list is none found, a refusal is no answer", async () => {
    const none = answering({ "http": NONE });
    expect((await broker.queryTransportation(35, -110)).highways).toEqual([]);
    none.mockRestore();
    const refused = answering({ "http": REFUSED });
    expect(await broker.queryTransportation(35, -110)).toMatchObject({ highways: null, summary: { nearbyHighways: null } });
    refused.mockRestore();
  });
});

describe("data-source-broker behaviour — outputs as before", () => {
  it("EPA TRI facilities", async () => {
    const r = await broker.queryEpaData(35, -106);
    expect(r.superfundSites).toEqual([
      { name: "Plant A", address: "1 Main", city: "Town", state: "NM" },
      { name: "Plant B" },
    ]);
    expect(r.riskLevel).toBe("medium");
  });

  it("USGS earthquakes and NIFC wildfires", async () => {
    const r = await broker.queryNaturalHazards(35, -106);
    expect(r.recentEarthquakes).toEqual([
      { magnitude: 3.1, place: "10km N", time: "2025-12-16T00:00:00.000Z", depth: 7.5 },
      { magnitude: null, place: null, time: "2026-12-01T00:00:00.000Z" },
    ]);
    expect(r.activeWildfires).toEqual([{ name: "Ridge", acres: 120.5, discoveryDate: 1765000000000 }]);
  });

  it("highways, bridges, railroads and TIGER roads, including a numeric MTFCC", async () => {
    const r = await broker.queryTransportation(35, -106);
    expect(r.highways).toEqual([{ routeId: "I25", routeNumber: 25, routeName: "I-25", functionalSystem: 1 }]);
    expect(r.bridges).toEqual([{ structureNumber: "B1", facilityCarried: "Rd", featuresDesc: "Creek", yearBuilt: 1970 }]);
    expect(r.railroads).toEqual([{ owner: "BNSF", owner2: null, tracks: 2 }]);
    expect(r.tigerRoads).toEqual([
      { name: "County Rd 1", mtfcc: "S1400", type: "C" },
      { name: "Trail", mtfcc: 1500, type: "O" },
      { name: "Jeep", mtfcc: "S1500" },
    ]);
    expect(r.hasPavedRoad).toBe(true);
    expect(r.hasDirtRoad).toBe(true);
    expect(r.localRoadCount).toBe(3);
  });

  it("USGS water sites and readings, sparse entries kept sparse", async () => {
    const r = await broker.queryWaterResources(35, -106);
    expect(r.streamGauges).toEqual([{ siteCode: "0833", siteName: "Rio", latitude: 35.1, longitude: -106.6 }, {}]);
    expect(r.currentConditions).toEqual([
      { siteName: "Rio", parameter: "Discharge", value: "512", unit: "ft3/s", dateTime: "2026-12-15T12:00:00Z" },
      {},
    ]);
  });

  it("ERS land values: both capitalisations, numeric and string values", async () => {
    const r = await broker.queryAgriculturalValues(35, -106, "NM", "Bernalillo");
    expect(r.stateAvgPerAcre).toBe(650);
    expect(r.nationalAvgPerAcre).toBe(4080);
  });
});

describe("data-source-broker behaviour — thrown text", () => {
  it("elevation: when the fallback also fails, the primary failure is reported", async () => {
    throwWith = new Error("primary down");
    const saved = global.fetch;
    global.fetch = (async (url: string) => {
      if (String(url).includes("open-elevation")) throw new Error("fallback down");
      throw new Error("primary down");
    }) as unknown as typeof fetch;
    try {
      await expect(broker.queryElevation(35, -106)).rejects.toThrow("Elevation query failed: primary down");
    } finally {
      global.fetch = saved;
    }
  });

  it("an Error reads as its message", async () => {
    throwWith = new Error("boom-error");
    await expect(broker.queryClimate(1, 1, "NM")).rejects.toThrow("Climate query failed: boom-error");
  });

  it("a non-Error throw reads as its own text, not 'undefined'", async () => {
    throwWith = "boom-string";
    await expect(broker.queryClimate(1, 1, "NM")).rejects.toThrow("Climate query failed: boom-string");
  });
});
