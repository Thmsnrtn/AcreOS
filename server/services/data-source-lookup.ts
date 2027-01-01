import { storage } from "../storage";
import type { DataSource, DataSourceCache } from "@shared/schema";
import { logger } from "../utils/logger";
import { safeWgs84, parseSdaColumnRows, floodZoneFromNfhl, featuresIn } from "./data-source-broker";
import { clock } from "../utils/clock";

interface LookupResult {
  success: boolean;
  source: string;
  data: any;
  cachedAt?: Date;
  fromCache: boolean;
}

interface LookupOptions {
  latitude: number;
  longitude: number;
  state?: string;
  county?: string;
  address?: string;
  apn?: string;
  forceRefresh?: boolean;
}

const CACHE_DURATION_HOURS = 24 * 30;

export class DataSourceLookupService {
  private async getCachedData(lookupKey: string, dataSourceId?: number): Promise<DataSourceCache | undefined> {
    const cached = await storage.getDataSourceCacheEntry(lookupKey, dataSourceId);
    if (!cached || !cached.expiresAt) return undefined;
    
    if (new Date(cached.expiresAt) < clock.now()) {
      return undefined;
    }
    return cached;
  }

  private async cacheData(dataSourceId: number, lookupKey: string, data: any, state?: string, county?: string): Promise<void> {
    const expiresAt = clock.now();
    expiresAt.setHours(expiresAt.getHours() + CACHE_DURATION_HOURS);
    
    await storage.createDataSourceCacheEntry({
      dataSourceId,
      lookupKey,
      state,
      county,
      data,
      expiresAt,
      successfulFetch: true,
    });
  }

  private generateLookupKey(type: string, options: LookupOptions): string {
    return `${type}:${options.latitude.toFixed(4)}:${options.longitude.toFixed(4)}`;
  }

  async lookupFloodZone(options: LookupOptions): Promise<LookupResult> {
    const lookupKey = this.generateLookupKey("flood", options);
    
    const sources = await storage.getDataSources({ category: "fema_flood", isEnabled: true });
    const femaSource = sources.find(s => s.key.includes("nfhl") || s.key.includes("fema"));
    
    if (!options.forceRefresh && femaSource) {
      const cached = await this.getCachedData(lookupKey, femaSource.id);
      if (cached && cached.data) {
        return {
          success: true,
          source: femaSource.title,
          data: cached.data,
          cachedAt: cached.fetchedAt || undefined,
          fromCache: true,
        };
      }
    }

    try {
      const floodData = await this.queryFemaFloodService(options.latitude, options.longitude);

      // An unmapped point is an answer about today's map, not a reading worth
      // holding for 30 days — a panel FEMA digitises next week should show.
      if (femaSource && floodData.status === "mapped") {
        await this.cacheData(femaSource.id, lookupKey, floodData, options.state, options.county);
      }
      
      return {
        success: true,
        source: "FEMA National Flood Hazard Layer",
        data: floodData,
        fromCache: false,
      };
    } catch (error) {
      logger.error("FEMA flood lookup error", error);
      return {
        success: false,
        source: "FEMA National Flood Hazard Layer",
        data: this.unavailableFloodData(),
        fromCache: false,
      };
    }
  }

  private async queryFemaFloodService(lat: number, lng: number) {
    // `/gis/nfhl/` is a WebSEAL gateway that answers with an HTML error page;
    // the public NFHL service lives under `/arcgis/` (the broker moved on
    // 2026-06-09; this path never did, so every lookup here failed).
    const baseUrl = "https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer";
    const geometryParam = encodeURIComponent(JSON.stringify({ x: lng, y: lat, spatialReference: { wkid: 4326 } }));
    
    const url = `${baseUrl}/28/query?geometry=${geometryParam}&geometryType=esriGeometryPoint&spatialRel=esriSpatialRelIntersects&outFields=DFIRM_ID,FLD_ZONE,ZONE_SUBTY,STATIC_BFE,SOURCE_CIT&returnGeometry=false&f=json`;
    
    const response = await fetch(url, { 
      headers: { "User-Agent": "AcreOS Land Investment Platform" },
      signal: AbortSignal.timeout(10000),
    });
    
    if (!response.ok) {
      throw new Error(`FEMA API error: ${response.status}`);
    }
    
    const data = await response.json();
    
    if (data.error) {
      throw new Error(data.error.message || "FEMA API returned an error");
    }
    
    return floodZoneFromNfhl(featuresIn(data, "FEMA"), clock.now());
  }

  /**
   * FEMA could not be reached. This was "Zone X (Minimal Flood Hazard)", risk
   * low — a flood verdict invented from an outage. It is now no reading.
   */
  private unavailableFloodData() {
    return {
      status: "unavailable" as const,
      zone: null,
      riskLevel: "unknown" as const,
      source: "FEMA NFHL (unavailable)",
      details: { message: "FEMA's flood service could not be reached. Try again later." },
    };
  }

