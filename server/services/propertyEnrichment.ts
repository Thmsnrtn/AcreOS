import { dataSourceBroker, type LookupCategory } from "./data-source-broker";
import { storage } from "../storage";
import type { Property, Lead } from "@shared/schema";
import { recordSourceSuccess, recordSourceFailure } from "./dataQualityMonitor";
import { logger } from "../utils/logger";
import { claimsFromEnrichment } from "./evidence/enrichmentToClaims";
import { recordClaims } from "./evidence/evidenceStore";
import { keepEarlierReadings, type KeptReadings } from "./property/earlierReadings";
import { savePropertyReadings } from "./property/savePropertyReadings";
import { clock } from "../utils/clock";
import { hazardRisk } from "@shared/property/hazardRisk";
import { earthquakeAndWildfire } from "./femaRiskIndex";

export interface EnrichmentResult {
  propertyId?: number;
  leadId?: number;
  latitude: number;
  longitude: number;
  enrichedAt: Date;
  lookupTimeMs: number;
  
  parcel?: {
    apn?: string;
    owner?: string;
    address?: string;
    acreage?: number;
    legalDescription?: string;
    assessedValue?: number;
    taxAmount?: number;
    source?: string;
  };
  
  hazards?: {
    floodZone?: string;
    floodRisk?: "low" | "medium" | "high";
    /** At the pin only. The lookup asks about one point, never a share of the land. */
    wetlandsPresent?: boolean;
    earthquakeRisk?: "low" | "medium" | "high";
    wildfireRisk?: "low" | "medium" | "high";
    nearbySuperfundSites?: number;
    overallRiskScore?: number;
    overallRiskLevel?: "low" | "medium" | "high";
  };
  
  environment?: {
    soilType?: string;
    soilSuitability?: string;
    /**
     * USDA SSURGO septic (septic tank absorption fields) interpretation
     * rating, e.g. "Very limited". Only set when the soil lookup actually
     * returned it (wave-2 signal on the existing "soil" category).
     */
    septicRating?: string;
    /** Named source for the septic rating specifically, when carried. */
    septicRatingSource?: string;
    epaFacilitiesNearby?: number;
    epaRiskLevel?: "low" | "medium" | "high";
  };

  /** USFS Wildfire Hazard Potential (wave-2 Tier-1 signal; lat/lng-only). */
  wildfireHazard?: {
    whpClass?: number | null;
    whpLabel?: "very_low" | "low" | "moderate" | "high" | "very_high" | null;
    source?: string;
  };

  /**
   * FCC National Broadband Map (BDC) fixed-broadband availability (wave-2
   * Tier-1 signal; lat/lng-only). `served` is tri-state: null = unknown.
   */
  broadband?: {
    served?: boolean | null;
    maxDownMbps?: number | null;
    maxUpMbps?: number | null;
    technologies?: string[];
    providerCount?: number | null;
    source?: string;
  };
  
  demographics?: {
    population?: number;
    medianIncome?: number;
    medianHomeValue?: number;
    ownerOccupancyRate?: number;
    vacancyRate?: number;
  };
  
  /**
   * Whether the pin itself is on the land. Null: that source did not answer.
   * The keys were `nearBLM` and so on until 2026-12-31, and could only ever
   * say no; a record saved then has the old keys, which nothing reads.
   */
  publicLands?: {
    onBLM: boolean | null;
    onUSFS: boolean | null;
    onNPS: boolean | null;
  };
  
  /** Highway names within five miles. Null: the source did not answer. */
  transportation?: {
    highwaysWithin5Miles: string[] | null;
  };
  
  /** Risk only. The others needed distances no source returns (2026-12-31). */
  scores?: {
    riskScore?: number;
  };

  elevation?: {
    elevationFeet?: number;
    elevationMeters?: number;
    datum?: string;
    source?: string;
  };

  climate?: {
    avgHighTempF?: number;
    avgLowTempF?: number;
    annualPrecipInches?: number;
    period?: string;
    source?: string;
  };

  agriculturalValues?: {
    countyAvgPerAcre?: number | null;
    stateAvgPerAcre?: number | null;
    nationalAvgPerAcre?: number | null;
    dataYear?: number;
    notes?: string;
    source?: string;
  };

