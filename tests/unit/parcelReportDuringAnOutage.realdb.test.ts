/**
 * A public parcel report while a government source is down (real database).
 *
 * The open-data provider handed a failed lookup on as an empty answer. The
 * report then said "returned no record here", worked the score out without that
 * source, and kept both for 30 days, over good saved facts when there were any.
 *
 * Everything between the broker's own fetch and the saved row is real here:
 * provider, registry, its cache, resolveParcel and the report. Only the answer
 * of each outside source is written by the test.
 * Skips without ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, like } from "drizzle-orm";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// Usage logging, alerts and the saved breaker state are not what this is about,
// and the breaker rows are shared with every other test on this database.
vi.mock("../../server/services/providerIntelligence", () => ({
  recordLookup: async () => undefined,
  recordFreeMiss: async () => undefined,
  getCategoryPerformance: async () => new Map(),
}));
vi.mock("../../server/services/alertSpine", () => ({ raiseAlert: async () => undefined }));
vi.mock("../../server/services/providers/circuit-breaker-store", () => ({ dbBreakerStore: null }));
vi.mock("../../server/services/autopilot/searchEngineSubmit", () => ({ submitToIndexNow: async () => undefined }));

useRealDb("parcelReportDuringAnOutage");

type Answer = "down" | "nothing" | Record<string, unknown>;
const GOOD: Record<string, Answer> = {
  flood_zone: { zone: "Zone X (Minimal flood risk)" },
  soil: { soilType: "Loam", capabilityClass: "II" },
  elevation: { elevationFeet: 612 },
  wetlands: { hasWetlands: false },
};
const HOUR = 60 * 60 * 1000;

describe.runIf(realDbAvailable)("a parcel report while a source is down (real DB)", () => {
  let db: typeof import("../../server/db")["db"];
  let schema: typeof import("../../shared/schema");
  let svc: typeof import("../../server/services/publicParcelReport");
  let registry: typeof import("../../server/services/providers/provider-registry")["providerRegistry"];

  const county = `Outage${Math.random().toString(36).replace(/[^a-z]/g, "").slice(0, 8)}`;
  // A point nobody else uses, so this file's cache rows can be told apart.
  const lat = Number((31 + Math.random()).toFixed(6));
  let centroid = { lat, lng: -97.5 };
  let answers: Record<string, Answer> = {};
  let countyAnswer: "down" | "nothing" | "found" = "found";
  let asked: string[] = [];
  let whenAsked: ((category: string) => Promise<void>) | null = null;
  let n = 0;
  // The registry saves an answer without waiting for it, so a slow machine can
  // finish a report first. Everything here that reads or clears the cache waits.
  const saving: Promise<unknown>[] = [];
  const answersSaved = async () => {
    while (saving.length) await Promise.allSettled(saving.splice(0));
  };

  const newKey = () => svc.normalizeReportKey("TX", county, `77-${String(++n).padStart(4, "0")}`)!;
  type Key = ReturnType<typeof newKey>;
  const reports = () => schema.publicParcelReports;
  const savedRow = async (key: Key) =>
    (await db.select().from(reports()).where(and(eq(reports().countySlug, key.countySlug), eq(reports().apnKey, key.apnKey))))[0];
  const age = (key: Key, ms: number) =>
    db.update(reports()).set({ refreshedAt: new Date(Date.now() - ms) }).where(and(eq(reports().countySlug, key.countySlug), eq(reports().apnKey, key.apnKey)));
  const clearCache = async () => {
    await answersSaved();
    await db.delete(schema.providerCache).where(like(schema.providerCache.cacheKey, `%::${lat}::%`));
  };
  const report = async (key: Key) => {
    const r = await svc.getOrCreateReport(key);
    if (!r.ok) throw new Error(r.reason);
    return r.report;
  };
  const fact = (r: { facts: import("../../shared/schema").PublicReportFacts }, category: string) =>
    r.facts.categories.find((c) => c.category === category)!;

  beforeAll(async () => {
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    svc = await import("../../server/services/publicParcelReport");
    ({ providerRegistry: registry } = await import("../../server/services/providers/provider-registry"));
    const cache = registry as unknown as { writeCache: (...args: unknown[]) => Promise<void> };
    const writeCache = cache.writeCache.bind(registry);
    vi.spyOn(cache, "writeCache").mockImplementation((...args) => {
      const write = writeCache(...args);
      saving.push(write);
      return write;
    });
    const { openDataProvider } = await import("../../server/services/providers/open-data-provider");
    const { NoRecordError } = await import("../../server/services/providers/lookupMiss");
    const { DataSourceBroker } = await import("../../server/services/data-source-broker");
    vi.spyOn(DataSourceBroker.prototype, "lookup").mockImplementation(async (category) => {
      asked.push(category);
      await whenAsked?.(category);
      const a = answers[category] ?? "down";
      const base = { source: { id: 0, title: "t", tier: "free" as const, costCents: 0 }, fromCache: false, lookupTimeMs: 1 };
      return a === "down"
        ? { ...base, success: false, data: null, fallbacksUsed: [`${category}: HTTP 503`] }
        : { ...base, success: true, data: a === "nothing" ? null : a, fallbacksUsed: [] };
    });
    for (const c of ["flood_zone", "soil", "elevation", "wetlands"] as const) registry.register(c, openDataProvider, 10);
    registry.register(
      "parcel_data",
      {
        name: "test-county",
        displayName: "County GIS",
        categories: ["parcel_data"],
        supportedInputTypes: ["apn"],
        tierRequired: "free",
        license: "county-tos",
        redistributable: "review-required",
        costPerLookupCents: () => 0,
        isConfigured: async () => true,
        healthCheck: async () => ({ healthy: true, latencyMs: 0, checkedAt: new Date() }),
        lookup: async () => {
          if (countyAnswer === "down") throw new Error("HTTP 500");
          if (countyAnswer === "nothing") throw new NoRecordError("no parcel with that number");
          return {
            provider: "test-county", category: "parcel_data", confidence: 80, costCents: 0, fetchedAt: new Date(), cached: false, latencyMs: 1,
            data: { centroid, data: { acres: 5 } }, source: "County GIS", sourceAsOf: null, classification: "authoritative",
          };
        },
      },
      5,
    );
  });

  beforeEach(async () => {
    await clearCache();
    (registry as unknown as { breaker: { states: Map<string, unknown> } }).breaker.states.clear();
    answers = { ...GOOD };
    countyAnswer = "found";
    centroid = { lat, lng: -97.5 };
    asked = [];
    whenAsked = null;
  });

  afterAll(async () => {
    await clearCache();
    await db.delete(reports()).where(eq(reports().countyLabel, newKey().countyLabel));
  });

  it("a source that is down is saved as unreachable, not as no record, and there is no score without it", async () => {
    answers.flood_zone = "down";
    const key = newKey();
    await report(key);
    const row = await savedRow(key);
    expect(fact(row, "flood_zone")).toMatchObject({ available: false, data: null, miss: "unreachable", source: "FEMA NFHL" });
    expect(fact(row, "soil")).toMatchObject({ available: true, miss: null });
    expect(row.lcs.partialScore).toBeNull();
    expect(row.lcs.partialGrade).toBeNull();
    expect(row.lcs.waitingOn).toEqual(["FEMA NFHL"]);
    expect(row.lcs.dimensions.find((d) => d.key === "environmental")).toMatchObject({ status: "locked", waitingOn: ["FEMA NFHL"] });
  });

  it("is asked again after about an hour, and the score comes back with the source", async () => {
    answers.flood_zone = "down";
    const key = newKey();
    await report(key);
    answers.flood_zone = GOOD.flood_zone;

    asked = [];
    await age(key, 50 * 60 * 1000);
    expect((await report(key)).lcs.partialScore).toBeNull();
    expect(asked).toEqual([]); // within the hour nothing is asked again

    await age(key, 1.1 * HOUR);
    const later = await report(key);
    expect(asked).toContain("flood_zone");
    expect(fact(later, "flood_zone")).toMatchObject({ available: true, miss: null });
    expect(later.lcs.partialScore).toBe(795);
  });

  it("a source that answers 'none' is no record: scored as before and kept for 30 days", async () => {
    answers.flood_zone = "nothing";
    const key = newKey();
    await report(key);
    const row = await savedRow(key);
    expect(fact(row, "flood_zone")).toMatchObject({ available: false, miss: "no_record" });
    expect(row.lcs.partialScore).not.toBeNull();
    expect(row.lcs.waitingOn).toBeUndefined();

    asked = [];
    await age(key, 29 * 24 * HOUR);
    await report(key);
    expect(asked).toEqual([]);
  });

  it("a refresh during an outage keeps the saved fact with the day it was read", async () => {
    const key = newKey();
    const first = await report(key);
    const readOn = fact(first, "flood_zone").retrievedAt;
    expect(readOn).toBeTruthy();

    await clearCache();
    answers.flood_zone = "down";
    await age(key, 31 * 24 * HOUR);
    await report(key);
    const row = await savedRow(key);
    expect(fact(row, "flood_zone")).toMatchObject({ available: true, data: GOOD.flood_zone, miss: "unreachable", retrievedAt: readOn });
    expect(row.lcs.partialScore).toBe(795);
    // Still asked again within about an hour, because the source is still owed.
    asked = [];
    await age(key, 1.1 * HOUR);
    await report(key);
    expect(asked).toContain("flood_zone");
  });

  it("does not carry a saved fact over to a different spot", async () => {
    const key = newKey();
    await report(key);
    await clearCache();
    answers.flood_zone = "down";
    centroid = { lat, lng: -97.6 };
    await age(key, 31 * 24 * HOUR);
    expect(fact(await report(key), "flood_zone")).toMatchObject({ available: false, miss: "unreachable" });
  });

  it("does not write over an answer another visit saved while this one was waiting", async () => {
    const key = newKey();
    answers.flood_zone = "down";
    whenAsked = async (category) => {
      if (category !== "wetlands") return;
      whenAsked = null;
      // The other visit got FEMA's answer.
      const good = { ...GOOD };
      const categories = Object.keys(good).map((c) => ({
        category: c, available: true, data: good[c], source: "s", sourceAsOf: null, classification: "authoritative" as const, fromCache: false, miss: null, retrievedAt: "2026-12-30T00:00:00.000Z",
      }));
      await db.insert(reports()).values({
        state: key.state, countySlug: key.countySlug, countyLabel: key.countyLabel, apn: key.apn, apnKey: key.apnKey,
        facts: { parcel: { apn: key.apn, state: key.state, county: key.countyLabel, acres: 5, centroid, countyAttributes: "not-redistributable", attribution: null, assessorData: null }, categories },
        lcs: svc.computePartialLcs(categories), latitude: centroid.lat, longitude: centroid.lng,
      });
    };
    await report(key);
    expect(fact(await savedRow(key), "flood_zone")).toMatchObject({ available: true, data: GOOD.flood_zone });
  });

  it("an older copy is shown with its own date, and an outage never writes over it", async () => {
    const key = newKey();
    await report(key);
    await answersSaved();
    const cacheKey = (await db.select().from(schema.providerCache).where(like(schema.providerCache.cacheKey, `open-data::flood_zone::%::${lat}::%`)))[0]?.cacheKey;
    expect(cacheKey).toBeTruthy();
    const read = new Date("2026-10-05T12:00:00.000Z");
    await db.update(schema.providerCache).set({ createdAt: read, expiresAt: new Date("2026-11-05T12:00:00.000Z") }).where(eq(schema.providerCache.cacheKey, cacheKey));
    answers.flood_zone = "down";

    const other = newKey();
    const shown = fact(await report(other), "flood_zone");
    expect(shown).toMatchObject({ available: true, data: GOOD.flood_zone, miss: "unreachable", retrievedAt: read.toISOString() });
    await answersSaved();
    const kept = (await db.select().from(schema.providerCache).where(eq(schema.providerCache.cacheKey, cacheKey)))[0];
    expect(kept.responseData).toMatchObject({ data: GOOD.flood_zone });
    expect(kept.createdAt).toEqual(read);
  });

  it("an empty answer kept by mistake before is not served as an answer", async () => {
    const key = newKey();
    await db.insert(schema.providerCache).values({
      provider: "open-data", category: "flood_zone", cacheKey: `open-data::flood_zone::coord::${lat}::-97.5`, costCents: 0,
      responseData: { data: null, confidence: 30, source: "FEMA NFHL", sourceAsOf: null, classification: "authoritative" },
      expiresAt: new Date(Date.now() + 24 * HOUR),
    });
    expect(fact(await report(key), "flood_zone")).toMatchObject({ available: true, data: GOOD.flood_zone });
    expect(asked).toContain("flood_zone");
  });

  it("a report saved before this, with an unexplained gap, is asked again and not called 'no record'", async () => {
    const key = newKey();
    await report(key);
    const row = await savedRow(key);
    const before = {
      ...row.facts,
      categories: row.facts.categories.map(({ miss: _m, retrievedAt: _r, ...c }) =>
        c.category === "flood_zone" ? { ...c, data: { data: null, confidence: 30, classification: "authoritative" } } : c,
      ),
    };
    await db.update(reports()).set({ facts: before, lcs: { ...row.lcs, partialScore: 780, partialGrade: "A" } }).where(eq(reports().id, row.id));
    const read = await svc.getExistingReport(key);
    expect(fact(read!, "flood_zone")).toMatchObject({ available: false, data: null, miss: "unreachable" });
    expect(read!.lcs.partialScore).toBeNull();

    await clearCache();
    await age(key, 2 * HOUR);
    expect((await report(key)).lcs.partialScore).toBe(795);
  });

  it("the county's own records: down is not 'no free record', and neither saves a page", async () => {
    countyAnswer = "down";
    const key = newKey();
    expect(await svc.getOrCreateReport(key)).toEqual({ ok: false, reason: "source_unreachable" });
    countyAnswer = "nothing";
    expect(await svc.getOrCreateReport(key)).toEqual({ ok: false, reason: "no_free_source" });
    expect(await savedRow(key)).toBeUndefined();
  });
});