  async lookupWetlands(options: LookupOptions): Promise<LookupResult> {
    const lookupKey = this.generateLookupKey("wetlands", options);
    
    const sources = await storage.getDataSources({ category: "wetlands_nwi", isEnabled: true });
    const nwiSource = sources.find(s => s.key.includes("nwi") || s.key.includes("wetlands"));
    
    if (!options.forceRefresh && nwiSource) {
      const cached = await this.getCachedData(lookupKey, nwiSource.id);
      if (cached && cached.data) {
        return {
          success: true,
          source: nwiSource.title,
          data: cached.data,
          cachedAt: cached.fetchedAt || undefined,
          fromCache: true,
        };
      }
    }

    try {
      const wetlandsData = await this.queryNwiService(options.latitude, options.longitude);
      
      if (nwiSource) {
        await this.cacheData(nwiSource.id, lookupKey, wetlandsData, options.state, options.county);
      }
      
      return {
        success: true,
        source: "US Fish & Wildlife NWI",
        data: wetlandsData,
        fromCache: false,
      };
    } catch (error) {
      logger.error("NWI wetlands lookup error", error);
      return {
        success: false,
        source: "National Wetlands Inventory",
        data: this.unavailableWetlandsData(),
        fromCache: false,
      };
    }
  }

  private async queryNwiService(lat: number, lng: number): Promise<any> {
    const baseUrl = "https://www.fws.gov/wetlands/arcgis/rest/services/Wetlands/MapServer";
    const geometryParam = encodeURIComponent(JSON.stringify({ x: lng, y: lat, spatialReference: { wkid: 4326 } }));
    const url = `${baseUrl}/0/query?geometry=${geometryParam}&geometryType=esriGeometryPoint&spatialRel=esriSpatialRelIntersects&outFields=WETLAND_TYPE,ATTRIBUTE,ACRES&returnGeometry=false&f=json`;
    
    const response = await fetch(url, {
      headers: { "User-Agent": "AcreOS Land Investment Platform" },
      signal: AbortSignal.timeout(10000),
    });
    
    if (!response.ok) {
      throw new Error(`NWI API error: ${response.status}`);
    }
    
    const data = await response.json();
    
    if (data.error) {
      throw new Error(data.error.message || "NWI API returned an error");
    }
    
    const features = featuresIn(data, "NWI");
    const hasWetlands = features.length > 0;
    
    if (!hasWetlands) {
      return {
        hasWetlands: false,
        classification: null,
        percentage: 0,
        source: "NWI",
        lastUpdated: clock.now().toISOString(),
        details: { nearestWetland: "Unknown", watershedName: "Unknown" },
      };
    }
    
    const firstFeature = features[0].attributes ?? {};
    return {
      hasWetlands: true,
      classification: firstFeature.WETLAND_TYPE || firstFeature.ATTRIBUTE,
      percentage: 100,
      source: "NWI",
      lastUpdated: clock.now().toISOString(),
      details: {
        wetlandType: firstFeature.WETLAND_TYPE,
        attribute: firstFeature.ATTRIBUTE,
        acres: firstFeature.ACRES,
        featureCount: features.length,
      },
    };
  }

  /**
   * The wetlands service could not be reached. This was `hasWetlands: false`,
   * which the checklist saved as "No wetlands detected: passed". It is now no
   * reading: null, not false.
   */
  private unavailableWetlandsData() {
    return {
      status: "unavailable" as const,
      hasWetlands: null,
      classification: null,
      percentage: null,
      source: "National Wetlands Inventory (unavailable)",
      details: { message: "the National Wetlands Inventory could not be reached. Try again later." },
    };
  }

  async lookupSoilData(options: LookupOptions): Promise<LookupResult> {
    const lookupKey = this.generateLookupKey("soil", options);
    
    const sources = await storage.getDataSources({ category: "usda_soil", isEnabled: true });
    const soilSource = sources.find(s => s.key.includes("soil") || s.key.includes("ssurgo"));
    
    if (!options.forceRefresh && soilSource) {
      const cached = await this.getCachedData(lookupKey, soilSource.id);
      if (cached && cached.data) {
        return {
          success: true,
          source: soilSource.title,
          data: cached.data,
          cachedAt: cached.fetchedAt || undefined,
          fromCache: true,
        };
      }
    }

    try {
      const soilData = await this.querySoilService(options.latitude, options.longitude);
      
      if (soilSource) {
        await this.cacheData(soilSource.id, lookupKey, soilData, options.state, options.county);
      }
      
      return {
        success: true,
        source: "USDA NRCS Soil Survey",
        data: soilData,
        fromCache: false,
      };
    } catch (error) {
      logger.error("USDA soil lookup error", error);
      return {
        success: false,
        source: "USDA NRCS Soil Survey",
        data: {
          status: "unavailable",
          soilType: null,
          source: "USDA NRCS Soil Survey (unavailable)",
          details: { message: "the USDA soil survey could not be reached. Try again later." },
        },
        fromCache: false,
      };
    }
  }