  landCover?: {
    nlcdClass?: number | null;
    className?: string;
    isAgricultural?: boolean;
    isDeveloped?: boolean;
    isForested?: boolean;
    isWetland?: boolean;
    year?: number;
    source?: string;
  };

  cropland?: {
    cropCode?: number | null;
    cropName?: string;
    year?: number;
    isAgriculturalCrop?: boolean;
    isPastureOrHay?: boolean;
    isCultivatedCrop?: boolean;
    isForest?: boolean;
    isWetland?: boolean;
    source?: string;
  };

  epaFacilities?: {
    totalCount?: number;
    superfundCount?: number;
    airPermitCount?: number;
    waterPermitCount?: number;
    hazWasteCount?: number;
    riskLevel?: "low" | "medium" | "high";
    searchRadiusMiles?: number;
    source?: string;
  };

  plss?: {
    section?: string | null;
    township?: string | null;
    range?: string | null;
    legalDescription?: string;
    plssId?: string;
    source?: string;
  };

  watershed?: {
    huc8?: string | null;
    huc12?: string | null;
    watershedName?: string | null;
    source?: string;
  };

  femaNri?: {
    compositeScore?: number | null;
    riverineFloodRisk?: string | null;
    hurricaneRisk?: string | null;
    tornadoRisk?: string | null;
    hailRisk?: string | null;
    wildfireRisk?: string | null;
    lightningRisk?: string | null;
    earthquakeRisk?: string | null;
    droughtRisk?: string | null;
    county?: string | null;
    state?: string | null;
    source?: string;
  };

  usdaClu?: {
    cluId?: string | null;
    farmNumber?: string | null;
    tractNumber?: string | null;
    calculatedAcres?: number | null;
    note?: string;
    source?: string;
  };

  completenessScore?: number;
  completenessBreakdown?: Record<string, boolean>;
  errors?: Record<string, string>;

  /**
   * Per-category provenance captured from the broker result. Keyed by
   * LookupCategory. The LandProfile assembler reads this to stamp each field
   * with its source / as-of / freshness. Only populated when a category
   * lookup succeeds; failed categories appear in `errors` instead.
   */
  provenance?: Record<string, EnrichmentProvenance>;

  /** Categories that did not answer this time, whose earlier reading was kept, and when that was read. */
  kept?: KeptReadings;
}

/** Provenance for one successfully-enriched category. */
export interface EnrichmentProvenance {
  /** Named authoritative source, e.g. "FEMA NFHL", "USDA NRCS SDA". */
  source: string;
  /** ISO date the upstream layer reported the fact as-of (when available). */
  asOf: string | null;
  /** True when this category was served from the broker cache (warm path). */
  fromCache: boolean;
}

/**
 * Coordinate-only categories that need ONLY lat/lng (no county seeding) and
 * feed the LandProfile "Land Snapshot". These are what the pre-warm ETL fetches
 * so the first parcel-detail view is warm. `parcel_data` is intentionally
 * excluded — it requires a seeded county GIS endpoint and is the slow/uncertain
 * path; the snapshot degrades gracefully without it.
 */
export const LAND_PROFILE_COORDINATE_CATEGORIES: LookupCategory[] = [
  "flood_zone",
  "wetlands",
  "soil",
  "elevation",
  "land_cover",
  "agricultural_values",
  "plss",
  // Wave-2 Tier-1 signals — both are pure lat/lng lookups (USFS WHP raster,
  // FCC BDC availability), no county seeding required.
  "wildfire_hazard",
  "fema_nri",
  "broadband",
];

/**
 * Enrichment refusals — the request was well-formed, but this record cannot be
 * enriched as it stands. They were plain `Error`s, so every route that called
 * `enrichProperty` funnelled them through `Errors.internal` and answered 500 —
 * "our bug" — for "this parcel has no coordinates", which is the caller's to
 * fix (add them, or geocode the address). Typed so a route can answer 404/422,
 * and never fabricated around: enrichment is keyed on a real location, and a
 * guessed one would attach some other parcel's flood zone and soils to this
 * record.
 */
export class PropertyNotFoundForEnrichmentError extends Error {
  readonly code = "PROPERTY_NOT_FOUND";
  constructor(readonly propertyId: number) {
    super("Property not found");
    this.name = "PropertyNotFoundForEnrichmentError";
  }
}

