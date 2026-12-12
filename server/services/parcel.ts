/**
 * Parcel Boundary Service - layered lookup.
 * Order: parcelLayerOrder below (founder ruling 2026-09-29 #2).
 *
 * Cache freshness: 30 days
 */

import { db } from "../db";
import { countyGisEndpoints, type InsertParcelSnapshot } from "@shared/schema";
import { eq, and, ilike, inArray } from "drizzle-orm";
import { apnQueryVariants } from "@shared/parcel/parcelRef";
import { plainRefusal } from "@shared/refusal/plainRefusal";
import { tnCountyAt } from "@shared/landData/tnCounties";
import { blockedOutboundSource } from "./providers/blockedOutboundSources";
import { ownedParcelAtPoint } from "./landData/ownedParcelStore";
import {
  STATEWIDE_COUNTY,
  STATEWIDE_PARCEL_ENDPOINTS,
  statesForPoint,
  buildArcgisPointQueryParams,
} from "./statewideParcelEndpoints";
import { statewideFieldAnswer, statewideSource } from "./openData/statewideSourceRegistry";
import { maskParcelLookupResult } from "./openData/fieldMasking";
import { answerServes } from "@shared/openData/fieldClearance";
import {
  coverageDemandAffordance,
  refusalAffordanceEligible,
  terminalRefusalReason,
  type CoverageDemandAffordance,
  type CoverageDemandSurface,
  type CoverageRefusalReason,
} from "@shared/coverageDemand";
import { storage } from "../storage";
import { logger } from '../utils/logger';
import { recordProviderParcelFacts, coerceSaleDate } from "./data-cache/observation-log";
import * as providerIntel from "./providerIntelligence";
import { fetchGeo } from "./providers/fetchGeo";
import { lookupResultMayBeShared } from "../storage/gisRepo";
import { postureAllowsRedistribution } from "./providers/data-licenses";
import { clock } from "../utils/clock";

/**
 * Founder ruling 2026-09-29 #2 — parcel data from every source, layered, with
 * Regrid the primary parcel and owner layer once licensed.
 *
 * WHOSE key decides where Regrid sits (independent audit of 6b730aa):
 *  - The org's OWN Regrid key (BYOK): Regrid first. They connected it to get
 *    Regrid's data, on their own account.
 *  - AcreOS's platform licence: free county data first, Regrid behind it.
 *    The direct parcel routes debit no credit, so a platform Regrid call on a
 *    parcel the county publishes free would be AcreOS paying for data it had
 *    for nothing — on every drive-mode capture and bulk fetch.
 * A layer with no key is skipped, so until a key exists nothing changes. The
 * one-line change to make the platform licence primary everywhere is this
 * ordering. The shared snapshot cache sits in front of all of them, but only
 * ever holds rows its licence lets every org see (lookupResultMayBeShared).
 */
type ParcelLayer = "cache" | "regrid" | "county_gis" | "rapidapi";
const ORDER_OWN_REGRID_KEY: readonly ParcelLayer[] = ["cache", "regrid", "county_gis", "rapidapi"];
const ORDER_PLATFORM_KEY: readonly ParcelLayer[] = ["cache", "county_gis", "rapidapi", "regrid"];
function parcelLayerOrder(regrid: ResolvedRegridKey | null): readonly ParcelLayer[] {
  return regrid?.source === "org" ? ORDER_OWN_REGRID_KEY : ORDER_PLATFORM_KEY;
}

export interface ParcelLookupOptions {
  /** The org asking — its own (BYOK) Regrid key is used before the platform's. */
  organizationId?: number;
  /** The org's own key, already resolved by the caller (the provider registry's BYOK override). Never the platform key. */
  regridApiKey?: string | null;
  /**
   * P1-7 / A-2: the product surface this lookup serves, stamped onto the
   * demand affordance when the lookup refuses. Defaults to "parcel_lookup".
   * Attribution only — it never changes what a lookup returns.
   */
  surface?: CoverageDemandSurface;
}

/**
 * Founder decision 2026-11-03: a seeded STATEWIDE source (county = "*") may
 * answer a lookup only when the registry clears it for point lookup
 * (statewideSourceRegistry.ts, LOOKUP_CLEARANCE, which mirrors dossier
 * register §8.4). A gated row is treated exactly as if it were not seeded,
 * so the lookup falls through to the next source or to Regrid unchanged.
 * Per-county rows are not statewide sources and pass untouched.
 */
function statewideRowMayServe(endpoint: { county: string; state: string }): boolean {
  if (endpoint.county !== STATEWIDE_COUNTY) return true;
  const answer = statewideFieldAnswer(statewideSource(endpoint.state), "lookupDisplay");
  return answerServes(answer, "geometry") && answerServes(answer, "identifiers");
}

/** The masked statewide result, or null when the answer serves no geometry. */
function maskStatewideResult(result: ParcelLookupResult, state: string): ParcelLookupResult | null {
  const masked = maskParcelLookupResult(result, statewideFieldAnswer(statewideSource(state), "lookupDisplay"));
  return masked.found ? masked : null;
}

/** A source's owner field, or null. "Unknown" was written here, and read downstream as a name. */
function ownerOrNull(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const t = String(v).trim();
  return t && t.toLowerCase() !== "unknown" ? t : null;
}

const REGRID_NOT_CONFIGURED = "Regrid API key not configured. Please add REGRID_API_KEY to secrets.";

interface ResolvedRegridKey {
  key: string;
  /** "org" — the customer's own key (their account); "platform" — AcreOS's licence. */
  source: "org" | "platform";
}

async function resolveRegridKey(opts?: ParcelLookupOptions): Promise<ResolvedRegridKey | null> {
  const platform = process.env.REGRID_API_KEY || null;
  // Only ever the org's own key: the Regrid provider hands one down solely
  // when the registry resolved it from the org's BYOK vault (never the
  // platform licence), so it is the org's by construction.
  if (opts?.regridApiKey) return { key: opts.regridApiKey, source: "org" };
  if (opts?.organizationId) {
    try {
      const { resolveProviderCredential } = await import("./providers/resolveProviderCredential");
      const own = await resolveProviderCredential(opts.organizationId, {
        channel: "regrid",
        legacyProvider: "regrid",
        legacyField: "apiKey",
      });
      if (own) return { key: own, source: "org" };
    } catch (error) {
      logger.warn("[Parcel] could not read the org's Regrid key; using the platform key", {
        metadata: { organizationId: opts.organizationId, error: error instanceof Error ? error.message : String(error) },
      });
    }
  }
  return platform ? { key: platform, source: "platform" } : null;
}


interface RegridParcel {
  type: "Feature";
  geometry: {
    type: "Polygon" | "MultiPolygon";
    coordinates: number[][][] | number[][][][];
  };
  properties: {
    ll_uuid: string;
    parcelnumb: string;
    owner: string;
    mail_addno?: string;
    mail_addpref?: string;
    mail_addstr?: string;
    mail_addsttyp?: string;
    mail_addr2?: string;
    mail_city?: string;
    mail_state2?: string;
    mail_zip?: string;
    saddno?: string;
    saddpref?: string;
    saddstr?: string;
    saddsttyp?: string;
    scity?: string;
    szip?: string;
    state2?: string;
    county?: string;
    ll_gisacre?: number;
    ll_stable_id?: string;
    path?: string;
    lat?: number;
    lon?: number;
    taxamt?: string;
    [key: string]: unknown;
  };
}

interface RegridResponse {
  results?: RegridParcel[];
  parcels?: {
    type: "FeatureCollection";
    features: RegridParcel[];
  };
  status?: string;
  message?: string;
}

export interface ParcelLookupResult {
  found: boolean;
  source?: "county_gis" | "regrid" | "rapidapi" | "cache" | "owned";
  /**
   * County results only: whether the endpoint that answered has reviewed
   * terms allowing its rows to be cached for and re-served to every org
   * (`county_gis_endpoints.redistributable`). Unset means no (DEFECT-0202).
   */
  countyRedistributable?: boolean;
  parcel?: {
    apn: string;
    boundary: {
      type: "Polygon" | "MultiPolygon";
      coordinates: number[][][] | number[][][][];
    };
    centroid: {
      lat: number;
      lng: number;
    };
    data: {
      regridId: string;
      /** null when the source names no owner — never a placeholder. */
      owner: string | null;
      ownerAddress: string;
      taxAmount: string;
      lastUpdated: string;
      acres?: number;
      county?: string;
      state?: string;
      // Widened facts (Tier 2A, elevation blueprint 2026-06-10) — captured
      // opportunistically when the source exposes them; all optional.
      assessedValue?: number | string;
      marketValue?: number | string;
      taxStatus?: string;
      lastSalePrice?: number | string;
      /** ISO string, datelike string, or ArcGIS epoch-ms number. */
      lastSaleDate?: string | number;
    };
  };
  error?: string;
  /**
   * P1-7 / A-2: on a miss (found:false), WHY the lookup refused, in the
   * shared demand taxonomy (shared/coverageDemand.ts). Absent on a hit.
   * Additive only — a hit's shape and a miss's `error` string are exactly
   * what they were before this field existed.
   */
  refusalReason?: CoverageRefusalReason;
  /**
   * P1-7 / A-2: on a refusal a surface may act on (gated / no_endpoint /
   * no_key — never a terminal not_found), the "request this county"
   * affordance to render at the moment of refusal. Absent on a hit and on
   * a terminal not-found.
   */
  demand?: CoverageDemandAffordance;
}

/**
 * Defensive ArcGIS attribute pick: first non-empty value among candidate
 * field names (county schemas vary wildly). Case-insensitive on key.
 */
