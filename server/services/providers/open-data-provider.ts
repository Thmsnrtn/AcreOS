/**
 * Open Data Provider — wraps existing free APIs (FEMA, Census, USGS, USDA, EPA, BLM).
 * Delegates to existing service implementations. Tier: free. Cost: 0.
 *
 * Bulk / incremental FEMA flood-zone pulls are owned by the Wenzeslaus
 * ETL orchestrator — see `server/services/etlHandlers.ts`
 * (`femaEtlHandler`) and the seeded `fema_flood_zones_v1` row in
 * `etl_jobs`. This module remains the on-demand lookup surface for
 * coordinate/address hits.
 */
import { logger } from "../../utils/logger";
import type {
  DataCategory,
  DataProvider,
  LookupInput,
  LookupResult,
  ProviderHealthStatus,
} from "./types";
import type { LookupCategory } from "../data-source-broker";
import { clock } from "../../utils/clock";
import { NoRecordError, NotAvailableError } from "./lookupMiss";

/**
 * Broker-backed categories: each registry DataCategory in this map is fulfilled
 * by delegating to `dataSourceBroker.lookup(<brokerCategory>, …)`. The broker
 * keeps its ~30 federal/open endpoint integrations; the REGISTRY owns the one
 * cache + circuit breaker + provenance/license contract.
 *
 * `parcel_data` is NOT served here (founder ruling 2026-09-29 #2 audit). It
 * used to be, through lookupParcelByCoordinates — which after the free
 * statewide query calls Regrid on the platform key — so a paid, proprietary
 * Regrid answer came back from this provider labelled "County GIS" at $0, and
 * a miss returned null instead of throwing, which ended the registry walk
 * before the real providers ran. The free statewide layer is the county-gis
 * provider; Regrid is the regrid provider.
 *
 * The registry DataCategory names were deliberately chosen to equal the broker
 * LookupCategory names for these sub-kinds, so this is mostly the identity map;
 * `environmental` deliberately delegates to the broker's `flood_zone` to
 * preserve the historical behavior that surface relied on.
 */
const BROKER_CATEGORY: Partial<Record<DataCategory, LookupCategory>> = {
  environmental: "flood_zone",
  demographics: "demographics",
  flood_zone: "flood_zone",
  wetlands: "wetlands",
  soil: "soil",
  tax_assessment: "tax_assessment",
  market_data: "market_data",
  zoning: "zoning",
  satellite: "satellite",
  infrastructure: "infrastructure",
  natural_hazards: "natural_hazards",
  public_lands: "public_lands",
  transportation: "transportation",
  water_resources: "water_resources",
  elevation: "elevation",
  climate: "climate",
  agricultural_values: "agricultural_values",
  land_cover: "land_cover",
  cropland: "cropland",
  epa_frs: "epa_frs",
  storm_history: "storm_history",
  plss: "plss",
  watershed: "watershed",
  fema_nri: "fema_nri",
  usda_clu: "usda_clu",
  // Tier-1 open-data expansion (founder ruling #10, 2026-07-28).
  wildfire_hazard: "wildfire_hazard",
  broadband: "broadband",
};

const SUPPORTED_CATEGORIES: DataCategory[] = Object.keys(BROKER_CATEGORY) as DataCategory[];

/**
 * Authoritative source name per category. Federal open-data parcel/federal
 * layers are authoritative systems-of-record (Quinn lens). Names should match
 * entries in `data-licenses.ts` where one exists, so the registry's
 * cache-and-redistribute guard recognizes them as redistributable.
 */
const SOURCE_BY_CATEGORY: Partial<Record<DataCategory, string>> = {
  environmental: "FEMA NFHL",
  demographics: "US Census ACS",
  flood_zone: "FEMA NFHL",
  wetlands: "USFWS NWI",
  soil: "USDA SSURGO",
  tax_assessment: "County GIS",
  market_data: "Open Data",
  zoning: "County GIS",
  satellite: "Open Data",
  infrastructure: "Open Data",
  natural_hazards: "USGS, NIFC and FEMA",
  public_lands: "BLM PLSS",
  transportation: "Open Data",
  water_resources: "USGS",
  elevation: "USGS 3DEP",
  climate: "Open Data",
  agricultural_values: "USDA NASS",
  land_cover: "Open Data",
  cropland: "USDA NASS",
  epa_frs: "EPA FRS",
  storm_history: "Open Data",
  plss: "BLM PLSS",
  watershed: "USGS",
  fema_nri: "FEMA NRI",
  usda_clu: "USDA SSURGO",
  wildfire_hazard: "USFS Wildfire Hazard Potential",
  broadband: "FCC Broadband Data Collection",
};

/** Categories whose last try got no answer: see the note in `lookup`. */
const unanswered = new Set<LookupCategory>();

/** The broker's own words for "there is no source to ask", as opposed to one that failed. */
const NO_SOURCE = /No query implementation for category|No API URL (configured|available)|No GIS endpoint configured/;

