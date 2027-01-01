/**
 * "We could not reach it", "it has no record here" and "there is nobody to ask"
 * stay three different things from the provider to the public parcel check.
 *
 * The registry and resolveParcel gave back the same nothing for all three, and
 * the pages printed "returned no record here" for an outage.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const kept = vi.hoisted(() => ({ fresh: [] as unknown[], expired: [] as unknown[], written: [] as unknown[], counties: [] as unknown[] }));
vi.mock("../../server/db", () => {
  const select = () => {
    let ordered = false;
    const chain: Record<string, unknown> = {
      from: () => chain,
      where: () => chain,
      orderBy: () => ((ordered = true), chain),
      limit: async () => (ordered ? kept.expired : kept.fresh),
      then: (f: (v: unknown) => unknown, r?: (e: unknown) => unknown) => Promise.resolve(kept.counties).then(f, r),
    };
    return chain;
  };
  const insert = () => ({
    values: (v: unknown) => (kept.written.push(v), { onConflictDoUpdate: async () => undefined, onConflictDoNothing: async () => undefined }),
  });
  return { db: { select, insert, update: () => ({ set: () => ({ where: async () => [] }) }) } };
});
vi.mock("../../server/services/providerIntelligence", () => ({
  recordLookup: async () => undefined,
  recordFreeMiss: async () => undefined,
  getCategoryPerformance: async () => new Map(),
}));
vi.mock("../../server/services/providers/circuit-breaker-store", () => ({ dbBreakerStore: null }));
vi.mock("../../server/services/coverageLedger", () => ({ enqueueCountyForDiscovery: async () => undefined }));
vi.mock("../../server/services/landData/countyPipeline", () => ({ enqueueCountyProcessing: async () => undefined }));
vi.mock("../../server/middleware/rateLimit", () => ({
  createRateLimiter: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
const geo = vi.hoisted(() => ({ reply: async (): Promise<unknown> => ({}) }));
vi.mock("../../server/services/providers/fetchGeo", () => ({ fetchGeo: () => geo.reply() }));

import { providerRegistry } from "../../server/services/providers/provider-registry";
import { openDataProvider } from "../../server/services/providers/open-data-provider";
import { countyGisProvider } from "../../server/services/providers/county-gis-provider";
import { missKindOf, NoRecordError, NotAvailableError, type LookupMiss } from "../../server/services/providers/lookupMiss";
import { dataSourceBroker, DataSourceBroker, FCC_BDC_UNKEYED_REASON } from "../../server/services/data-source-broker";
import { resolveParcel } from "../../server/services/parcel/resolveParcel";
import type { DataCategory, DataProvider, LookupResult } from "../../server/services/providers/types";
import { couldNotReachText } from "@shared/parcel/lookupMiss";
import { setSimulatedClockOffset } from "../../server/utils/clock";

const POINT = { type: "coordinates" as const, latitude: 30.1, longitude: -97.7 };
const inner = providerRegistry as unknown as { registrations: unknown[]; breaker: { states: Map<string, unknown> } };

function provider(over: Partial<DataProvider>): DataProvider {
  return {
    name: "fake",
    displayName: "Fake Source",
    categories: ["flood_zone"],
    supportedInputTypes: ["coordinates"],
    tierRequired: "free",
    license: "public-domain-usgov",
    redistributable: "yes",
    costPerLookupCents: () => 0,
    isConfigured: async () => true,
    healthCheck: async () => ({ healthy: true, latencyMs: 0, checkedAt: new Date() }),
    lookup: async () => answer({ zone: "X" }),
    ...over,
  };
}
function answer(data: unknown): LookupResult {
  return { provider: "fake", category: "flood_zone", confidence: 70, costCents: 0, fetchedAt: new Date(), cached: false, latencyMs: 1, data, source: "Fake Source", sourceAsOf: null, classification: "authoritative" };
}
async function miss(category: DataCategory = "flood_zone"): Promise<{ result: LookupResult | null; misses: LookupMiss[] }> {
  const misses: LookupMiss[] = [];
  const result = await providerRegistry.lookup(category, POINT, "free", 0, undefined, { onMiss: (m) => misses.push(m) });
  return { result, misses };
}

beforeEach(() => {
  inner.registrations = [];
  inner.breaker.states.clear();
  kept.fresh = [];
  kept.expired = [];
  kept.written = [];
  kept.counties = [];
  vi.restoreAllMocks();
});

describe("the registry says why there is nothing", () => {
  it("a source that fails, or times out, could not be reached", async () => {
    for (const error of [new Error("HTTP 503"), new DOMException("The operation timed out", "TimeoutError")]) {
      inner.registrations = [];
      providerRegistry.register("flood_zone", provider({ lookup: async () => Promise.reject(error) }), 10);
      expect(await miss()).toEqual({ result: null, misses: [{ category: "flood_zone", kind: "unreachable", sources: ["Fake Source"] }] });
    }
  });

  it("a source that answers 'none' has no record here, and nothing is kept", async () => {
    providerRegistry.register("flood_zone", provider({ lookup: async () => Promise.reject(new NoRecordError("none")) }), 10);
    expect((await miss()).misses).toMatchObject([{ kind: "no_record" }]);
    inner.registrations = [];
    providerRegistry.register("flood_zone", provider({ lookup: async () => answer(null) }), 10);
    expect((await miss()).misses).toMatchObject([{ kind: "no_record" }]);
    await new Promise((r) => setTimeout(r, 0));
    expect(kept.written).toEqual([]);
  });

  it("no source for the place, or one that is not set up, is not an outage and never rests the source", async () => {
    expect((await miss()).misses).toEqual([{ category: "flood_zone", kind: "not_available", sources: [] }]);
    const lookup = vi.fn(async () => Promise.reject(new NotAvailableError("no key")));
    providerRegistry.register("flood_zone", provider({ lookup }), 10);
    for (let i = 0; i < 5; i++) expect((await miss()).misses).toMatchObject([{ kind: "not_available" }]);
    expect(lookup).toHaveBeenCalledTimes(5);
  });

  it("a free source that keeps answering 'none' is working, so it is never rested", async () => {
    const lookup = vi.fn(async () => Promise.reject(new NoRecordError("none")));
    providerRegistry.register("flood_zone", provider({ lookup }), 10);
    for (let i = 0; i < 5; i++) expect((await miss()).misses).toMatchObject([{ kind: "no_record" }]);
    expect(lookup).toHaveBeenCalledTimes(5);
  });

  it("a source being rested is not asked, and reads as not reached", async () => {
    const lookup = vi.fn(async () => Promise.reject(new Error("HTTP 503")));
    providerRegistry.register("flood_zone", provider({ lookup }), 10);
    for (let i = 0; i < 6; i++) expect((await miss()).misses).toMatchObject([{ kind: "unreachable" }]);
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it("a source being rested still gives back what is already held for the place", async () => {
    providerRegistry.register("flood_zone", provider({ lookup: async () => Promise.reject(new Error("HTTP 503")) }), 10);
    for (let i = 0; i < 4; i++) await miss();
    kept.fresh = [{ provider: "fake", category: "flood_zone", createdAt: new Date(), responseData: { data: { zone: "AE" }, source: "Fake Source" } }];
    expect(await miss()).toMatchObject({ result: { cached: true, data: { zone: "AE" } }, misses: [] });
  });

  it("a paid source is still rested after three empty answers, so it is never billed more often", async () => {
    const lookup = vi.fn(async () => Promise.reject(new NoRecordError("none")));
    providerRegistry.register("flood_zone", provider({ lookup, costPerLookupCents: () => 10 }), 10);
    for (let i = 0; i < 6; i++) await providerRegistry.lookup("flood_zone", POINT, "free", 1000);
    expect(lookup).toHaveBeenCalledTimes(3);
  });

  it("does not serve an old copy over a fresh 'no record', but does when the source is down", async () => {
    kept.expired = [{ provider: "fake", category: "flood_zone", createdAt: new Date("2026-10-05T00:00:00Z"), responseData: { data: { zone: "AE" }, source: "Fake Source" } }];
    providerRegistry.register("flood_zone", provider({ lookup: async () => Promise.reject(new NoRecordError("none")) }), 10);
    expect((await miss()).result).toBeNull();
    inner.registrations = [];
    providerRegistry.register("flood_zone", provider({ lookup: async () => Promise.reject(new Error("HTTP 503")) }), 10);
    expect((await miss()).result).toMatchObject({ stale: true, data: { zone: "AE" } });
  });
});

describe("the open-data sources", () => {
  const broker = (reply: { success: boolean; data: unknown; why?: string[] }) =>
    vi.spyOn(DataSourceBroker.prototype, "lookup").mockImplementation(async () => ({
      success: reply.success, data: reply.data, fallbacksUsed: reply.why ?? [], source: { id: 0, title: "t", tier: "free", costCents: 0 }, fromCache: false, lookupTimeMs: 1,
    }));
  beforeEach(() => {
    for (const c of ["flood_zone", "soil", "broadband"] as const) providerRegistry.register(c, openDataProvider, 10);
  });

  it("a lookup the broker could not do is not an answer, and is not kept", async () => {
    broker({ success: false, data: null, why: ["FEMA NFHL: HTTP 503"] });
    expect(await miss()).toEqual({ result: null, misses: [{ category: "flood_zone", kind: "unreachable", sources: ["FEMA NFHL"] }] });
    expect(kept.written).toEqual([]);
  });

  it("FEMA failing does not stop anyone asking USDA", async () => {
    broker({ success: false, data: null, why: ["HTTP 503"] });
    for (let i = 0; i < 4; i++) await miss("flood_zone");
    broker({ success: true, data: { soilType: "Loam" } });
    expect((await miss("soil")).result?.data).toEqual({ soilType: "Loam" });
  });

  // The broker itself is real here: only the government servers are stood in for.
  it("once a long outage is over, every lookup is answered, not every other one", async () => {
    let up = false;
    let asked = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      asked++;
      return up
        ? { ok: true, status: 200, json: async () => ({ features: [{ attributes: { FLD_ZONE: "X", ZONE_SUBTY: "" } }] }) }
        : { ok: false, status: 503, json: async () => ({}) };
    }));
    try {
      // Other screens ask the same shared broker, so their failures count too.
      for (let i = 0; i < 6; i++) await dataSourceBroker.lookup("flood_zone", { latitude: 31 + i, longitude: -97, maxTier: "free" });
      expect((await miss()).misses).toMatchObject([{ kind: "unreachable" }]);
      up = true;
      asked = 0;
      for (let i = 0; i < 10; i++) {
        const misses: LookupMiss[] = [];
        const result = await providerRegistry.lookup("flood_zone", { ...POINT, latitude: 32 + i }, "free", 0, undefined, { onMiss: (m) => misses.push(m) });
        expect({ i, zone: (result?.data as { zone?: string } | undefined)?.zone, misses }).toEqual({ i, zone: expect.stringContaining("X"), misses: [] });
      }
      expect(asked).toBeGreaterThanOrEqual(10);

      // Down again: the registry's own rest ends after five minutes and it asks once more.
      up = false;
      for (let i = 0; i < 6; i++) await miss();
      setSimulatedClockOffset(6 * 60 * 1000);
      up = true;
      expect((await miss()).misses).toEqual([]);
    } finally {
      setSimulatedClockOffset(0);
      vi.unstubAllGlobals();
    }
  });

  it("a source that is not set up is not an outage", async () => {
    broker({ success: false, data: null, why: [FCC_BDC_UNKEYED_REASON] });
    expect((await miss("broadband")).misses).toMatchObject([{ kind: "not_available" }]);
  });
});

describe("the county's own parcel records", () => {
  const why = async (reply: () => Promise<unknown>) => {
    geo.reply = reply;
    return countyGisProvider.lookup("parcel_data", { type: "apn", apn: "123-45", state: "TX", county: "Travis" }).then(
      () => "found",
      (err: unknown) => missKindOf(err),
    );
  };
  const json = (body: unknown, ok = true) => async () => ({ ok, status: ok ? 200 : 503, json: async () => body });

  it("down, empty and not covered are told apart", async () => {
    kept.counties = [{ id: 1, state: "TX", county: "Travis", baseUrl: "https://gis.example.test/parcels", layerId: "0", endpointType: "arcgis_rest", apnField: "APN", isActive: true, errorCount: 0 }];
    expect(await why(json({}, false))).toBe("unreachable");
    expect(await why(async () => Promise.reject(new DOMException("timed out", "TimeoutError")))).toBe("unreachable");
    expect(await why(json({ error: { code: 500, message: "Error performing query" } }))).toBe("unreachable");
    expect(await why(json({ features: [] }))).toBe("no_record");
    kept.counties = [];
    expect(await why(json({ features: [] }))).toBe("not_available");
  });
});

it("a category with no source to try is 'nobody to ask', and one that was tried and failed is not", async () => {
  const reply = (fallbacksUsed: string[]) => ({ success: false, data: null, source: { id: 0, title: "None", tier: "free", costCents: 0 }, fromCache: false, lookupTimeMs: 1, fallbacksUsed });
  const read = async () => (await resolveParcel(POINT, { categories: ["wetlands"], orgTier: "free", maxTier: "free" })).results.wetlands;
  const many = vi.spyOn(DataSourceBroker.prototype, "lookupMultiple");
  many.mockResolvedValue({ results: { wetlands: reply([]) } } as never);
  expect(await read()).toMatchObject({ available: false, miss: "not_available" });
  many.mockResolvedValue({ results: { wetlands: reply(["USFWS NWI: HTTP 503"]) } } as never);
  expect(await read()).toMatchObject({ available: false, miss: "unreachable" });
});

describe("the public parcel check", () => {
  const check = async (query: Record<string, string>) => {
    const { default: router } = await import("../../server/routes-public-parcel-check");
    const app = express();
    app.use("/check", router);
    return request(app).get("/check").query(query);
  };

  it("resolveParcel and the page's answer carry the same three reasons", async () => {
    providerRegistry.register("flood_zone", provider({ sourceName: () => "FEMA NFHL", lookup: async () => Promise.reject(new Error("HTTP 503")) }), 10);
    providerRegistry.register("soil", provider({ name: "b", categories: ["soil"], lookup: async () => Promise.reject(new NoRecordError("none")) }), 10);
    providerRegistry.register("wetlands", provider({ name: "c", categories: ["wetlands"], lookup: async () => Promise.reject(new NotAvailableError("not set up")) }), 10);
    const { results } = await resolveParcel(POINT, { categories: ["flood_zone", "soil", "wetlands"], orgTier: "free", maxTier: "free" });
    expect(results.flood_zone).toMatchObject({ available: false, miss: "unreachable", source: "FEMA NFHL" });
    expect(results.soil).toMatchObject({ available: false, miss: "no_record" });
    expect(results.wetlands).toMatchObject({ available: false, miss: "not_available" });

    // Two of the page's sources have no provider here; nothing goes out for them.
    vi.spyOn(DataSourceBroker.prototype, "lookupMultiple").mockResolvedValue({ results: {} } as never);
    const res = await check({ lat: "30.1", lng: "-97.7" });
    expect(res.status).toBe(200);
    const all = res.body.results as Array<{ category: string; miss: string }>;
    const why = Object.fromEntries(all.map((c) => [c.category, c.miss]));
    expect(why).toMatchObject({ flood_zone: "unreachable", soil: "no_record", wetlands: "not_available" });
  });

  it("an address is only 'not found' when the address lookup answered", async () => {
    const reply = (r: () => Promise<unknown>) => vi.stubGlobal("fetch", vi.fn(r));
    try {
      reply(async () => ({ ok: true, json: async () => ({ result: { addressMatches: [] } }) }));
      expect((await check({ address: "1 Main St" })).body).toMatchObject({ resolved: false, reason: "address_not_found" });
      for (const down of [async () => ({ ok: false, status: 503 }), async () => Promise.reject(new DOMException("timed out", "TimeoutError"))]) {
        reply(down);
        const body = (await check({ address: "1 Main St" })).body;
        expect(body).toMatchObject({ resolved: false, reason: "geocoder_unreachable" });
        expect(body.message).toMatch(/^We couldn't reach the Census address lookup just now\./);
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it("the sentence names the source the way a customer would", () => {
  expect(couldNotReachText("FEMA NFHL")).toBe("We couldn't reach FEMA just now. Try again later.");
  expect(couldNotReachText("FEMA NFHL", "USFWS NWI", "FEMA NFHL")).toBe("We couldn't reach FEMA and the U.S. Fish & Wildlife Service just now. Try again later.");
  expect(couldNotReachText(null)).toBe("We couldn't reach this source just now. Try again later.");
});