  /** POST one T-SQL query to SDA and return { column: value } rows. */
  private async postSdaQuery(query: string, timeoutMs: number): Promise<Array<Record<string, string>>> {
    const baseUrl = "https://SDMDataAccess.nrcs.usda.gov/Tabular/post.rest";
    const response = await fetch(baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "User-Agent": "AcreOS Land Investment Platform",
      },
      // `json+columnname` so rows carry their column names (plain `json`
      // returns bare value arrays — live-verified 2026-07-28).
      body: `query=${encodeURIComponent(query)}&format=${encodeURIComponent("json+columnname")}`,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      throw new Error(`USDA Soil API error: ${response.status}`);
    }
    // SDA answers invalid SQL with an XML ServiceExceptionReport (HTTP 200) —
    // surface that as a real error instead of a JSON parse crash.
    const text = await response.text();
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new Error(`USDA Soil API returned non-JSON response: ${text.slice(0, 160)}`);
    }
    return parseSdaColumnRows(payload);
  }

  private async querySoilService(lat: number, lng: number): Promise<any> {
    // Uses SDA's documented point-intersection helper
    // (SDA_Get_Mukey_from_intersection_with_WktWgs84) — the previous
    // `mupolygonGeometry.STContains(...)` T-SQL is rejected by SDA today
    // (live-verified wave 2), which silently killed this lookup. Same
    // canonical pattern as data-source-broker.querySoilData; coordinates go
    // through safeWgs84 so nothing non-numeric can reach the query text.
    // The dominant-condition hydrologic group / drainage class come from
    // muaggatt, keyed on the same mukey. Output shape unchanged.
    const { latStr, lngStr } = safeWgs84(lat, lng);
    const query = `SELECT TOP 1 mu.musym, mu.muname, muag.hydgrpdcd, muag.drclassdcd FROM mapunit mu LEFT JOIN muaggatt muag ON muag.mukey = mu.mukey WHERE mu.mukey IN (SELECT mukey FROM SDA_Get_Mukey_from_intersection_with_WktWgs84('point(${lngStr} ${latStr})'))`;
    const rows = await this.postSdaQuery(query, 15000);
    const row = rows[0];

    return {
      soilType: row?.muname || "Unknown",
      soilSymbol: row?.musym || "Unknown",
      hydrologicGroup: row?.hydgrpdcd || "Unknown",
      drainageClass: row?.drclassdcd || "Unknown",
      source: "USDA NRCS SSURGO",
      lastUpdated: clock.now().toISOString(),
    };
  }

  async lookupEpaData(options: LookupOptions): Promise<LookupResult> {
    const lookupKey = this.generateLookupKey("epa", options);
    
    const sources = await storage.getDataSources({ category: "epa_superfund", isEnabled: true });
    const epaSource = sources.find(s => s.key.includes("epa") || s.key.includes("superfund"));
    
    if (!options.forceRefresh && epaSource) {
      const cached = await this.getCachedData(lookupKey, epaSource.id);
      if (cached && cached.data) {
        return {
          success: true,
          source: epaSource.title,
          data: cached.data,
          cachedAt: cached.fetchedAt || undefined,
          fromCache: true,
        };
      }
    }

    try {
      const radiusMiles = 3;
      const epaData = await this.queryEpaService(options.latitude, options.longitude, radiusMiles);
      
      if (epaSource) {
        await this.cacheData(epaSource.id, lookupKey, epaData, options.state, options.county);
      }
      
      return {
        success: true,
        source: "EPA Envirofacts",
        data: epaData,
        fromCache: false,
      };
    } catch (error) {
      logger.error("EPA data lookup error", error);
      return {
        success: false,
        source: "EPA Envirofacts",
        // No `nearbySites: []`: an empty list reads as "none nearby".
        data: {
          status: "unavailable",
          nearbySites: null,
          riskLevel: "unknown",
          source: "EPA Envirofacts (unavailable)",
          details: { message: "EPA's facility service could not be reached. Try again later." },
        },
        fromCache: false,
      };
    }
  }

  private async queryEpaService(lat: number, lng: number, radiusMiles: number): Promise<any> {
    const url = `https://data.epa.gov/efservice/tri_facility/latitude/${lat}/longitude/${lng}/radius/${radiusMiles}/JSON`;
    
    const response = await fetch(url, {
      headers: { "User-Agent": "AcreOS Land Investment Platform" },
      signal: AbortSignal.timeout(10000),
    });
    
    if (!response.ok) {
      throw new Error(`EPA API error: ${response.status}`);
    }
    
    const sites = await response.json();
    if (!Array.isArray(sites)) throw new Error("EPA gave no list of facilities");
    
    return {
      nearbySites: sites.slice(0, 10).map((site: any) => ({
        name: site.FACILITY_NAME,
        address: site.STREET_ADDRESS,
        city: site.CITY,
        state: site.STATE,
        distance: "Within " + radiusMiles + " miles",
      })),
      sitesWithinRadius: sites.length,
      riskLevel: sites.length > 5 ? "elevated" : sites.length > 0 ? "low" : "none",
      source: "EPA TRI",
      lastUpdated: clock.now().toISOString(),
    };
  }
}

export const dataSourceLookupService = new DataSourceLookupService();