export class MissingCoordinatesError extends Error {
  readonly code = "MISSING_COORDINATES";
  constructor(readonly propertyId: number) {
    super(
      "This property has no coordinates, so it can't be enriched. Add its latitude and longitude " +
        "(or a geocodable address) and try again.",
    );
    this.name = "MissingCoordinatesError";
  }
}

const positive = (n: unknown): number | undefined => (typeof n === "number" && Number.isFinite(n) && n > 0 ? n : undefined);
const share = (n: unknown): number | undefined => (n === 0 ? 0 : positive(n));
/** The lookup answers the land the pin is on, null for none, and undefined when that source did not answer. */
const onLand = (found: unknown): boolean | null => (found === undefined ? null : found !== null);

export class PropertyEnrichmentService {
  async enrichByCoordinates(
    latitude: number,
    longitude: number,
    options?: {
      categories?: LookupCategory[];
      state?: string;
      county?: string;
      apn?: string;
      propertyId?: number;
      leadId?: number;
      forceRefresh?: boolean;
    }
  ): Promise<EnrichmentResult> {
    const startTime = clock.nowMs();
    const errors: Record<string, string> = {};
    
    const defaultCategories: LookupCategory[] = [
      "flood_zone",
      "wetlands",
      "soil",
      "environmental",
      "demographics",
      "public_lands",
      "transportation",
      "elevation",
      "climate",
      "agricultural_values",
      "land_cover",
      "cropland",
      "epa_frs",
      "plss",
      "watershed",
      "fema_nri",
      "wildfire_hazard",
      "usda_clu",
    ];
    
    const categories = options?.categories || defaultCategories;
    
    const multiResult = await dataSourceBroker.lookupMultiple(categories, {
      latitude,
      longitude,
      state: options?.state,
      county: options?.county,
      apn: options?.apn,
      forceRefresh: options?.forceRefresh,
    });
    
    const result: EnrichmentResult = {
      propertyId: options?.propertyId,
      leadId: options?.leadId,
      latitude,
      longitude,
      enrichedAt: clock.now(),
      lookupTimeMs: multiResult.totalLookupTimeMs,
    };

    const provenance: Record<string, EnrichmentProvenance> = {};

    for (const [category, lookupResult] of Object.entries(multiResult.results)) {
      // Record health for data quality monitoring
      const sourceName = lookupResult.source?.title || category;
      if (lookupResult.success) {
        recordSourceSuccess(sourceName, lookupResult.lookupTimeMs);
      } else {
        recordSourceFailure(sourceName, lookupResult.fallbacksUsed.join("; ") || "Lookup failed", lookupResult.lookupTimeMs);
      }

      if (!lookupResult.success) {
        errors[category] = lookupResult.fallbacksUsed.join("; ") || "Lookup failed";
        continue;
      }

      const data = lookupResult.data;

      // Capture provenance for the LandProfile assembler. Prefer the named
      // source the upstream layer reported (data.source, e.g. "FEMA NFHL")
      // over the broker's machine title (which is "Cache" on a cache hit).
      // as-of is the upstream layer's freshness when it exposes one.
      if (data && typeof data === "object") {
        const namedSource =
          (typeof data.source === "string" && data.source) ||
          (lookupResult.source?.title && lookupResult.source.title !== "Cache"
            ? lookupResult.source.title
            : null);
        const asOfRaw =
          (typeof data.queryDate === "string" && data.queryDate) ||
          (typeof data.year === "number" && String(data.year)) ||
          (typeof data.dataYear === "number" && String(data.dataYear)) ||
          (lookupResult.fromCache && lookupResult.cachedAt
            ? new Date(lookupResult.cachedAt).toISOString()
            : null);
        if (namedSource) {
          provenance[category] = {
            source: namedSource,
            asOf: asOfRaw || null,
            fromCache: Boolean(lookupResult.fromCache),
          };
        }
      }

      switch (category) {
        case "flood_zone":
          result.hazards = result.hazards || {};
          result.hazards.floodZone = data.zone;
          result.hazards.floodRisk = data.riskLevel;
          break;
          
        case "wetlands":
          result.hazards = result.hazards || {};
          result.hazards.wetlandsPresent = data.hasWetlands;
          break;
          
        case "soil":
          result.environment = result.environment || {};
          result.environment.soilType = data.soilType;
          result.environment.soilSuitability = data.suitability ?? undefined;
          // Wave-2: the soil category also carries the SSURGO septic
          // interpretation when available. Honest-null: absent stays absent.
          result.environment.septicRating = data.septicRating ?? undefined;
          result.environment.septicRatingSource = data.septicRatingSource ?? undefined;
          break;
          
        case "environmental":
          result.environment = result.environment || {};
          // No list is no answer, not zero.
          result.environment.epaFacilitiesNearby = data.facilityCount ?? (Array.isArray(data.superfundSites) ? data.superfundSites.length : undefined);
          result.environment.epaRiskLevel = data.riskLevel;
          break;
          
        case "demographics":
          result.demographics = result.demographics || {};
          // The Census answers a figure it holds back with a large negative number.
          result.demographics.population = positive(data.population);
          result.demographics.medianIncome = positive(data.medianHouseholdIncome);
          result.demographics.medianHomeValue = positive(data.medianHomeValue);
          result.demographics.ownerOccupancyRate = share(data.ownerOccupancyRate);
          result.demographics.vacancyRate = share(data.vacancyRate);
          break;
          
        case "public_lands":
          result.publicLands = { onBLM: onLand(data.blmLand), onUSFS: onLand(data.usfsLand), onNPS: onLand(data.npsLand) };
          break;
          
        case "transportation":
          result.transportation = {
            highwaysWithin5Miles: Array.isArray(data.highways)
              ? [...new Set((data.highways as Array<{ routeName?: unknown }>).map((h) => h.routeName).filter((n): n is string => typeof n === "string" && n.trim() !== ""))]
              : null,
          };
          break;
          
        case "elevation":
          result.elevation = {
            elevationFeet: data.elevationFeet,
            elevationMeters: data.elevationMeters,
            datum: data.datum,
            source: data.source,
          };
          break;

        case "climate":
          result.climate = {
            avgHighTempF: data.avgHighTempF,
            avgLowTempF: data.avgLowTempF,
            annualPrecipInches: data.annualPrecipInches,
            period: data.period,
            source: data.source,
          };
          break;

        case "agricultural_values":
          result.agriculturalValues = {
            countyAvgPerAcre: data.countyAvgPerAcre,
            stateAvgPerAcre: data.stateAvgPerAcre,
            nationalAvgPerAcre: data.nationalAvgPerAcre,
            dataYear: data.dataYear,
            notes: data.notes,
            source: data.source,
          };
          break;

        case "land_cover":
          result.landCover = {
            nlcdClass: data.nlcdClass,
            className: data.className,
            isAgricultural: data.isAgricultural,
            isDeveloped: data.isDeveloped,
            isForested: data.isForested,
            isWetland: data.isWetland,
            year: data.year,
            source: data.source,
          };
          break;

        case "cropland":
          result.cropland = {
            cropCode: data.cropCode,
            cropName: data.cropName,
            year: data.year,
            isAgriculturalCrop: data.isAgriculturalCrop,
            isPastureOrHay: data.isPastureOrHay,
            isCultivatedCrop: data.isCultivatedCrop,
            isForest: data.isForest,
            isWetland: data.isWetland,
            source: data.source,
          };
          break;

        case "epa_frs":
          result.epaFacilities = {
            totalCount: data.totalCount,
            superfundCount: data.superfundCount,
            airPermitCount: data.airPermitCount,
            waterPermitCount: data.waterPermitCount,
            hazWasteCount: data.hazWasteCount,
            riskLevel: data.riskLevel,
            searchRadiusMiles: data.searchRadiusMiles,
            source: data.source,
          };
          break;

        case "plss":
          result.plss = {
            section: data.section,
            township: data.township,
            range: data.range,
            legalDescription: data.legalDescription,
            plssId: data.plssId,
            source: data.source,
          };
          break;

        case "watershed":
          result.watershed = {
            huc8: data.huc8,
            huc12: data.huc12,
            watershedName: data.watershedName,
            source: data.source,
          };
          break;

        case "fema_nri":
          result.femaNri = {
            compositeScore: data.compositeScore,
            riverineFloodRisk: data.riverineFloodRisk,
            hurricaneRisk: data.hurricaneRisk,
            tornadoRisk: data.tornadoRisk,
            hailRisk: data.hailRisk,
            wildfireRisk: data.wildfireRisk,
            lightningRisk: data.lightningRisk,
            earthquakeRisk: data.earthquakeRisk,
            droughtRisk: data.droughtRisk,
            county: data.county,
            state: data.state,
            source: data.source,
          };
          break;

        case "wildfire_hazard":
          result.wildfireHazard = {
            whpClass: typeof data.whpClass === "number" ? data.whpClass : null,
            whpLabel: data.whpLabel ?? null,
            source: data.source,
          };
          break;

        case "broadband": {
          // The free FCC BDC path can legitimately be UNAVAILABLE (no token
          // configured). The broker normally reports that as a failed lookup
          // (→ errors), but if it arrives as a success payload flagged
          // unavailable, route it to errors too so the LandProfile surfaces an
          // honest lookup_failed gap instead of "no data at this location".
          const unavailableReason =
            (typeof data.unavailableReason === "string" && data.unavailableReason) ||
            (data.unavailable === true ? "FCC broadband data unavailable" : null);
          if (unavailableReason) {
            errors[category] = unavailableReason;
            break;
          }
          result.broadband = {
            served: typeof data.served === "boolean" ? data.served : null,
            maxDownMbps: typeof data.maxDownMbps === "number" ? data.maxDownMbps : null,
            maxUpMbps: typeof data.maxUpMbps === "number" ? data.maxUpMbps : null,
            technologies: Array.isArray(data.technologies) ? data.technologies : [],
            providerCount: typeof data.providerCount === "number" ? data.providerCount : null,
            source: data.source,
          };
          break;
        }

        case "usda_clu":
          result.usdaClu = {
            cluId: data.cluId,
            farmNumber: data.farmNumber,
            tractNumber: data.tractNumber,
            calculatedAcres: data.calculatedAcres,
            note: data.note,
            source: data.source,
          };
          break;
      }
    }
    
    this.workOutRisk(result);

    if (Object.keys(provenance).length > 0) {
      result.provenance = provenance;
    }

    // These two answer for several sources at once, so silence can arrive inside a success.
    if (result.publicLands && Object.values(result.publicLands).includes(null)) errors.public_lands ??= "A source did not answer";
    if (result.transportation?.highwaysWithin5Miles === null) errors.transportation ??= "The highway source did not answer";

    if (Object.keys(errors).length > 0) {
      result.errors = errors;
    }

    return result;
  }