function pickAttr(attrs: Record<string, unknown>, candidates: string[]): unknown {
  const lowerMap = new Map<string, unknown>();
  for (const key of Object.keys(attrs)) lowerMap.set(key.toLowerCase(), attrs[key]);
  for (const cand of candidates) {
    const v = lowerMap.get(cand.toLowerCase());
    if (v !== null && v !== undefined && v !== "") return v;
  }
  return undefined;
}

/**
 * Widened county-GIS facts (Tier 2A): assessed/market value, tax status, and
 * sale history when the layer exposes them. Explicit fieldMappings win;
 * common assessor field names are the fallback. Absent fields stay undefined —
 * never defaulted.
 */
function gisWidenedFacts(
  attrs: Record<string, unknown>,
  mappings: Record<string, string>,
): Pick<
  NonNullable<ParcelLookupResult["parcel"]>["data"],
  "assessedValue" | "marketValue" | "taxStatus" | "lastSalePrice" | "lastSaleDate"
> {
  const assessed = mappings.assessedValue
    ? attrs[mappings.assessedValue]
    : pickAttr(attrs, ["ASSESSED_VALUE", "ASSESSEDVALUE", "ASSDVALUE", "ASSD_TOTAL", "TOTASSDVAL", "TOTAL_ASSESSED", "TOTALVAL", "ASMT_TOTAL"]);
  const market = mappings.marketValue
    ? attrs[mappings.marketValue]
    : pickAttr(attrs, ["MARKET_VALUE", "MARKETVALUE", "MKTVAL", "FULL_CASH_VALUE", "FULLCASHVALUE", "TOTAL_MARKET"]);
  const taxStatus = mappings.taxStatus
    ? attrs[mappings.taxStatus]
    : pickAttr(attrs, ["TAX_STATUS", "TAXSTATUS", "DELINQUENT", "TAX_DELINQUENT"]);
  const salePrice = mappings.lastSalePrice
    ? attrs[mappings.lastSalePrice]
    : pickAttr(attrs, ["SALE_PRICE", "SALEPRICE", "SALEAMT", "LAST_SALE_PRICE", "LASTSALEPRICE"]);
  const saleDate = mappings.lastSaleDate
    ? attrs[mappings.lastSaleDate]
    : pickAttr(attrs, ["SALE_DATE", "SALEDATE", "SALEDT", "LAST_SALE_DATE", "LASTSALEDATE", "DEED_DATE", "DEEDDATE", "TRANSFER_DATE"]);

  return {
    assessedValue: assessed as number | string | undefined,
    marketValue: market as number | string | undefined,
    taxStatus: taxStatus === undefined ? undefined : String(taxStatus),
    lastSalePrice: salePrice as number | string | undefined,
    // Raw value preserved — ArcGIS commonly returns epoch-ms numbers, and
    // coerceSaleDate (observation-log) handles both shapes downstream.
    lastSaleDate: saleDate as string | number | undefined,
  };
}

interface ArcGISFeature {
  attributes: Record<string, unknown>;
  geometry?: {
    rings?: number[][][];
    x?: number;
    y?: number;
  };
}

interface ArcGISResponse {
  features?: ArcGISFeature[];
  error?: { message: string };
}

function calculateCentroid(geometry: GeoJSON.Geometry | RegridParcel["geometry"]): { lat: number; lng: number } {
  // Handle Point geometry - return the point itself as centroid
  if (geometry.type === "Point") {
    const coords = geometry.coordinates as number[];
    return { lng: coords[0], lat: coords[1] };
  }
  
  // Handle LineString - use midpoint
  if (geometry.type === "LineString") {
    const coords = geometry.coordinates as number[][];
    if (coords.length === 0) return { lat: 0, lng: 0 };
    const mid = Math.floor(coords.length / 2);
    return { lng: coords[mid][0], lat: coords[mid][1] };
  }
  
  let coords: number[][] = [];
  
  if (geometry.type === "Polygon") {
    coords = (geometry.coordinates as number[][][])[0] as number[][];
  } else if (geometry.type === "MultiPolygon") {
    coords = ((geometry.coordinates as number[][][][])[0] as number[][][])[0];
  }
  
  if (!coords || coords.length === 0) {
    return { lat: 0, lng: 0 };
  }
  
  let totalLng = 0;
  let totalLat = 0;
  
  for (const coord of coords) {
    totalLng += coord[0];
    totalLat += coord[1];
  }
  
  return {
    lng: totalLng / coords.length,
    lat: totalLat / coords.length,
  };
}

/**
 * Convert Web Mercator (EPSG:3857) to WGS84 (EPSG:4326)
 * Used when ArcGIS returns coordinates in meters instead of degrees
 */
function webMercatorToWGS84(x: number, y: number): { lat: number; lng: number } {
  const lng = (x * 180) / 20037508.34;
  const lat = (Math.atan(Math.exp((y * Math.PI) / 20037508.34)) * 360) / Math.PI - 90;
  return { lat, lng };
}

/**
 * Check if coordinates are in Web Mercator format (very large values)
 * and convert to WGS84 if needed
 */
function normalizeCoordinates(lat: number, lng: number): { lat: number; lng: number } {
  // If values are way outside normal lat/lng range, they're likely Web Mercator
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    // Web Mercator: x is longitude, y is latitude in meters
    return webMercatorToWGS84(lng, lat);
  }
  return { lat, lng };
}

/**
 * Validate that coordinates are within valid WGS84 bounds
 */
function isValidLatLng(lat: number, lng: number): boolean {
  return lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180;
}

/**
 * Convert polygon ring coordinates from Web Mercator to WGS84 if needed
 * ArcGIS rings are [lng, lat] pairs (x, y in Web Mercator)
 */
function normalizePolygonRings(rings: number[][][]): number[][][] {
  return rings.map(ring => 
    ring.map(coord => {
      const x = coord[0]; // lng in degrees or x in meters
      const y = coord[1]; // lat in degrees or y in meters
      
      // Check if coordinates are in Web Mercator (very large values)
      if (Math.abs(x) > 180 || Math.abs(y) > 90) {
        const converted = webMercatorToWGS84(x, y);
        return [converted.lng, converted.lat];
      }
      return [x, y];
    })
  );
}

function formatOwnerAddress(props: RegridParcel["properties"]): string {
  const parts = [
    props.mail_addno,
    props.mail_addpref,
    props.mail_addstr,
    props.mail_addsttyp,
  ].filter(Boolean).join(" ");
  
  const cityStateZip = [
    props.mail_city,
    props.mail_state2,
    props.mail_zip,
  ].filter(Boolean).join(", ");
  
  return [parts, props.mail_addr2, cityStateZip].filter(Boolean).join(", ");
}

/**
 * Lookup parcel from County GIS endpoint
 */
/**
 * P1-7 / A-2: optional out-param a caller may pass to learn WHY the county
 * layer refused, without changing this function's contract — it still
 * returns null on every miss, exactly as before, for every caller that does
 * not pass one (the gate's own tests pin the null).
 */
export interface CountyGisMissInfo {
  refusalReason?: CoverageRefusalReason;
}

export async function lookupFromCountyGIS(
  apn: string,
  state: string,
  county: string,
  missInfo?: CountyGisMissInfo
): Promise<ParcelLookupResult | null> {
  try {
    const normalizedCounty = county.toLowerCase().replace(/ county$/i, "").trim();
    const normalizedState = state.toUpperCase();

    // W2 on-demand county pipeline: a search in a county is demand for owning
    // that county's free parcels. Records the job (or the honest refusal)
    // once and bumps demand after; fire-and-forget, never blocks the lookup.
    void import("./landData/countyPipeline")
      .then(({ enqueueCountyProcessing }) => enqueueCountyProcessing(normalizedState, normalizedCounty))
      .catch((err) =>
        logger.warn("[CountyGIS] county pipeline enqueue failed", {
          metadata: { county, state, error: err instanceof Error ? err.message : String(err) },
        }),
      );
    
    // Single efficient query to find matching endpoint
    const endpoints = await db
      .select()
      .from(countyGisEndpoints)
      .where(
        and(
          eq(countyGisEndpoints.state, normalizedState),
          eq(countyGisEndpoints.isActive, true)
        )
      );
    
    // Find the endpoint matching the county (case-insensitive). A statewide
    // row not cleared for lookup is invisible here, as if never seeded.
    const matchingEndpoint = endpoints.find(e =>
      statewideRowMayServe(e) &&
      e.county.toLowerCase().replace(/ county$/i, "").trim() === normalizedCounty
    );
    
    if (!matchingEndpoint) {
      logger.debug("[CountyGIS] No endpoint found", { metadata: { county, state, endpointsChecked: endpoints.length } });
      // P1-7 / A-2: name WHY nothing matched. A seeded statewide row for this
      // state that the lookup gate does not clear was filtered out above by
      // statewideRowMayServe — that is a GATE refusal, not a missing endpoint,
      // and the demand record must say so: until this distinction existed a
      // gated refusal was indistinguishable from a not-found downstream.
      // The gate is not loosened in any way — the row still serves nothing.
      const gatedStatewide = endpoints.some(
        (e) => e.county === STATEWIDE_COUNTY && !statewideRowMayServe(e),
      );
      const refusalReason: CoverageRefusalReason = gatedStatewide ? "gated" : "no_endpoint";
      if (missInfo) missInfo.refusalReason = refusalReason;
      // Demand-driven discovery-on-miss (Iris/Iyari): a miss for an unseeded
      // county enqueues it for background ArcGIS discovery so the next lookup
      // for this county hits free instead of falling through to paid Regrid.
      // Fire-and-forget — never block or fail the lookup on the enqueue. The
      // refusal reason rides along so the queue records the demand's source.
      void import("./coverageLedger")
        .then(({ enqueueCountyForDiscovery }) =>
          enqueueCountyForDiscovery(normalizedState, normalizedCounty, { refusalReason }),
        )
        .catch((err) =>
          logger.warn("[CountyGIS] discovery enqueue failed", {
            metadata: { county, state, error: err instanceof Error ? err.message : String(err) },
          }),
        );
      return null;
    }
    
    logger.info("[CountyGIS] Found endpoint", { metadata: { county, state, endpointType: matchingEndpoint.endpointType } });
    
    if (matchingEndpoint.endpointType === "arcgis_rest" || matchingEndpoint.endpointType === "arcgis_feature") {
      return await queryArcGISEndpoint(apn, matchingEndpoint);
    }
    
    logger.warn("[CountyGIS] Unsupported endpoint type", { metadata: { endpointType: matchingEndpoint.endpointType } });
    return null;
  } catch (error) {
    logger.error("[CountyGIS] Lookup error", error);
    return null;
  }
}