export const openDataProvider: DataProvider = {
  name: "open-data",
  displayName: "Open Data (FEMA, Census, USGS, USDA, EPA, BLM)",
  categories: SUPPORTED_CATEGORIES,
  supportedInputTypes: ["coordinates", "address"],
  tierRequired: "free",
  // Mixed federal sources; all public-domain §105. The per-source attribution
  // is stamped via LookupResult.source → data-licenses register at render time.
  license: "public-domain-usgov",
  redistributable: "yes",

  // FEMA, USDA, USGS and the rest are separate services.
  breakerPerCategory: true,
  sourceName: (category) => SOURCE_BY_CATEGORY[category] ?? "Open Data",

  costPerLookupCents(_category: DataCategory): number {
    return 0;
  },

  async isConfigured(_organizationId?: number): Promise<boolean> {
    // Free APIs don't require credentials (some accept optional keys for rate limits)
    return true;
  },

  async lookup(category: DataCategory, input: LookupInput): Promise<LookupResult> {
    const start = clock.nowMs();

    if (input.type !== "coordinates" && input.type !== "address") {
      throw new NotAvailableError(`open-data provider does not support input type: ${input.type}`);
    }

    const brokerCategory = BROKER_CATEGORY[category];
    if (!brokerCategory) {
      throw new NotAvailableError(`open-data does not support category: ${category}`);
    }

    // Delegate to the broker, which owns the ~30 federal/open endpoint
    // integrations. The broker becomes the fetch IMPLEMENTATION; the
    // registry (our caller) owns the one cache + circuit breaker.
    //
    // The shared broker stops asking EVERY federal source after five failures
    // in a row, until the process restarts. The registry's breaker already
    // rests a failing source and tries it again, so once a category has gone
    // unanswered it is retried on a broker of its own: the retries neither
    // stop the other sources nor get stuck behind that count.
    const brokers = await import("../data-source-broker");
    const broker = unanswered.has(brokerCategory) ? new brokers.DataSourceBroker() : brokers.dataSourceBroker;
    const lat = input.type === "coordinates" ? input.latitude : 0;
    const lng = input.type === "coordinates" ? input.longitude : 0;
    const state = input.type === "coordinates" || input.type === "address" ? input.state : undefined;
    const county = input.type === "coordinates" ? input.county : undefined;

    const result = await broker.lookup(brokerCategory, {
      latitude: lat,
      longitude: lng,
      state,
      county,
      // Hard-cap to free tier: the registry escalates to paid providers
      // explicitly via its tier ladder, never implicitly through the broker.
      maxTier: "free",
    });

    if (!result.success) {
      const notSetUp = [brokers.FCC_BDC_UNKEYED_REASON, brokers.RETIRED_CATEGORIES[brokerCategory]?.reason ?? ""];
      if (result.fallbacksUsed.every((why) => notSetUp.includes(why) || NO_SOURCE.test(why))) {
        throw new NotAvailableError(result.fallbacksUsed[0] ?? `no open source is set up for ${category}`);
      }
      // Asked, and nothing came back. Handing this on as an answer is how an
      // outage was kept for months as "no record here".
      unanswered.add(brokerCategory);
      throw new Error(`${SOURCE_BY_CATEGORY[category] ?? "Open Data"}: ${result.fallbacksUsed.join("; ")}`);
    }
    unanswered.delete(brokerCategory);
    const data: unknown = result.data;
    if (data == null) throw new NoRecordError(`${SOURCE_BY_CATEGORY[category] ?? "Open Data"} has no record here`);
    // Open data has moderate confidence; the Census figures slightly more.
    const confidence = category === "demographics" ? 75 : 70;

    return {
      provider: "open-data",
      category,
      confidence,
      costCents: 0,
      fetchedAt: clock.now(),
      cached: false,
      latencyMs: clock.nowMs() - start,
      data,
      source: SOURCE_BY_CATEGORY[category] ?? "Open Data",
      // Open-data parcel/federal layers are authoritative systems-of-record.
      // Federal upstreams don't return a single fact-level effective date here,
      // so sourceAsOf is null (the customer sees "fetched" date instead).
      sourceAsOf: null,
      classification: "authoritative",
    };
  },

  async healthCheck(): Promise<ProviderHealthStatus> {
    const start = clock.nowMs();
    try {
      // Quick check against FEMA NFHL (reliable free endpoint). FEMA moved the
      // public NFHL service to the `/arcgis/` path; the old `/gis/nfhl/` host now
      // returns a WebSEAL HTML error page. (Iris, 2026-06-09)
      const response = await fetch(
        "https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer?f=json",
        { signal: AbortSignal.timeout(5000) }
      );
      return {
        healthy: response.ok,
        latencyMs: clock.nowMs() - start,
        message: response.ok ? "FEMA NFHL reachable" : `Status ${response.status}`,
        checkedAt: clock.now(),
      };
    } catch (error) {
      return {
        healthy: false,
        latencyMs: clock.nowMs() - start,
        message: error instanceof Error ? error.message : "Health check failed",
        checkedAt: clock.now(),
      };
    }
  },
};