  /**
   * Pre-warm ETL — fire-and-forget on property create/import. Enriches ONLY the
   * coordinate-only LandProfile categories (flood / soil / elevation / etc.,
   * none of which need a seeded county) so the broker writes them into its cache.
   * The next parcel-detail "Land Snapshot" view then reads cache-first and is
   * warm (<800ms target) instead of cold-fetching ~8 federal endpoints live.
   *
   * Persists the warmed result onto the property when a propertyId is given so a
   * read of `enrichmentData` serves the snapshot without any live fetch at all.
   * Never throws — pre-warm is best-effort and must not break create.
   */
  async prewarmLandProfile(
    latitude: number,
    longitude: number,
    options?: {
      organizationId?: number;
      propertyId?: number;
      state?: string;
      county?: string;
      apn?: string;
    }
  ): Promise<EnrichmentResult | null> {
    try {
      const result = await this.enrichByCoordinates(latitude, longitude, {
        categories: LAND_PROFILE_COORDINATE_CATEGORIES,
        propertyId: options?.propertyId,
        state: options?.state,
        county: options?.county,
        apn: options?.apn,
      });

      // Persist the warm bundle so the first view is a DB read, not a fetch.
      if (options?.organizationId && options?.propertyId) {
        await this.savePropertyEnrichment(options.organizationId, options.propertyId, result);
      }

      logger.info(
        `[Prewarm] Land-profile pre-warm complete for ${
          options?.propertyId ? `property ${options.propertyId}` : `(${latitude},${longitude})`
        } — categories=${Object.keys(result.provenance || {}).length}, ${result.lookupTimeMs}ms`
      );
      return result;
    } catch (error) {
      logger.warn(
        `[Prewarm] Land-profile pre-warm failed for ${
          options?.propertyId ? `property ${options.propertyId}` : `(${latitude},${longitude})`
        }`,
        error instanceof Error ? error : undefined
      );
      return null;
    }
  }
  