/**
 * Convert one ArcGIS feature (attributes + polygon/point geometry) into
 * our parcel shape using the endpoint's field mappings. Shared by the
 * APN where-clause path and the point-intersection path.
 */
function arcgisFeatureToParcel(
  feature: ArcGISFeature,
  endpoint: typeof countyGisEndpoints.$inferSelect,
  fallbackApn: string
): NonNullable<ParcelLookupResult["parcel"]> {
  const attrs = feature.attributes;
  const mappings = (endpoint.fieldMappings as Record<string, string>) || {};
  const apnField = endpoint.apnField || "APN";
  const data = {
    regridId: "",
    owner: ownerOrNull(attrs[mappings.owner || endpoint.ownerField || "OWNER"]),
    ownerAddress: String(attrs[mappings.address || "SITUS"] || ""),
    taxAmount: String(attrs[mappings.taxAmount || "TAXAMT"] || ""),
    lastUpdated: clock.now().toISOString(),
    acres: attrs[mappings.acres || "ACRES"] as number | undefined,
    // Statewide rows carry the "*" sentinel — never report it as a county name.
    county: endpoint.county === STATEWIDE_COUNTY ? undefined : endpoint.county,
    state: endpoint.state,
    ...gisWidenedFacts(attrs, mappings),
  };
  const apn = String(attrs[mappings.apn || apnField] || fallbackApn);

  if (feature.geometry?.rings) {
    const rings = feature.geometry.rings;
    // Convert boundary coordinates from Web Mercator to WGS84 if needed
    const normalizedRings = normalizePolygonRings(rings);

    let centroid = { lat: 0, lng: 0 };
    const firstRing = rings[0] || [];
    if (firstRing.length > 0) {
      let sumX = 0, sumY = 0;
      for (const coord of firstRing) {
        sumX += coord[0];
        sumY += coord[1];
      }
      // Convert from Web Mercator if needed
      centroid = normalizeCoordinates(sumY / firstRing.length, sumX / firstRing.length);
    }

    return {
      apn,
      boundary: { type: "Polygon" as const, coordinates: normalizedRings },
      centroid,
      data,
    };
  }

  // Point geometry (or none): normalize from potential Web Mercator format
  const normalized = normalizeCoordinates(feature.geometry?.y || 0, feature.geometry?.x || 0);
  return {
    apn,
    boundary: { type: "Polygon" as const, coordinates: [] },
    centroid: normalized,
    data,
  };
}

/**
 * Query ArcGIS REST endpoint for parcel data
 */
async function queryArcGISEndpoint(
  apn: string,
  endpoint: typeof countyGisEndpoints.$inferSelect
): Promise<ParcelLookupResult | null> {
  try {
    const apnField = endpoint.apnField || "APN";
    // ONE answer for "what counts as punctuation in an APN" —
    // shared/parcel/parcelRef.ts. This was open-coded here and in the other
    // lookup below, both stripping only /[-\s]/, so counties whose APNs
    // separate with dots or slashes got a fan-out that was really one spelling.
    const apnVariants = apnQueryVariants(apn);
    
    for (const apnVariant of apnVariants) {
      const baseUrl = endpoint.baseUrl.replace(/\/$/, "");
      const layerId = endpoint.layerId || "0";
      
      const whereClause = `${apnField} = '${apnVariant}'`;
      const params = new URLSearchParams({
        where: whereClause,
        outFields: "*",
        returnGeometry: "true",
        f: "json",
        ...((endpoint.additionalParams as Record<string, string>) || {}),
      });
      
      const url = `${baseUrl}/${layerId}/query?${params.toString()}`;
      logger.debug("[CountyGIS] Querying", { metadata: { url: url.substring(0, 100) } });
      
      // Free county/state GIS endpoint: timeout + bounded retry + per-host
      // limiter + SSRF guard + contactable UA via the shared geo fetch helper.
      const response = await fetchGeo(url, {
        headers: { "Accept": "application/json" },
      });

      if (!response.ok) continue;
      
      const data = await response.json() as ArcGISResponse;
      
      if (data.error) {
        logger.warn("[CountyGIS] API error", { metadata: { message: data.error.message } });
        continue;
      }
      
      if (data.features && data.features.length > 0) {
        const geometry = arcgisFeatureToParcel(data.features[0], endpoint, apn);

        logger.info("[CountyGIS] Found parcel", { metadata: { county: endpoint.county, state: endpoint.state } });
        
        await db
          .update(countyGisEndpoints)
          .set({ 
            lastVerified: clock.now(),
            isVerified: true,
            errorCount: 0,
          })
          .where(eq(countyGisEndpoints.id, endpoint.id));
        
        const served: ParcelLookupResult = {
          found: true,
          source: "county_gis",
          countyRedistributable: postureAllowsRedistribution(endpoint.redistributable),
          parcel: geometry,
        };
        // Statewide rows serve through the field-level mask (I-6); county rows pass untouched.
        if (endpoint.county === STATEWIDE_COUNTY) return maskStatewideResult(served, endpoint.state);
        return served;
      }
    }
    
    return null;
  } catch (error) {
    logger.error("[CountyGIS] Query error", error instanceof Error ? error : undefined, { metadata: { county: endpoint.county } });
    
    await db
      .update(countyGisEndpoints)
      .set({ 
        errorCount: (endpoint.errorCount || 0) + 1,
        lastError: error instanceof Error ? error.message : String(error),
      })
      .where(eq(countyGisEndpoints.id, endpoint.id));
    
    return null;
  }
}

/**
 * FREE point-intersection parcel lookup against seeded STATEWIDE GIS
 * endpoints (Open-Data Program Phase 3). Rows with county = "*" cover a
 * whole state; a coordinate is routed to candidate states via bounding
 * box, then each candidate's ArcGIS layer is queried with a point
 * geometry (a point sits in exactly one parcel, so — unlike an APN
 * where-clause — a statewide layer is unambiguous). Returns null when no
 * seeded statewide service covers the point, so callers fall through to
 * the existing paid path.
 */
export async function lookupFromCountyGISByPoint(
  lat: number,
  lng: number,
  missInfo?: CountyGisMissInfo & { gatedState?: string }
): Promise<ParcelLookupResult | null> {
  if (!isValidLatLng(lat, lng)) return null;

  const candidateStates = statesForPoint(lat, lng);
  if (candidateStates.length === 0) return null;

  let endpoints: (typeof countyGisEndpoints.$inferSelect)[] = [];
  try {
    endpoints = await db
      .select()
      .from(countyGisEndpoints)
      .where(
        and(
          inArray(countyGisEndpoints.state, candidateStates),
          eq(countyGisEndpoints.county, STATEWIDE_COUNTY),
          eq(countyGisEndpoints.isActive, true)
        )
      );
  } catch (error) {
    logger.error("[CountyGIS] Statewide endpoint query error", error);
    return null;
  }

  for (const endpoint of endpoints) {
    if (endpoint.endpointType !== "arcgis_rest" && endpoint.endpointType !== "arcgis_feature") {
      continue;
    }
    // A blocked source (founder decision 2026-10-11) is skipped before any
    // request — whatever row carries it. fetchGeo and the process fetch guard
    // refuse it too; this keeps the refusal out of the error counters.
    if (blockedOutboundSource(endpoint.baseUrl)) continue;
    // Not cleared for point lookup (founder decision 2026-11-03): skipped
    // before any request, as if never seeded.
    if (!statewideRowMayServe(endpoint)) {
      // P1-7 / A-2: record the gate refusal for callers that ask — the row
      // still serves nothing; only the refusal gains a name.
      if (missInfo && !missInfo.gatedState) {
        missInfo.refusalReason = "gated";
        missInfo.gatedState = endpoint.state;
      }
      continue;
    }
    try {
      const baseUrl = endpoint.baseUrl.replace(/\/$/, "");
      const layerId = endpoint.layerId || "0";
      const params = buildArcgisPointQueryParams(
        lat,
        lng,
        endpoint.additionalParams as Record<string, string> | null
      );
      const url = `${baseUrl}/${layerId}/query?${params.toString()}`;
      logger.debug("[CountyGIS] Statewide point query", {
        metadata: { state: endpoint.state, url: url.substring(0, 100) },
      });

      const response = await fetchGeo(url, { headers: { Accept: "application/json" } });
      if (!response.ok) continue;

      const data = await response.json() as ArcGISResponse;
      if (data.error) {
        logger.warn("[CountyGIS] Statewide point query API error", {
          metadata: { state: endpoint.state, message: data.error.message },
        });
        continue;
      }
      if (!data.features || data.features.length === 0) continue;

      const parcel = arcgisFeatureToParcel(data.features[0], endpoint, "");
      logger.info("[CountyGIS] Found parcel via statewide point query (FREE)", {
        metadata: { state: endpoint.state },
      });

      await db
        .update(countyGisEndpoints)
        .set({ lastVerified: clock.now(), isVerified: true, errorCount: 0 })
        .where(eq(countyGisEndpoints.id, endpoint.id));

      // Field-level mask (I-6): a cleared statewide source serves only the
      // field groups its clearance names; the rest are stripped here.
      const masked = maskStatewideResult(
        {
          found: true,
          source: "county_gis",
          countyRedistributable: postureAllowsRedistribution(endpoint.redistributable),
          parcel,
        },
        endpoint.state,
      );
      if (!masked) continue;
      return masked;
    } catch (error) {
      logger.error(
        "[CountyGIS] Statewide point query error",
        error instanceof Error ? error : undefined,
        { metadata: { state: endpoint.state } }
      );
      await db
        .update(countyGisEndpoints)
        .set({
          errorCount: (endpoint.errorCount || 0) + 1,
          lastError: error instanceof Error ? error.message : String(error),
        })
        .where(eq(countyGisEndpoints.id, endpoint.id));
    }
  }

  return null;
}