  async enrichProperty(organizationId: number, propertyId: number, forceRefresh = false): Promise<EnrichmentResult> {
    const property = await storage.getProperty(organizationId, propertyId);
    if (!property) {
      throw new PropertyNotFoundForEnrichmentError(propertyId);
    }

    // Smart 30-day refresh: skip if enriched recently and not forcing
    if (!forceRefresh && property.enrichedAt) {
      const enrichedAt = new Date(property.enrichedAt);
      const daysSinceEnrichment = (clock.nowMs() - enrichedAt.getTime()) / (1000 * 60 * 60 * 24);
      if (daysSinceEnrichment < 30) {
        logger.info(`[PropertyEnrichment] Skipping enrichment for property ${propertyId} — enriched ${Math.round(daysSinceEnrichment)} days ago (< 30 day threshold). Use forceRefresh=true to override.`);
        const onFile = (property.enrichmentData || {}) as unknown as EnrichmentResult;
        // Stored as text; every caller is told it is a date.
        return { ...onFile, enrichedAt: new Date(onFile.enrichedAt ?? property.enrichedAt) };
      }
    }

    const lat = property.latitude ? parseFloat(property.latitude) : null;
    const lng = property.longitude ? parseFloat(property.longitude) : null;

    if (!lat || !lng) {
      throw new MissingCoordinatesError(propertyId);
    }

    const result = await this.enrichByCoordinates(lat, lng, {
      propertyId,
      state: property.state || undefined,
      county: property.county || undefined,
      apn: property.apn || undefined,
      forceRefresh,
    });

    return (await this.savePropertyEnrichment(organizationId, propertyId, result)) ?? result;
  }
  
  async enrichLead(organizationId: number, leadId: number, coordinates?: { latitude: number; longitude: number }, forceRefresh = false): Promise<EnrichmentResult | null> {
    const lead = await storage.getLead(organizationId, leadId);
    if (!lead) {
      throw new Error("Lead not found");
    }
    
    let lat: number | null = null;
    let lng: number | null = null;
    
    if (coordinates) {
      lat = coordinates.latitude;
      lng = coordinates.longitude;
    } else {
      return null;
    }
    
    const result = await this.enrichByCoordinates(lat, lng, {
      leadId,
      state: lead.state || undefined,
      forceRefresh,
    });
    
    await this.saveLeadEnrichment(leadId, lead, result);
    
    return result;
  }
  
  /** What is worked out from the readings, so it is worked out again whenever they change. */
  private workOutRisk(result: EnrichmentResult): void {
    const { earthquakeRisk, wildfireRisk } = earthquakeAndWildfire({
      earthquakeRating: result.femaNri?.earthquakeRisk,
      wildfireRating: result.femaNri?.wildfireRisk,
      whpClass: result.wildfireHazard?.whpClass,
    });
    if (earthquakeRisk || wildfireRisk) result.hazards = { ...result.hazards, earthquakeRisk, wildfireRisk };

    // No hazard reading means no risk score, not 0 (shared/property/hazardRisk.ts).
    const risk = hazardRisk(result.hazards);
    if (result.hazards) {
      result.hazards.overallRiskScore = risk.score ?? undefined;
      result.hazards.overallRiskLevel = risk.level ?? undefined;
    }
    result.scores = risk.score === null ? undefined : { riskScore: risk.score };
  }

  private calculateCompleteness(enrichment: EnrichmentResult): { score: number; breakdown: Record<string, boolean> } {
    const breakdown: Record<string, boolean> = {
      flood: !!enrichment.hazards?.floodZone,
      wetlands: enrichment.hazards?.wetlandsPresent !== undefined,
      soil: !!enrichment.environment?.soilType,
      epaEnvironmental: enrichment.environment?.epaRiskLevel !== undefined,
      epaFacilities: enrichment.epaFacilities?.totalCount !== undefined,
      demographics: !!enrichment.demographics?.population,
      publicLands: Object.values(enrichment.publicLands ?? {}).some((on) => typeof on === "boolean"),
      transportation: Array.isArray(enrichment.transportation?.highwaysWithin5Miles),
      elevation: enrichment.elevation?.elevationFeet !== undefined,
      climate: enrichment.climate?.avgHighTempF !== undefined,
      agriculturalValues: enrichment.agriculturalValues?.stateAvgPerAcre !== undefined,
      landCover: enrichment.landCover?.nlcdClass !== undefined,
      cropland: enrichment.cropland?.cropCode !== undefined,
      plss: !!(enrichment.plss?.township || enrichment.plss?.section),
      watershed: !!(enrichment.watershed?.huc8 || enrichment.watershed?.watershedName),
      femaNri: !!(enrichment.femaNri?.compositeScore !== undefined && enrichment.femaNri.compositeScore !== null),
      naturalHazards: !!(enrichment.hazards?.earthquakeRisk || enrichment.hazards?.wildfireRisk),
    };
    const filledCount = Object.values(breakdown).filter(Boolean).length;
    const score = Math.round((filledCount / Object.keys(breakdown).length) * 100);
    return { score, breakdown };
  }