/**
 * Cache freshness in days
 */
const CACHE_FRESHNESS_DAYS = 30;

/**
 * Convert cached snapshot to ParcelLookupResult format
 */
function snapshotToResult(snapshot: {
  apn: string;
  boundary: { type: "Polygon" | "MultiPolygon"; coordinates: number[][][] | number[][][][]; } | null;
  centroid: { lat: number; lng: number } | null;
  owner: string | null;
  ownerAddress: string | null;
  taxAmount: string | null;
  acres: string | null;
  county: string;
  state: string;
  sourceId: string | null;
  fetchedAt: Date | null;
  assessedValue?: string | null;
  marketValue?: string | null;
  lastSalePrice?: string | null;
  lastSaleDate?: Date | null;
}): ParcelLookupResult {
  return {
    found: true,
    source: "cache",
    parcel: {
      apn: snapshot.apn,
      boundary: snapshot.boundary || { type: "Polygon", coordinates: [] },
      centroid: snapshot.centroid || { lat: 0, lng: 0 },
      data: {
        regridId: snapshot.sourceId || "",
        owner: ownerOrNull(snapshot.owner),
        ownerAddress: snapshot.ownerAddress || "",
        taxAmount: snapshot.taxAmount || "",
        lastUpdated: snapshot.fetchedAt?.toISOString() || clock.now().toISOString(),
        acres: snapshot.acres ? parseFloat(snapshot.acres) : undefined,
        county: snapshot.county,
        state: snapshot.state,
        // Tier 2A widened facts — surfaced from the snapshot when present.
        assessedValue: snapshot.assessedValue ?? undefined,
        marketValue: snapshot.marketValue ?? undefined,
        lastSalePrice: snapshot.lastSalePrice ?? undefined,
        lastSaleDate: snapshot.lastSaleDate?.toISOString(),
      },
    },
  };
}

/**
 * Store parcel result in cache
 */
async function cacheParcelResult(result: ParcelLookupResult, state: string, county: string, organizationId?: number): Promise<void> {
  if (!result.found || !result.parcel) return;

  // Iyari — the acorn: append every fact this lookup resolved as an immutable
  // observation BEFORE we overwrite the snapshot cache. Fire-and-forget; never
  // block or fail the cache write. Read each fact defensively.
  // Tier 2A: widened to assessed/market value, tax status, and sale history —
  // the sale facts are recorded as DATED observations (observedAt = sale date)
  // so the tenure clock gains real historical depth, not platform-age depth.
  const snapshotSource = result.source === "regrid" || result.source === "rapidapi" ? result.source : "county_gis";
  // A county row is shareable only when ITS endpoint's terms were reviewed —
  // carried on the result, never inferred from the source family.
  const shareable = lookupResultMayBeShared(snapshotSource, result.countyRedistributable);
  // A proprietary fact recorded with no org reads as PLATFORM data to every
  // org (parcel biography, delta detector, county rollups) — the same
  // redistribution the snapshot gate closes. Recorded only under the org that
  // looked it up (audit of 6b730aa); public county facts stay platform-wide.
  if (result.parcel.apn && state && county && (shareable || organizationId)) {
    const d = result.parcel.data ?? ({} as NonNullable<ParcelLookupResult["parcel"]>["data"]);
    void recordProviderParcelFacts({
      apn: result.parcel.apn,
      state: state.toUpperCase(),
      county,
      source: result.source ?? "unknown",
      organizationId: organizationId ?? null,
      owner: d.owner,
      ownerAddress: d.ownerAddress,
      taxAmount: d.taxAmount || undefined,
      acres: d.acres ?? undefined,
      assessedValue: d.assessedValue,
      marketValue: d.marketValue,
      taxStatus: d.taxStatus,
      lastSalePrice: d.lastSalePrice,
      lastSaleDate: d.lastSaleDate,
    });
  }

  // The snapshot is a GLOBAL cache: a row every org may read. Write one only
  // when the source's licence allows re-serving it to everyone.
  if (!shareable) return;

  try {
    const saleDate = coerceSaleDate(result.parcel.data.lastSaleDate);
    const toNumericStr = (v: number | string | undefined): string | null => {
      if (v === undefined || v === null || v === "") return null;
      const n = Number(String(v).replace(/[$,\s]/g, ""));
      return Number.isFinite(n) ? String(n) : null;
    };
    const snapshotData: InsertParcelSnapshot = {
      apn: result.parcel.apn,
      state: state.toUpperCase(),
      county: county,
      source: snapshotSource,
      sourceId: result.parcel.data.regridId || null,
      boundary: result.parcel.boundary,
      centroid: result.parcel.centroid,
      owner: result.parcel.data.owner,
      ownerAddress: result.parcel.data.ownerAddress,
      acres: result.parcel.data.acres?.toString() || null,
      taxAmount: result.parcel.data.taxAmount || null,
      // Tier 2A widened facts — persisted so the snapshot stays the full
      // "current best view" and the sale-history backfill has a substrate.
      assessedValue: toNumericStr(result.parcel.data.assessedValue),
      marketValue: toNumericStr(result.parcel.data.marketValue),
      lastSalePrice: toNumericStr(result.parcel.data.lastSalePrice),
      lastSaleDate: saleDate,
    };

    await storage.upsertParcelSnapshot(snapshotData);
    logger.info("[ParcelCache] Cached parcel", { metadata: { apn: result.parcel.apn, county, state } });
  } catch (error) {
    logger.error("[ParcelCache] Failed to cache parcel", error);
  }
}

/**
 * Layered parcel lookup, in parcelLayerOrder. A layer that finds the parcel
 * answers; one that misses, errors or has no key hands on to the next.
 */
export async function lookupParcelByAPN(
  apn: string,
  stateCountyPath?: string,
  organizationId?: number,
  opts: ParcelLookupOptions = {},
): Promise<ParcelLookupResult> {
  let state = "";
  let county = "";

  if (stateCountyPath) {
    const parts = stateCountyPath.replace(/^\/us\//i, "").split("/");
    if (parts.length >= 1) state = parts[0].toUpperCase();
    if (parts.length >= 2) county = parts[1].replace(/-/g, " ");
  }
  const orgId = opts.organizationId ?? organizationId;
  let lastMiss: ParcelLookupResult | null = null;
  // P1-7 / A-2: the county layer's refusal reason, when it refuses — carried
  // to the terminal miss so the refusal is named, never just "not found".
  let countyLayerReason: CoverageRefusalReason | null = null;
  const regridKey = await resolveRegridKey({ ...opts, organizationId: orgId });

  for (const layer of parcelLayerOrder(regridKey)) {
    if (layer === "cache") {
      if (!state || !county) continue;
      try {
        const cachedSnapshot = await storage.getParcelSnapshot(apn, state, county, CACHE_FRESHNESS_DAYS);
        if (cachedSnapshot) {
          logger.info("[Parcel] Found in cache", { metadata: { ageDays: Math.round((clock.nowMs() - (cachedSnapshot.fetchedAt?.getTime() || 0)) / (1000 * 60 * 60 * 24)) } });
          // Tier 2A cache telemetry. avoidedCostCents stays 0 — no provider
          // cost is provably avoided here (never invent a saving).
          void providerIntel.recordLookup({
            providerName: "parcel_snapshot_cache",
            category: "parcel_boundary",
            inputType: "apn",
            success: true,
            cached: true,
            cacheLane: "parcel_snapshots",
            avoidedCostCents: 0,
            costCents: 0,
            organizationId: orgId,
            state,
            county,
          });
          return snapshotToResult(cachedSnapshot);
        }
      } catch (error) {
        logger.error("[ParcelCache] Cache lookup error", error);
      }
    } else if (layer === "regrid") {
      if (!regridKey) continue;
      const regridResult = await lookupFromRegrid(apn, stateCountyPath, regridKey.key);
      if (regridResult.found) {
        logger.info("[Parcel] Found via Regrid");
        if (state && county) await cacheParcelResult(regridResult, state, county, orgId);
        return regridResult;
      }
      lastMiss = regridResult;
    } else if (layer === "county_gis") {
      if (!state || !county) continue;
      const countyMiss: CountyGisMissInfo = {};
      const countyResult = await lookupFromCountyGIS(apn, state, county, countyMiss);
      if (countyMiss.refusalReason) countyLayerReason = countyMiss.refusalReason;
      if (countyResult?.found) {
        logger.info("[Parcel] Found via County GIS (FREE)");
        await cacheParcelResult(countyResult, state, county, orgId);
        return countyResult;
      }
    } else if (layer === "rapidapi") {
      if (!orgId) continue;
      const rapidApiResult = await lookupFromRapidAPI(apn, state, county, orgId);
      if (rapidApiResult?.found) {
        logger.info("[Parcel] Found via RapidAPI Property Lines (BYOK)");
        await cacheParcelResult(rapidApiResult, state, county, orgId);
        return rapidApiResult;
      }
    }
  }

  // P1-7 / A-2: the terminal miss carries its refusal reason and, when the
  // refusal is one coverage work can move, the request affordance. The
  // `error` string is exactly what this return produced before.
  const refusalReason = terminalRefusalReason({
    countyLayerReason,
    regridKeyPresent: !!regridKey,
  });
  const terminal: ParcelLookupResult =
    lastMiss ?? { found: false, error: regridKey ? `Parcel not found for APN: ${apn}` : REGRID_NOT_CONFIGURED };
  return {
    ...terminal,
    refusalReason,
    ...(refusalAffordanceEligible(refusalReason) && state && county
      ? {
          demand: coverageDemandAffordance({
            state,
            county,
            reason: refusalReason,
            surface: opts.surface ?? "parcel_lookup",
          }),
        }
      : {}),
  };
}

/**
 * RapidAPI Property Lines lookup (cheaper than Regrid)
 * Uses BYOK credentials from organization's integration settings
 */
async function lookupFromRapidAPI(
  apn: string,
  state: string,
  county: string,
  organizationId: number
): Promise<ParcelLookupResult | null> {
  // Fetch the org-specific RapidAPI key: canonical vault first, legacy
  // organizationIntegrations as the transition fallback (P9-2f — the
  // resolveProviderCredential flip every other provider already made).
  // One behaviour tightening rides along, deliberately: the resolver
  // honours the legacy row's isEnabled flag, which this read previously
  // ignored — a disabled rapidapi integration no longer supplies a key.
  let rapidApiKey: string | null = null;

  try {
    const { resolveProviderCredential } = await import("./providers/resolveProviderCredential");
    rapidApiKey = await resolveProviderCredential(organizationId, {
      channel: "rapidapi",
      legacyProvider: "rapidapi",
      legacyField: "apiKey",
    });
    if (rapidApiKey) {
      logger.info("[RapidAPI] Using org BYOK key", { metadata: { organizationId } });
    }
  } catch (error) {
    logger.error("[RapidAPI] Failed to resolve org credential", error);
  }
  
  // Fall back to environment variable for single-tenant deployments
  if (!rapidApiKey) {
    rapidApiKey = process.env.RAPIDAPI_KEY || null;
  }
  
  if (!rapidApiKey) {
    logger.debug("[RapidAPI] No RapidAPI key configured, skipping");
    return null;
  }
  
  try {
    // RapidAPI Property Lines works with lat/lng, not APN directly
    // We need coordinates - if we don't have them, we can't use this API
    // Try to get coordinates from a geocoding step or skip
    
    // For now, try the parcel lookup by address approach
    // The API has an endpoint to get boundaries by coordinates
    const stateCode = state.toUpperCase();
    
    // Try to look up using the get_boundaries_by_coordinate endpoint
    // First, we need coordinates. Let's see if we can get them from a basic geocode
    const geocodeUrl = `https://property-lines.p.rapidapi.com/get_parcel?state_code=${stateCode}&parcel_number=${encodeURIComponent(apn)}`;
    
    logger.debug("[RapidAPI] Trying parcel lookup", { metadata: { apn, stateCode } });
    
    const response = await fetch(geocodeUrl, {
      method: "GET",
      headers: {
        "x-rapidapi-host": "property-lines.p.rapidapi.com",
        "x-rapidapi-key": rapidApiKey,
      },
      signal: AbortSignal.timeout(15000),
    });
    
    if (!response.ok) {
      logger.debug("[RapidAPI] Response status", { metadata: { status: response.status } });
      if (response.status === 401 || response.status === 403) {
        logger.warn("[RapidAPI] Auth error - key may be invalid");
        return null;
      }
      return null;
    }
    
    const data = await response.json();
    logger.debug("[RapidAPI] Response keys", { metadata: { keys: Object.keys(data) } });
    
    // Parse the response - Property Lines API returns GeoJSON features
    if (data.type === "FeatureCollection" && data.features?.length > 0) {
      const feature = data.features[0];
      const geometry = feature.geometry;
      const props = feature.properties || {};
      
      if (geometry && (geometry.type === "Polygon" || geometry.type === "MultiPolygon")) {
        const centroid = calculateCentroid(geometry);
        
        return {
          found: true,
          source: "rapidapi",
          parcel: {
            apn: props.parcel_number || props.apn || apn,
            boundary: geometry,
            centroid,
            data: {
              regridId: props.id || "",
              owner: ownerOrNull(props.owner),
              ownerAddress: props.owner_address || "",
              taxAmount: props.tax_amount || "",
              lastUpdated: clock.now().toISOString(),
              acres: props.acres || props.area_acres,
              county: county,
              state: state,
              // Tier 2A widened facts — captured when the API exposes them.
              assessedValue: props.assessed_value ?? undefined,
              marketValue: props.market_value ?? undefined,
              lastSalePrice: props.sale_price ?? undefined,
              lastSaleDate: props.sale_date ?? undefined,
            },
          },
        };
      }
    }
    
    // Try alternate response format
    if (data.geometry && (data.geometry.type === "Polygon" || data.geometry.type === "MultiPolygon")) {
      const centroid = calculateCentroid(data.geometry);
      
      return {
        found: true,
        source: "rapidapi",
        parcel: {
          apn: data.parcel_number || data.apn || apn,
          boundary: data.geometry,
          centroid,
          data: {
            regridId: data.id || "",
            owner: ownerOrNull(data.owner),
            ownerAddress: data.owner_address || "",
            taxAmount: data.tax_amount || "",
            lastUpdated: clock.now().toISOString(),
            acres: data.acres || data.area_acres,
            county: county,
            state: state,
            // Tier 2A widened facts — captured when the API exposes them.
            assessedValue: data.assessed_value ?? undefined,
            marketValue: data.market_value ?? undefined,
            lastSalePrice: data.sale_price ?? undefined,
            lastSaleDate: data.sale_date ?? undefined,
          },
        },
      };
    }
    
    logger.debug("[RapidAPI] No parcel geometry found in response");
    return null;
  } catch (error) {
    logger.error("[RapidAPI] Lookup error", error);
    return null;
  }
}

/**
 * Regrid API lookup (paid fallback)
 */
async function lookupFromRegrid(
  apn: string,
  stateCountyPath: string | undefined,
  token: string,
): Promise<ParcelLookupResult> {
  
  try {
    // ONE answer for "what counts as punctuation in an APN" —
    // shared/parcel/parcelRef.ts. This was open-coded here and in the other
    // lookup below, both stripping only /[-\s]/, so counties whose APNs
    // separate with dots or slashes got a fan-out that was really one spelling.
    const apnVariants = apnQueryVariants(apn);
    
    let data: RegridResponse | null = null;
    
    for (const apnVariant of apnVariants) {
      // Use the correct APN endpoint. Tier 1E credential hygiene: the API key
      // travels in the Authorization header (Regrid supports Bearer auth —
      // same scheme as regrid-provider.ts), never in the URL where it would
      // leak into logs, caches, and proxy access lines.
      let url = `https://app.regrid.com/api/v2/parcels/apn?parcelnumb=${encodeURIComponent(apnVariant)}&return_custom=true`;

      if (stateCountyPath) {
        url += `&path=${encodeURIComponent(stateCountyPath)}`;
      }

      logger.debug("[Regrid] Trying APN lookup", { metadata: { apnVariant } });
      logger.debug("[Regrid] URL", { metadata: { url } });

      // Timeout + bounded retry + per-host limiter.
      const response = await fetchGeo(url, {
        host: "app.regrid.com",
        headers: { Authorization: `Bearer ${token}` },
      });
      logger.debug("[Regrid] Response status", { metadata: { status: response.status } });
      
      if (response.ok) {
        const result = await response.json() as RegridResponse;
        logger.debug("[Regrid] Response keys", { metadata: { keys: Object.keys(result) } });
        
        if (result.status === "error") {
          logger.warn("[Regrid] Account error", { metadata: { message: result.message } });
          return { 
            found: false, 
            error: "Regrid API account issue: Your API key may not have parcel data access." 
          };
        }
        
        const features = result.parcels?.features || result.results || [];
        logger.debug("[Regrid] Found features", { metadata: { count: features.length } });
        if (features.length > 0) {
          data = { ...result, results: features };
          break;
        }
      } else if (response.status === 401 || response.status === 403) {
        const errorText = await response.text();
        logger.warn("[Regrid] Auth error", { metadata: { errorText } });
        
        // Check for trial limitation
        if (errorText.includes("not included in API trials")) {
          return { found: false, error: "This area is not included in your Regrid trial. Upgrade your Regrid account or use a property in a covered area." };
        }
        return { found: false, error: "Regrid API key is invalid or expired." };
      } else {
        const errorText = await response.text();
        logger.warn("[Regrid] Error response", { metadata: { errorText } });
      }
    }
    
    const features = data?.parcels?.features || data?.results || [];
    
    if (!data || features.length === 0) {
      return { found: false, error: `Parcel not found for APN: ${apn}` };
    }
    
    const parcel = features[0];
    // Regrid v2 API nests properties under properties.fields
    const rawProps = parcel.properties?.fields || parcel.properties || {};
    const props = rawProps as Record<string, any>;
    
    logger.debug("[Regrid] Parcel properties keys", { metadata: { keys: Object.keys(props).slice(0, 20) } });
    
    const centroid = props.lat && props.lon
      ? { lat: Number(props.lat), lng: Number(props.lon) }
      : calculateCentroid(parcel.geometry);
    
    return {
      found: true,
      source: "regrid",
      parcel: {
        apn: props.parcelnumb || apn,
        boundary: parcel.geometry,
        centroid,
        data: {
          regridId: props.ll_uuid || props.ll_stable_id || "",
          owner: ownerOrNull(props.owner),
          ownerAddress: formatOwnerAddress(props as any),
          taxAmount: props.taxamt || "",
          lastUpdated: clock.now().toISOString(),
          acres: props.ll_gisacre,
          county: props.county,
          state: props.state2,
          // Tier 2A widened facts — Regrid standardized schema fields,
          // captured opportunistically (absent stays undefined).
          assessedValue: props.parval ?? undefined,
          lastSalePrice: props.saleprice ?? undefined,
          lastSaleDate: props.saledate ?? undefined,
        },
      },
    };
  } catch (error) {
    logger.error("Regrid lookup error", error);
    return {
      found: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}

/**
 * The plain refusal for a Tennessee point AcreOS cannot answer yet (founder
 * decision 2026-10-11 — the state's non-commercial service is not used).
 */
export const TN_PARCELS_NOT_YET = plainRefusal({
  what: "Tennessee parcel details aren't available yet",
  why: "they arrive as county data loads, and we don't use the state's non-commercial parcel service",
  unlock: "check back once this county is loaded, or connect your own Regrid key in Settings to look it up now",
});

/** A kept parcel at the point, in lookup-result shape; null if none. */
export async function ownedParcelResultAt(lat: number, lng: number): Promise<ParcelLookupResult | null> {
  const hit = await ownedParcelAtPoint(lat, lng);
  if (!hit) return null;
  return {
    found: true,
    source: "owned",
    parcel: {
      apn: hit.apn,
      boundary: hit.boundary as NonNullable<ParcelLookupResult["parcel"]>["boundary"],
      centroid: hit.centroid,
      data: {
        regridId: "",
        owner: null,
        ownerAddress: "",
        taxAmount: "",
        lastUpdated: hit.fetchedAt ? hit.fetchedAt.toISOString() : "",
        acres: hit.acres,
        county: hit.county,
        state: hit.state,
      },
    },
  };
}

/**
 * Lookup parcel by coordinates, in parcelLayerOrder (no APN, so no cache and
 * no RapidAPI layer).
 */
export async function lookupParcelByCoordinates(
  lat: number,
  lng: number,
  opts: ParcelLookupOptions = {},
): Promise<ParcelLookupResult> {
  let lastMiss: ParcelLookupResult | null = null;
  // P1-7 / A-2: the county-GIS layer records a gated statewide sighting on
  // this out-param, but the terminal below deliberately never surfaces it
  // (clearance pin — see the terminal comment).
  const pointMiss: CountyGisMissInfo & { gatedState?: string } = {};
  const regridKey = await resolveRegridKey(opts);

  // Tennessee (founder decision 2026-10-11): never the state's non-commercial
  // public service. AcreOS's own loaded county parcels first, then the org's
  // OWN Regrid key, else an honest refusal. No platform key, no statewide row.
  const tn = tnCountyAt(lat, lng);
  if (tn) {
    const owned = await ownedParcelResultAt(lat, lng);
    if (owned) return owned;
    if (regridKey?.source === "org") return lookupFromRegridByPoint(lat, lng, regridKey.key);
    return { found: false, error: TN_PARCELS_NOT_YET };
  }

  for (const layer of parcelLayerOrder(regridKey)) {
    if (layer === "regrid") {
      if (!regridKey) continue;
      const r = await lookupFromRegridByPoint(lat, lng, regridKey.key);
      if (r.found) return r;
      lastMiss = r;
    } else if (layer === "county_gis") {
      // FREE statewide GIS point-intersection (Open-Data Phase 3).
      const statewideResult = await lookupFromCountyGISByPoint(lat, lng, pointMiss);
      if (statewideResult?.found) {
        logger.info("[Parcel] Found via statewide GIS point query (FREE)");
        return statewideResult;
      }
    }
  }
  // P1-7 / A-2, as bounded by the P1-6 clearance pin: the gate may be NAMED
  // only for a geography the caller specified (the APN path, the passport,
  // Pax) — never for one inferred from coordinates. The statewide pin
  // (statewideLookupClearance) requires a gated point lookup to be
  // indistinguishable from an unseeded one, so the point-miss sighting
  // (pointMiss) is deliberately NOT surfaced here: the terminal reason
  // derives from the Regrid outcome alone (key present → not_found, no key
  // → no_key, identical for gated and unseeded states) and no demand
  // affordance is attached — a point lookup knows no caller-specified
  // county to request. The `error` string is exactly what this return
  // produced before.
  const refusalReason = terminalRefusalReason({
    countyLayerReason: null,
    regridKeyPresent: !!regridKey,
  });
  const terminal: ParcelLookupResult =
    lastMiss ?? { found: false, error: regridKey ? "No parcel found at coordinates" : REGRID_NOT_CONFIGURED };
  return {
    ...terminal,
    refusalReason,
  };
}

async function lookupFromRegridByPoint(lat: number, lng: number, token: string): Promise<ParcelLookupResult> {
  try {
    // Tier 1E credential hygiene: key in the Authorization header, not the URL.
    const url = `https://app.regrid.com/api/v2/parcels/point?lat=${lat}&lon=${lng}&return_geometry=true`;

    const response = await fetchGeo(url, {
      host: "app.regrid.com",
      headers: { Authorization: `Bearer ${token}` },
    });
    
    if (!response.ok) {
      throw new Error(`Regrid API error: ${response.status}`);
    }
    
    const data = await response.json() as RegridResponse;
    
    if (!data.results || data.results.length === 0) {
      return { found: false, error: "No parcel found at coordinates" };
    }
    
    const parcel = data.results[0];
    const props = parcel.properties;
    
    const centroid = props.lat && props.lon
      ? { lat: props.lat, lng: props.lon }
      : { lat, lng };
    
    return {
      found: true,
      source: "regrid",
      parcel: {
        apn: props.parcelnumb || "",
        boundary: parcel.geometry,
        centroid,
        data: {
          regridId: props.ll_uuid || props.ll_stable_id || "",
          owner: ownerOrNull(props.owner),
          ownerAddress: formatOwnerAddress(props),
          taxAmount: props.taxamt || "",
          lastUpdated: clock.now().toISOString(),
          acres: props.ll_gisacre,
          county: props.county,
          state: props.state2,
        },
      },
    };
  } catch (error) {
    logger.error("Parcel coordinate lookup error", error);
    return {
      found: false,
      error: error instanceof Error ? error.message : "Unknown error",
    };
  }
}

/**
 * Get all registered county GIS endpoints
 */
export async function getCountyGisEndpoints(): Promise<typeof countyGisEndpoints.$inferSelect[]> {
  return await db.select().from(countyGisEndpoints).orderBy(countyGisEndpoints.state, countyGisEndpoints.county);
}

/**
 * Seed initial county GIS endpoints for major land investment states
 */
export async function seedCountyGisEndpoints(): Promise<{ added: number; skipped: number }> {
  const endpoints = [
    // TEXAS - Popular land investment counties
    {
      state: "TX",
      county: "Harris",
      fipsCode: "48201",
      endpointType: "arcgis_rest",
      baseUrl: "https://pdata.hcad.org/GIS/rest/services/public/public_parcel/MapServer",
      layerId: "0",
      apnField: "HCAD_NUM",
      ownerField: "OWNER_NAME",
      fieldMappings: { apn: "HCAD_NUM", owner: "OWNER_NAME", address: "SITUS_ADDRESS", acres: "ACREAGE" },
      sourceUrl: "https://pdata.hcad.org/GIS/",
      notes: "Harris County Appraisal District",
    },
    {
      state: "TX",
      county: "Travis",
      fipsCode: "48453",
      endpointType: "arcgis_rest",
      baseUrl: "https://www.traviscad.org/gis/rest/services/GISPublic/MapServer",
      layerId: "0",
      apnField: "PROP_ID",
      ownerField: "OWNER_NAME",
      fieldMappings: { apn: "PROP_ID", owner: "OWNER_NAME", acres: "ACRES" },
      sourceUrl: "https://www.traviscad.org/",
      notes: "Travis Central Appraisal District",
    },
    {
      state: "TX",
      county: "Bexar",
      fipsCode: "48029",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.bexar.org/arcgis/rest/services/Bexar/Parcels/MapServer",
      layerId: "0",
      apnField: "PROP_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PROP_ID", owner: "OWNER" },
      sourceUrl: "https://www.bcad.org/",
      notes: "Bexar Appraisal District",
    },
    // ARIZONA
    {
      state: "AZ",
      county: "Maricopa",
      fipsCode: "04013",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.maricopa.gov/arcgis/rest/services/Assessor/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER_NAME",
      fieldMappings: { apn: "APN", owner: "OWNER_NAME", address: "SITUS" },
      sourceUrl: "https://www.maricopa.gov/2076/GIS-Data",
      notes: "Maricopa County Assessor",
    },
    {
      state: "AZ",
      county: "Pima",
      fipsCode: "04019",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.pima.gov/arcgis/rest/services/maps/ParcelData/MapServer",
      layerId: "0",
      apnField: "PARCEL_NO",
      ownerField: "OWNER",
      fieldMappings: { apn: "PARCEL_NO", owner: "OWNER" },
      sourceUrl: "https://gis.pima.gov/",
      notes: "Pima County GIS",
    },
    // NEW MEXICO
    {
      state: "NM",
      county: "Bernalillo",
      fipsCode: "35001",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.bernco.gov/arcgis/rest/services/parcels/MapServer",
      layerId: "0",
      apnField: "PARCEL_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PARCEL_ID", owner: "OWNER" },
      sourceUrl: "https://gis.bernco.gov/",
      notes: "Bernalillo County GIS",
    },
    // COLORADO
    {
      state: "CO",
      county: "El Paso",
      fipsCode: "08041",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.elpasoco.com/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PIN",
      ownerField: "OWNER",
      fieldMappings: { apn: "PIN", owner: "OWNER" },
      sourceUrl: "https://gis.elpasoco.com/",
      notes: "El Paso County GIS",
    },
    // NEVADA
    {
      state: "NV",
      county: "Clark",
      fipsCode: "32003",
      endpointType: "arcgis_rest",
      baseUrl: "https://gisgate.co.clark.nv.us/arcgis/rest/services/Assessor/AssessorParcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gisgate.co.clark.nv.us/",
      notes: "Clark County Assessor",
    },
    // FLORIDA
    {
      state: "FL",
      county: "Miami-Dade",
      fipsCode: "12086",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.miamidade.gov/arcgis/rest/services/Basemap/MD_Parcels/MapServer",
      layerId: "0",
      apnField: "FOLIO",
      ownerField: "OWNER1",
      fieldMappings: { apn: "FOLIO", owner: "OWNER1", address: "ADDR" },
      sourceUrl: "https://gisweb.miamidade.gov/",
      notes: "Miami-Dade County GIS",
    },
    {
      state: "FL",
      county: "Orange",
      fipsCode: "12095",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.ocpafl.org/arcgis/rest/services/Property/Property_Parcels/MapServer",
      layerId: "0",
      apnField: "PARCEL_ID",
      ownerField: "OWNER_NAME",
      fieldMappings: { apn: "PARCEL_ID", owner: "OWNER_NAME" },
      sourceUrl: "https://www.ocpafl.org/",
      notes: "Orange County Property Appraiser",
    },
    // CALIFORNIA
    {
      state: "CA",
      county: "Los Angeles",
      fipsCode: "06037",
      endpointType: "arcgis_rest",
      baseUrl: "https://assessor.gis.lacounty.gov/oam/rest/services/assessor/parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://assessor.lacounty.gov/",
      notes: "LA County Assessor",
    },
    {
      state: "CA",
      county: "San Diego",
      fipsCode: "06073",
      endpointType: "arcgis_rest",
      baseUrl: "https://sdgis.sandag.org/arcgis/rest/services/Assessor/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://www.sandiegocounty.gov/assessor/",
      notes: "San Diego County Assessor",
    },
    // GEORGIA
    {
      state: "GA",
      county: "Fulton",
      fipsCode: "13121",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.fultoncountyga.gov/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PARCEL_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PARCEL_ID", owner: "OWNER" },
      sourceUrl: "https://www.fultoncountyga.gov/",
      notes: "Fulton County GIS",
    },
    // NORTH CAROLINA
    {
      state: "NC",
      county: "Mecklenburg",
      fipsCode: "37119",
      endpointType: "arcgis_rest",
      baseUrl: "https://maps.mecklenburgcountync.gov/arcgis/rest/services/POLARIS/Parcels/MapServer",
      layerId: "0",
      apnField: "PARCEL_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PARCEL_ID", owner: "OWNER" },
      sourceUrl: "https://maps.mecklenburgcountync.gov/",
      notes: "Mecklenburg County POLARIS",
    },
    // TENNESSEE
    {
      state: "TN",
      county: "Davidson",
      fipsCode: "47037",
      endpointType: "arcgis_rest",
      baseUrl: "https://maps.nashville.gov/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PARCEL_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PARCEL_ID", owner: "OWNER" },
      sourceUrl: "https://maps.nashville.gov/",
      notes: "Nashville/Davidson County",
    },
    // NEW MEXICO - Rural Land Investment Counties
    {
      state: "NM",
      county: "Luna",
      fipsCode: "35029",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.lunacountynm.us/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gis.lunacountynm.us/",
      notes: "Luna County GIS",
    },
    {
      state: "NM",
      county: "Dona Ana",
      fipsCode: "35013",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.donaanacounty.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gis.donaanacounty.org/",
      notes: "Dona Ana County GIS",
    },
    {
      state: "NM",
      county: "Otero",
      fipsCode: "35035",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.co.otero.nm.us/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gis.co.otero.nm.us/",
      notes: "Otero County GIS",
    },
    {
      state: "NM",
      county: "Chaves",
      fipsCode: "35005",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.chavescounty.net/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gis.chavescounty.net/",
      notes: "Chaves County GIS",
    },
    {
      state: "NM",
      county: "Eddy",
      fipsCode: "35015",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.eddycounty.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gis.eddycounty.org/",
      notes: "Eddy County GIS",
    },
    {
      state: "NM",
      county: "Lea",
      fipsCode: "35025",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.leacounty.net/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gis.leacounty.net/",
      notes: "Lea County GIS",
    },
    {
      state: "NM",
      county: "Curry",
      fipsCode: "35009",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.currycounty.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gis.currycounty.org/",
      notes: "Curry County GIS",
    },
    // TEXAS - Rural Land Investment Counties
    {
      state: "TX",
      county: "Val Verde",
      fipsCode: "48465",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.valverdecad.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PROP_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PROP_ID", owner: "OWNER" },
      sourceUrl: "https://gis.valverdecad.org/",
      notes: "Val Verde County Appraisal District",
    },
    {
      state: "TX",
      county: "Hudspeth",
      fipsCode: "48229",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.hudspethcad.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PROP_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PROP_ID", owner: "OWNER" },
      sourceUrl: "https://gis.hudspethcad.org/",
      notes: "Hudspeth County Appraisal District",
    },
    {
      state: "TX",
      county: "Culberson",
      fipsCode: "48109",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.culbersoncad.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PROP_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PROP_ID", owner: "OWNER" },
      sourceUrl: "https://gis.culbersoncad.org/",
      notes: "Culberson County Appraisal District",
    },
    {
      state: "TX",
      county: "Presidio",
      fipsCode: "48377",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.presidiocad.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PROP_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PROP_ID", owner: "OWNER" },
      sourceUrl: "https://gis.presidiocad.org/",
      notes: "Presidio County Appraisal District",
    },
    {
      state: "TX",
      county: "Terrell",
      fipsCode: "48443",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.terrellcad.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PROP_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PROP_ID", owner: "OWNER" },
      sourceUrl: "https://gis.terrellcad.org/",
      notes: "Terrell County Appraisal District",
    },
    {
      state: "TX",
      county: "Webb",
      fipsCode: "48479",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.webbcad.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PROP_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PROP_ID", owner: "OWNER" },
      sourceUrl: "https://gis.webbcad.org/",
      notes: "Webb County Appraisal District",
    },
    {
      state: "TX",
      county: "Maverick",
      fipsCode: "48323",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.maverickcad.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PROP_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PROP_ID", owner: "OWNER" },
      sourceUrl: "https://gis.maverickcad.org/",
      notes: "Maverick County Appraisal District",
    },
    {
      state: "TX",
      county: "Kinney",
      fipsCode: "48271",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.kinneycad.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PROP_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PROP_ID", owner: "OWNER" },
      sourceUrl: "https://gis.kinneycad.org/",
      notes: "Kinney County Appraisal District",
    },
    {
      state: "TX",
      county: "Zavala",
      fipsCode: "48507",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.zavalacad.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PROP_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PROP_ID", owner: "OWNER" },
      sourceUrl: "https://gis.zavalacad.org/",
      notes: "Zavala County Appraisal District",
    },
    // ARIZONA - Rural Land Investment Counties
    {
      state: "AZ",
      county: "Cochise",
      fipsCode: "04003",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.cochise.az.gov/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gis.cochise.az.gov/",
      notes: "Cochise County GIS",
    },
    {
      state: "AZ",
      county: "Santa Cruz",
      fipsCode: "04023",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.santacruzcountyaz.gov/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gis.santacruzcountyaz.gov/",
      notes: "Santa Cruz County GIS",
    },
    {
      state: "AZ",
      county: "Mohave",
      fipsCode: "04015",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.mohavecounty.us/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gis.mohavecounty.us/",
      notes: "Mohave County GIS",
    },
    {
      state: "AZ",
      county: "La Paz",
      fipsCode: "04012",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.lapazcountyaz.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gis.lapazcountyaz.org/",
      notes: "La Paz County GIS",
    },
    {
      state: "AZ",
      county: "Yuma",
      fipsCode: "04027",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.yumacountyaz.gov/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gis.yumacountyaz.gov/",
      notes: "Yuma County GIS",
    },
    // COLORADO - Rural Land Investment Counties
    {
      state: "CO",
      county: "Costilla",
      fipsCode: "08023",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.costillacounty.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PIN",
      ownerField: "OWNER",
      fieldMappings: { apn: "PIN", owner: "OWNER" },
      sourceUrl: "https://gis.costillacounty.org/",
      notes: "Costilla County GIS",
    },
    {
      state: "CO",
      county: "Huerfano",
      fipsCode: "08055",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.huerfanocounty.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PIN",
      ownerField: "OWNER",
      fieldMappings: { apn: "PIN", owner: "OWNER" },
      sourceUrl: "https://gis.huerfanocounty.org/",
      notes: "Huerfano County GIS",
    },
    {
      state: "CO",
      county: "Las Animas",
      fipsCode: "08071",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.lasanimascounty.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PIN",
      ownerField: "OWNER",
      fieldMappings: { apn: "PIN", owner: "OWNER" },
      sourceUrl: "https://gis.lasanimascounty.org/",
      notes: "Las Animas County GIS",
    },
    {
      state: "CO",
      county: "Saguache",
      fipsCode: "08109",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.saguachecounty.net/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PIN",
      ownerField: "OWNER",
      fieldMappings: { apn: "PIN", owner: "OWNER" },
      sourceUrl: "https://gis.saguachecounty.net/",
      notes: "Saguache County GIS",
    },
    {
      state: "CO",
      county: "Alamosa",
      fipsCode: "08003",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.alamosacounty.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PIN",
      ownerField: "OWNER",
      fieldMappings: { apn: "PIN", owner: "OWNER" },
      sourceUrl: "https://gis.alamosacounty.org/",
      notes: "Alamosa County GIS",
    },
    {
      state: "CO",
      county: "Park",
      fipsCode: "08093",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.parkco.us/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PIN",
      ownerField: "OWNER",
      fieldMappings: { apn: "PIN", owner: "OWNER" },
      sourceUrl: "https://gis.parkco.us/",
      notes: "Park County GIS",
    },
    // NEVADA - Rural Land Investment Counties
    {
      state: "NV",
      county: "Nye",
      fipsCode: "32023",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.nyecounty.net/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gis.nyecounty.net/",
      notes: "Nye County GIS",
    },
    {
      state: "NV",
      county: "Elko",
      fipsCode: "32007",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.elkocountynv.net/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gis.elkocountynv.net/",
      notes: "Elko County GIS",
    },
    {
      state: "NV",
      county: "Esmeralda",
      fipsCode: "32009",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.esmeraldacounty.us/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gis.esmeraldacounty.us/",
      notes: "Esmeralda County GIS",
    },
    {
      state: "NV",
      county: "Lincoln",
      fipsCode: "32017",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.lincolncountynv.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gis.lincolncountynv.org/",
      notes: "Lincoln County GIS",
    },
    {
      state: "NV",
      county: "White Pine",
      fipsCode: "32033",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.whitepinecounty.net/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "APN",
      ownerField: "OWNER",
      fieldMappings: { apn: "APN", owner: "OWNER" },
      sourceUrl: "https://gis.whitepinecounty.net/",
      notes: "White Pine County GIS",
    },
    // FLORIDA - Rural Land Investment Counties
    {
      state: "FL",
      county: "Hendry",
      fipsCode: "12051",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.hendryfl.net/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PARCEL_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PARCEL_ID", owner: "OWNER" },
      sourceUrl: "https://gis.hendryfl.net/",
      notes: "Hendry County GIS",
    },
    {
      state: "FL",
      county: "Glades",
      fipsCode: "12043",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.gladescountyfl.gov/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PARCEL_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PARCEL_ID", owner: "OWNER" },
      sourceUrl: "https://gis.gladescountyfl.gov/",
      notes: "Glades County GIS",
    },
    {
      state: "FL",
      county: "Highlands",
      fipsCode: "12055",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.highlandsfl.gov/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PARCEL_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PARCEL_ID", owner: "OWNER" },
      sourceUrl: "https://gis.highlandsfl.gov/",
      notes: "Highlands County GIS",
    },
    {
      state: "FL",
      county: "Polk",
      fipsCode: "12105",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.polkcountyfl.gov/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PARCEL_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PARCEL_ID", owner: "OWNER" },
      sourceUrl: "https://gis.polkcountyfl.gov/",
      notes: "Polk County Property Appraiser GIS",
    },
    {
      state: "FL",
      county: "Osceola",
      fipsCode: "12097",
      endpointType: "arcgis_rest",
      baseUrl: "https://gis.osceola.org/arcgis/rest/services/Parcels/MapServer",
      layerId: "0",
      apnField: "PARCEL_ID",
      ownerField: "OWNER",
      fieldMappings: { apn: "PARCEL_ID", owner: "OWNER" },
      sourceUrl: "https://gis.osceola.org/",
      notes: "Osceola County Property Appraiser GIS",
    },
  ];
  
  let added = 0;
  let skipped = 0;

  for (const endpoint of endpoints) {
    const existing = await db
      .select()
      .from(countyGisEndpoints)
      .where(
        and(
          eq(countyGisEndpoints.state, endpoint.state),
          eq(countyGisEndpoints.county, endpoint.county)
        )
      )
      .limit(1);

    if (existing.length === 0) {
      await db.insert(countyGisEndpoints).values({
        ...endpoint,
        isActive: true,
        isVerified: false,
        contributedBy: "system",
      });
      added++;
      logger.info("[Seed] Added endpoint", { metadata: { county: endpoint.county, state: endpoint.state } });
    } else {
      skipped++;
    }
  }

  // STATEWIDE rows (Open-Data Phase 3): one county="*" row per state with a
  // live-verified free statewide parcel service. Same idempotency check as
  // the county rows — (state, "*") exists ⇒ skip. isVerified starts false and
  // flips on the first successful live hit, like every other seeded row.
  for (const endpoint of STATEWIDE_PARCEL_ENDPOINTS) {
    const existing = await db
      .select()
      .from(countyGisEndpoints)
      .where(
        and(
          eq(countyGisEndpoints.state, endpoint.state),
          eq(countyGisEndpoints.county, endpoint.county)
        )
      )
      .limit(1);

    if (existing.length === 0) {
      await db.insert(countyGisEndpoints).values({
        ...endpoint,
        isActive: true,
        isVerified: false,
        contributedBy: "system",
      });
      added++;
      logger.info("[Seed] Added statewide endpoint", { metadata: { state: endpoint.state } });
    } else {
      skipped++;
    }
  }

  return { added, skipped };
}