  /**
   * Saves a run onto the property, keeping what a source that stayed silent had
   * said before. Answers with what is now on file, or null when the pin has
   * moved since the run began: its readings are about somewhere else.
   */
  private async savePropertyEnrichment(organizationId: number, propertyId: number, enrichment: EnrichmentResult): Promise<EnrichmentResult | null> {
    let onFile: EnrichmentResult | null = null;
    const saved = await savePropertyReadings(organizationId, propertyId, enrichment, (earlier) => {
      onFile = keepEarlierReadings(enrichment, earlier);
      this.workOutRisk(onFile);
      const completeness = this.calculateCompleteness(onFile);
      onFile.completenessScore = completeness.score;
      onFile.completenessBreakdown = completeness.breakdown;
      return onFile;
    });
    if (!saved || !onFile) {
      logger.info(`[PropertyEnrichment] Readings for property ${propertyId} were not saved: it moved or is gone`);
      return null;
    }

    // ── Evidence Fabric (Master Audit BI13) ────────────────────────────────
    // The write above keeps one reading per source in a single `enrichmentData`
    // blob, so observation history and conflict end at that line. The blob
    // still has readers, so it stays.
    //
    // This records the same run APPEND-ONLY as source-attributed claims, which
    // is what makes canonical laws 2 (evidence-known), 3 (unknown-is-valid) and
    // 6 (decisions-immutable) satisfiable. Only values carrying named
    // provenance become claims — an enrichment that attributed nothing yields
    // zero claims, which is the honest result.
    //
    // Deliberately AFTER the legacy write and in its own try/catch: evidence
    // recording must never be able to fail an enrichment that already
    // succeeded. A dropped claim degrades provenance; a thrown error would
    // degrade the product.
    try {
      const claims = claimsFromEnrichment(propertyId, enrichment);
      if (claims.length > 0) {
        const written = await recordClaims(organizationId, claims);
        logger.info(
          `[PropertyEnrichment] Recorded ${written} evidence claim(s) for propertyId=${propertyId}, orgId=${organizationId}`,
        );
      }
    } catch (error) {
      logger.error("Failed to record evidence claims for property enrichment", error);
    }
    return onFile;
  }
  
  private async saveLeadEnrichment(leadId: number, lead: any, enrichment: EnrichmentResult): Promise<void> {
    try {
      let existingScoreFactors: Record<string, any> = {};
      if (lead?.scoreFactors && typeof lead.scoreFactors === 'object') {
        existingScoreFactors = lead.scoreFactors as Record<string, any>;
      }
      
      const mergedScoreFactors = {
        ...existingScoreFactors,
        gisEnrichment: enrichment,
        lastEnrichedAt: clock.now().toISOString(),
      };
      
      await storage.updateLead(leadId, {
        scoreFactors: mergedScoreFactors as any,
      }, lead?.organizationId);
      
      const categoriesEnriched = Object.keys(enrichment).filter(
        k => enrichment[k as keyof EnrichmentResult] !== undefined && 
             !['leadId', 'latitude', 'longitude', 'enrichedAt', 'lookupTimeMs'].includes(k)
      );
      logger.info(`[PropertyEnrichment] Lead enrichment persisted for leadId=${leadId}, categories: ${categoriesEnriched.join(', ')}`);
    } catch (error) {
      logger.error("Failed to save lead enrichment", error);
    }
  }
}

export const propertyEnrichmentService = new PropertyEnrichmentService();