/**
 * Fetch nearby parcels from county GIS within a bounding box
 * Returns boundaries only (no owner data) for map visualization
 */
export async function getNearbyParcelsFromCountyGIS(
  centerLat: number,
  centerLng: number,
  state: string,
  county: string,
  radiusMiles: number = 0.5
): Promise<{
  parcels: Array<{
    apn: string;
    boundary: GeoJSON.Geometry;
    centroid: { lat: number; lng: number };
  }>;
  source: string;
  count: number;
}> {
  const endpoints = await db
    .select()
    .from(countyGisEndpoints)
    .where(
      and(
        eq(countyGisEndpoints.state, state.toUpperCase()),
        ilike(countyGisEndpoints.county, county.replace(/-/g, " ")),
        eq(countyGisEndpoints.isActive, true)
      )
    )
    .limit(1);

  if (endpoints.length === 0) {
    logger.debug("[NearbyParcels] No county GIS endpoint", { metadata: { county, state } });
    return { parcels: [], source: "none", count: 0 };
  }

  const endpoint = endpoints[0];
  
  // Convert radius to approximate degrees (1 mile ≈ 0.0145 degrees at mid-latitudes)
  const degreeOffset = radiusMiles * 0.0145;
  
  // Create bounding box in WGS84
  const minLng = centerLng - degreeOffset;
  const minLat = centerLat - degreeOffset;
  const maxLng = centerLng + degreeOffset;
  const maxLat = centerLat + degreeOffset;
  
  // Convert to Web Mercator (EPSG:3857) for ArcGIS query
  const toWebMercator = (lng: number, lat: number) => {
    const x = lng * 20037508.34 / 180;
    const y = Math.log(Math.tan((90 + lat) * Math.PI / 360)) / (Math.PI / 180);
    return { x, y: y * 20037508.34 / 180 };
  };
  
  const minMerc = toWebMercator(minLng, minLat);
  const maxMerc = toWebMercator(maxLng, maxLat);
  
  try {
    const queryUrl = `${endpoint.baseUrl}/${endpoint.layerId || 0}/query`;
    const params = new URLSearchParams({
      where: "1=1",
      geometry: JSON.stringify({
        xmin: minMerc.x,
        ymin: minMerc.y,
        xmax: maxMerc.x,
        ymax: maxMerc.y,
        spatialReference: { wkid: 3857 }
      }),
      geometryType: "esriGeometryEnvelope",
      spatialRel: "esriSpatialRelIntersects",
      outFields: endpoint.apnField || "APN",
      returnGeometry: "true",
      outSR: "4326",
      f: "json",
      resultRecordCount: "100",
    });

    logger.debug("[NearbyParcels] Querying", { metadata: { county: endpoint.county, state: endpoint.state, queryUrl } });
    
    // Free county/state GIS ArcGIS endpoint — hardened fetch.
    const response = await fetchGeo(`${queryUrl}?${params.toString()}`);

    if (!response.ok) {
      logger.warn("[NearbyParcels] Query failed", { metadata: { status: response.status } });
      return { parcels: [], source: "error", count: 0 };
    }
    
    const data = await response.json();
    
    if (!data.features || data.features.length === 0) {
      logger.debug("[NearbyParcels] No features returned");
      return { parcels: [], source: endpoint.county, count: 0 };
    }
    
    logger.info("[NearbyParcels] Found nearby parcels", { metadata: { count: data.features.length } });
    
    const parcels = data.features.map((feature: any) => {
      let geometry: GeoJSON.Geometry;
      
      if (feature.geometry.rings) {
        // ArcGIS polygon format
        if (feature.geometry.rings.length === 1) {
          geometry = {
            type: "Polygon",
            coordinates: feature.geometry.rings,
          };
        } else {
          geometry = {
            type: "MultiPolygon",
            coordinates: feature.geometry.rings.map((ring: number[][]) => [ring]),
          };
        }
      } else {
        geometry = feature.geometry;
      }
      
      const centroid = calculateCentroid(geometry);
      const apnField = endpoint.apnField || "APN";
      
      return {
        apn: feature.attributes[apnField] || feature.attributes["PARCEL_ID"] || "Unknown",
        boundary: geometry,
        centroid,
      };
    });
    
    return {
      parcels,
      source: `${endpoint.county}, ${endpoint.state}`,
      count: parcels.length,
    };
  } catch (error) {
    logger.error("[NearbyParcels] Error", error);
    return { parcels: [], source: "error", count: 0 };
  }
}
