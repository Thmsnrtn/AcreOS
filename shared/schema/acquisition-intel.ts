/**
 * acquisition-intel — extracted from the shared/schema.ts monolith on 2026-12-17
 * (DEFECT-0048, batch 3) and re-exported through that barrel, so every
 * `import { … } from "@shared/schema"` is unchanged. Theme: acquisition targeting, county data sources, market intelligence and deal feed.
 * Sections, verbatim:
 *   - ACQUISITION: TARGET COUNTIES & DATA SOURCES
 *   - COUNTY GIS ENDPOINTS (Free Parcel Data Sources)
 *   - COUNTY DISCOVERY QUEUE (Iris/Iyari — demand-driven coverage growth)
 *   - DATA SOURCES (Free Data Endpoint Registry)
 *   - ACQUISITION RADAR - OPPORTUNITY SCORING
 *   - MARKET INTELLIGENCE - METRICS & PREDICTIONS
 *   - TAX SALE RESEARCH
 *   - PHASE 1: INTELLIGENCE AMPLIFICATION
 *   - COUNTY MARKETS
 *   - TERRITORIES
 *   - DAILY DEAL FEED (Section 1)
 *
 * Monolith tables are imported from "../schema" and used only lazily
 * (inside references(() => …) or a table's index callback); the barrel's
 * `export *` is hoisted, so this module evaluates before the monolith's body
 * and must never read one eagerly. Nothing in the monolith reads this
 * module's tables eagerly either.
 */
import { bigint, boolean, date, index, integer, jsonb, numeric, pgTable, primaryKey, serial, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { createInsertSchema } from "../db/createInsertSchema";
import { z } from "zod";
import type { AuctionCalendarRecord, RegistrationRecord } from "../tax/auctionCalendar";
import type { DiscardRecord, MaxBidRecord } from "../tax/maxBid";
import { leads, organizations, properties } from "../schema";

// ============================================
// ACQUISITION: TARGET COUNTIES & DATA SOURCES
// ============================================

export const targetCounties = pgTable("target_counties", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  name: text("name").notNull(),
  state: text("state").notNull(),
  fipsCode: text("fips_code"),
  population: integer("population"),
  medianHomeValue: numeric("median_home_value"),
  averageLotPrice: numeric("average_lot_price"),
  status: text("status").notNull().default("researching"), // researching, active, paused, exhausted
  priority: integer("priority").default(1), // 1-5, 1 being highest
  notes: text("notes"),
  // Marcus TD-5: "Per-county 'clerk profile' notes. Free-text notes I add:
  // 'Shelby clerk's office accepts wires only, deposit due 24h before sale,
  // opens at 10 AM Tuesday, lot list posted at 9:30 AM, no proxy bidding,
  // deeds recorded next-day if paid by 2 PM.' Every operator has these."
  // Structured so the UI can render labeled fields, but freeform 'general'
  // captures the long-tail.
  clerkProfile: jsonb("clerk_profile").$type<{
    acceptedPaymentMethods?: string[];   // wires_only, cash, certified_check, etc.
    depositTimingHours?: number;          // hrs before sale deposit due
    opensAt?: string;                     // "10:00" local
    lotListPostedAt?: string;             // "09:30" local
    proxyBiddingAllowed?: boolean;
    deedRecordationLagHours?: number;     // hours after payment
    clerkContact?: { name?: string; phone?: string; email?: string };
    general?: string;                     // freeform overflow
  }>(),
  dataSources: jsonb("data_sources").$type<{
    name: string;
    type: string; // tax_delinquent, probate, vacant, absentee
    lastPulled?: string;
    recordCount?: number;
    cost?: number;
    url?: string;
  }[]>(),
  metrics: jsonb("metrics").$type<{
    leadsGenerated?: number;
    dealsCompleted?: number;
    responseRate?: number;
    averageProfit?: number;
  }>(),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertTargetCountySchema = createInsertSchema(targetCounties).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertTargetCounty = z.infer<typeof insertTargetCountySchema>;
export type TargetCounty = typeof targetCounties.$inferSelect;

// ============================================
// COUNTY GIS ENDPOINTS (Free Parcel Data Sources)
// ============================================

// Global registry of county GIS endpoints for free parcel lookups
export const countyGisEndpoints = pgTable("county_gis_endpoints", {
  id: serial("id").primaryKey(),
  state: text("state").notNull(), // 2-letter state code (TX, NM, AZ, etc.)
  county: text("county").notNull(), // County name
  fipsCode: text("fips_code"), // 5-digit FIPS code
  
  // Endpoint configuration
  endpointType: text("endpoint_type").notNull().default("arcgis_rest"), // arcgis_rest, arcgis_feature, wfs, direct_api
  baseUrl: text("base_url").notNull(), // Base URL for the GIS service
  layerId: text("layer_id"), // Layer ID for ArcGIS services
  
  // Query configuration
  apnField: text("apn_field").default("APN"), // Field name for parcel number
  ownerField: text("owner_field").default("OWNER"), // Field name for owner
  geometryField: text("geometry_field"), // Geometry field if different from default
  additionalParams: jsonb("additional_params").$type<Record<string, string>>(), // Extra query parameters
  
  // Field mappings (map county fields to our standard schema)
  fieldMappings: jsonb("field_mappings").$type<{
    apn?: string;
    owner?: string;
    address?: string;
    acres?: string;
    assessedValue?: string;
    taxAmount?: string;
    legalDescription?: string;
    zoning?: string;
    // Tier 2A widened facts — gisWidenedFacts() in countyParcelAttributes.ts reads
    // these mapping keys; declared here so seeds can set them type-safely.
    marketValue?: string;
    taxStatus?: string;
    lastSalePrice?: string;
    lastSaleDate?: string;
  }>(),
  
  // Status
  isVerified: boolean("is_verified").default(false), // Has this endpoint been verified to work?
  lastVerified: timestamp("last_verified"),
  isActive: boolean("is_active").default(true),
  errorCount: integer("error_count").default(0), // Track failures
  lastError: text("last_error"),
  
  // Attribution
  sourceUrl: text("source_url"), // URL to the county's GIS website
  notes: text("notes"),
  contributedBy: text("contributed_by"), // Who added this endpoint

  // ── Data licensing (Beatrice, migration 0120) ──
  // County portal terms vary by jurisdiction. Every row ships
  // redistributable='review-required' until a human reads the specific
  // county's terms-of-use and flips it. The registry refuses to
  // bulk-cache/redistribute anything not 'yes'/'attribution' — un-reviewed
  // counties are live-passthrough only.
  license: text("license").default("county-tos"), // public-domain-usgov | cc0 | cc-by | odbl | county-tos | proprietary
  attribution: text("attribution"), // required attribution string, if any
  termsUrl: text("terms_url"), // URL to the county's terms-of-use page
  redistributable: text("redistributable").notNull().default("review-required"), // yes | attribution | no | review-required
  reviewedAt: timestamp("reviewed_at"), // when a human reviewed the terms
  reviewedBy: text("reviewed_by"), // who reviewed the terms

  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertCountyGisEndpointSchema = createInsertSchema(countyGisEndpoints).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertCountyGisEndpoint = z.infer<typeof insertCountyGisEndpointSchema>;
export type CountyGisEndpoint = typeof countyGisEndpoints.$inferSelect;

// ============================================
// COUNTY DISCOVERY QUEUE (Iris/Iyari — demand-driven coverage growth)
// ============================================
//
// When a parcel lookup misses for an unseeded county, we enqueue that
// (state, county) here. A background worker job drains the queue: runs the
// ArcGIS discovery search, probes a candidate /query endpoint for an
// APN-shaped field, auto-populates field mappings, inserts the
// county_gis_endpoints row as isActive=false + redistributable='review-required'
// (Beatrice rule — un-reviewed counties are live-passthrough only), and flips
// isActive only after the endpoint returns a real feature for a test APN.
//
// GLOBAL infra table (no organization_id) — coverage is shared across all
// orgs, so the work queue is not tenant-scoped. demandCount is incremented on
// every additional miss/request so the worker crawls the counties customers
// are actually in, not alphabetically. The customer-facing "request this
// county" CTA also bumps demandCount + flips priority.
export const countyDiscoveryQueue = pgTable("county_discovery_queue", {
  id: serial("id").primaryKey(),
  state: text("state").notNull(), // 2-letter state code, uppercased
  county: text("county").notNull(), // normalized county name (lowercased, no " county" suffix)

  // Demand signal — drives the crawl order.
  demandCount: integer("demand_count").notNull().default(1), // # of misses/requests seen
  priority: integer("priority").notNull().default(0), // 0 = normal, higher = jump the queue (customer-requested)
  firstRequestedBy: integer("first_requested_by").references(() => organizations.id), // org that first triggered (nullable — system misses have none)

  // Lifecycle: pending → in_progress → (resolved | failed | exhausted)
  // resolved   = an active county_gis_endpoints row now exists for this county
  // failed     = last attempt errored (will retry with backoff)
  // exhausted  = maxAttempts reached, no working endpoint found
  status: text("status").notNull().default("pending"),
  attempts: integer("attempts").notNull().default(0),
  maxAttempts: integer("max_attempts").notNull().default(5),

  lastAttemptAt: timestamp("last_attempt_at"),
  lastResult: text("last_result"), // human-readable outcome of the last attempt
  // P1-7 / A-2 (migration 0312): the most recent refusal reason that bumped
  // this county's demand (gated | no_endpoint | no_key | not_found — see
  // shared/coverageDemand.ts). Lets the founder demand view rank gate-refusal
  // demand separately from search-sourced demand. Null on rows whose demand
  // never carried a reason (pre-0312 rows, pure search demand).
  lastRefusalReason: text("last_refusal_reason"),
  resolvedEndpointId: integer("resolved_endpoint_id").references(() => countyGisEndpoints.id), // set when status=resolved

  // ── W2 on-demand OWNERSHIP of the county's free parcels (migration 0270) ──
  // A second lifecycle on the same per-county coverage row: discovery finds a
  // source; ownership pulls it, computes facts and keeps the parcels (as
  // parcel_snapshots rows with source "owned_pipeline"). null = never asked.
  // pending → processing → (complete | refused | failed)
  ownedStatus: text("owned_status"),
  ownedRefusalReason: text("owned_refusal_reason"), // shown to the customer verbatim
  ownedDemand: integer("owned_demand").notNull().default(0), // customer searches in this county
  ownedNextOffset: integer("owned_next_offset").notNull().default(0), // resume point (last object id)
  ownedParcelsStored: integer("owned_parcels_stored").notNull().default(0),
  ownedAttempts: integer("owned_attempts").notNull().default(0),
  ownedLastError: text("owned_last_error"),
  ownedStartedAt: timestamp("owned_started_at"),
  ownedCompletedAt: timestamp("owned_completed_at"),
  // Bucket-confirmed uploads of this county's artifacts (GeoParquet/PMTiles):
  // the ONLY evidence getCorporaStatus() accepts for "ingested".
  ownedArtifacts: jsonb("owned_artifacts").$type<Array<{ corpusKey: string; objectKey: string; bytes: number; sha256: string; bucket?: string; etag: string | null; uploadedAt: string }>>(),

  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  // One queue row per (state, county) — enqueue is an upsert that bumps demand.
  uniqueIndex("county_discovery_queue_state_county_uidx").on(table.state, table.county),
  // Worker drain order: pending first, highest priority + demand first.
  index("county_discovery_queue_drain_idx").on(table.status, table.priority, table.demandCount),
]);

export const insertCountyDiscoveryQueueSchema = createInsertSchema(countyDiscoveryQueue).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertCountyDiscoveryQueue = z.infer<typeof insertCountyDiscoveryQueueSchema>;
export type CountyDiscoveryQueue = typeof countyDiscoveryQueue.$inferSelect;

// ============================================
// DATA SOURCES (Free Data Endpoint Registry)
// ============================================

export const dataSources = pgTable("data_sources", {
  id: serial("id").primaryKey(),
  key: text("key").notNull().unique(),
  title: text("title").notNull(),
  category: text("category").notNull(),
  subcategory: text("subcategory"),
  description: text("description"),
  
  portalUrl: text("portal_url"),
  apiUrl: text("api_url"),
  coverage: text("coverage"),
  
  accessLevel: text("access_level").notNull().default("free"),
  authRequirements: text("auth_requirements"),
  rateLimitNotes: text("rate_limit_notes"),
  costPerCall: integer("cost_per_call").default(0),
  
  dataTypes: text("data_types").array(),
  
  endpointType: text("endpoint_type"),
  queryParams: jsonb("query_params").$type<Record<string, string>>(),
  fieldMappings: jsonb("field_mappings").$type<Record<string, string>>(),
  
  isEnabled: boolean("is_enabled").default(true),
  isVerified: boolean("is_verified").default(false),
  lastVerifiedAt: timestamp("last_verified_at"),
  lastStatus: text("last_status"),
  lastStatusMessage: text("last_status_message"),
  
  freshnessdays: integer("freshness_days").default(30),
  priority: integer("priority").default(100),
  
  notes: text("notes"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertDataSourceSchema = createInsertSchema(dataSources).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertDataSource = z.infer<typeof insertDataSourceSchema>;
export type DataSource = typeof dataSources.$inferSelect;

// ============================================
// ACQUISITION RADAR - OPPORTUNITY SCORING
// ============================================

// Opportunity types for acquisition radar
export const OPPORTUNITY_TYPES = {
  undervalued: { name: "Undervalued", description: "Listed well below market value", color: "green" },
  motivated_seller: { name: "Motivated Seller", description: "Signs of urgency (estate, divorce, tax issues)", color: "orange" },
  off_market: { name: "Off-Market", description: "Not listed but shows potential (tax delinquent, inherited)", color: "purple" },
  market_shift: { name: "Market Shift", description: "Area experiencing value growth", color: "blue" },
} as const;

export type OpportunityType = keyof typeof OPPORTUNITY_TYPES;

// Radar configuration per organization
export const radarConfigs = pgTable("radar_configs", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  name: text("name").notNull().default("Default"),
  isActive: boolean("is_active").default(true),
  
  // Scoring weights (sum to 100)
  weights: jsonb("weights").$type<{
    priceVsAssessed: number; // Weight for price vs assessed value comparison
    daysOnMarket: number; // Weight for DOM scoring
    sellerMotivation: number; // Weight for motivation signals
    marketVelocity: number; // Weight for market activity
    comparableSpreads: number; // Weight for comp analysis
    environmentalRisk: number; // Negative weight for flood/wetland risk
    ownerSignals: number; // Weight for out-of-state, inherited, corporate
  }>().default({
    priceVsAssessed: 25,
    daysOnMarket: 15,
    sellerMotivation: 20,
    marketVelocity: 15,
    comparableSpreads: 15,
    environmentalRisk: -10,
    ownerSignals: 20,
  }),
  
  // Thresholds
  thresholds: jsonb("thresholds").$type<{
    hotOpportunity: number; // Score threshold for "hot" opportunities (default 80)
    goodOpportunity: number; // Score threshold for "good" opportunities (default 60)
    minimumScore: number; // Minimum score to surface (default 40)
    maxDaysOnMarket: number; // Maximum DOM to consider (default 365)
    minPriceDiscount: number; // Minimum discount % below assessed (default 10)
    maxFloodRisk: number; // Maximum flood risk score to accept (default 50)
  }>().default({
    hotOpportunity: 80,
    goodOpportunity: 60,
    minimumScore: 40,
    maxDaysOnMarket: 365,
    minPriceDiscount: 10,
    maxFloodRisk: 50,
  }),
  
  // Target criteria
  targetCriteria: jsonb("target_criteria").$type<{
    states?: string[];
    counties?: string[];
    minAcres?: number;
    maxAcres?: number;
    minPrice?: number;
    maxPrice?: number;
    zoning?: string[];
    opportunityTypes?: OpportunityType[];
  }>(),
  
  // Alert settings
  alertSettings: jsonb("alert_settings").$type<{
    enabled: boolean;
    topNPerMarket: number; // How many top opportunities to alert on per market
    autoTriggerDueDiligence: boolean;
    notifyOnHotOnly: boolean; // Only alert for hot opportunities
    digestFrequency: "realtime" | "hourly" | "daily" | "weekly";
  }>().default({
    enabled: true,
    topNPerMarket: 10,
    autoTriggerDueDiligence: false,
    notifyOnHotOnly: false,
    digestFrequency: "daily",
  }),
  
  // Scanner settings
  scannerSettings: jsonb("scanner_settings").$type<{
    batchSize: number; // Parcels to process per batch
    scanIntervalMinutes: number; // How often to scan
    priorityCounties?: string[]; // Counties to scan more frequently
  }>().default({
    batchSize: 100,
    scanIntervalMinutes: 60,
  }),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertRadarConfigSchema = createInsertSchema(radarConfigs).omit({ 
  id: true, 
  createdAt: true,
  updatedAt: true,
});
export type InsertRadarConfig = z.infer<typeof insertRadarConfigSchema>;
export type RadarConfig = typeof radarConfigs.$inferSelect;

// Where an opportunity stands. The alert job looks for "new", so a status
// outside this list would drop the opportunity out of alerts and every filter.
export const RADAR_OPPORTUNITY_STATUSES = ["new", "reviewed", "contacted", "in_progress", "acquired", "passed", "expired"] as const;
export type RadarOpportunityStatus = (typeof RADAR_OPPORTUNITY_STATUSES)[number];

// Opportunity scores - stored scored opportunities with explanation
export const opportunityScores = pgTable("opportunity_scores", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  radarConfigId: integer("radar_config_id").references(() => radarConfigs.id),
  
  // Property reference
  propertyId: integer("property_id").references(() => properties.id),
  apn: text("apn"),
  county: text("county"),
  state: text("state"),
  
  // Opportunity classification
  opportunityType: text("opportunity_type").notNull(), // undervalued, motivated_seller, off_market, market_shift
  
  // Overall score (0-100)
  score: integer("score").notNull(),
  previousScore: integer("previous_score"),
  scoreChange: integer("score_change"),
  rank: integer("rank"), // Rank within market/county
  
  // Score breakdown with explainability
  scoreFactors: jsonb("score_factors").$type<{
    priceVsAssessed?: {
      score: number;
      weight: number;
      contribution: number;
      details: {
        listPrice?: number;
        assessedValue?: number;
        discountPercent?: number;
        explanation: string;
      };
    };
    daysOnMarket?: {
      score: number;
      weight: number;
      contribution: number;
      details: {
        dom: number;
        averageDom?: number;
        explanation: string;
      };
    };
    sellerMotivation?: {
      score: number;
      weight: number;
      contribution: number;
      details: {
        signals: string[];
        explanation: string;
      };
    };
    marketVelocity?: {
      score: number;
      weight: number;
      contribution: number;
      details: {
        recentSales?: number;
        absorptionRate?: number;
        priceChangePercent?: number;
        explanation: string;
      };
    };
    comparableSpreads?: {
      score: number;
      weight: number;
      contribution: number;
      details: {
        avgCompPrice?: number;
        pricePerAcre?: number;
        spreadPercent?: number;
        explanation: string;
      };
    };
    environmentalRisk?: {
      score: number;
      weight: number;
      contribution: number;
      details: {
        floodZone?: string;
        wetlandsPercent?: number;
        riskLevel: "low" | "medium" | "high";
        explanation: string;
      };
    };
    ownerSignals?: {
      score: number;
      weight: number;
      contribution: number;
      details: {
        isOutOfState?: boolean;
        isInherited?: boolean;
        isTaxDelinquent?: boolean;
        isCorporate?: boolean;
        ownershipYears?: number;
        explanation: string;
      };
    };
  }>(),
  
  // Human-readable explanation
  explanation: text("explanation"), // AI-generated summary of why this is an opportunity
  
  // Data sources used
  dataSources: jsonb("data_sources").$type<{
    sourceId: number;
    sourceName: string;
    fetchedAt: string;
    dataType: string;
  }[]>(),
  
  // Enrichment data snapshot
  enrichmentData: jsonb("enrichment_data").$type<{
    parcelData?: any;
    marketData?: any;
    ownerData?: any;
    environmentalData?: any;
    lastEnriched?: string;
  }>(),
  
  // Action tracking
  status: text("status").notNull().default("new"), // RADAR_OPPORTUNITY_STATUSES
  alertSent: boolean("alert_sent").default(false),
  alertSentAt: timestamp("alert_sent_at"),
  dueDiligenceTriggered: boolean("due_diligence_triggered").default(false),
  reviewedBy: text("reviewed_by"),
  reviewedAt: timestamp("reviewed_at"),
  reviewNotes: text("review_notes"),
  
  // Validity
  expiresAt: timestamp("expires_at"), // When this score should be recalculated
  isStale: boolean("is_stale").default(false),
  
  scoredAt: timestamp("scored_at").defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertOpportunityScoreSchema = createInsertSchema(opportunityScores).omit({ 
  id: true, 
  createdAt: true,
  updatedAt: true,
  scoredAt: true,
});
export type InsertOpportunityScore = z.infer<typeof insertOpportunityScoreSchema>;
export type OpportunityScore = typeof opportunityScores.$inferSelect;

// ============================================
// MARKET INTELLIGENCE - METRICS & PREDICTIONS
// ============================================

// Market health status types
export const MARKET_STATUS = {
  heating: { name: "Heating", description: "Prices rising, high demand", color: "red" },
  stable: { name: "Stable", description: "Balanced market conditions", color: "green" },
  cooling: { name: "Cooling", description: "Prices declining, low demand", color: "blue" },
  volatile: { name: "Volatile", description: "Unpredictable market fluctuations", color: "orange" },
} as const;

export type MarketStatus = keyof typeof MARKET_STATUS;

// Historical market metrics - store market data points over time
export const marketMetrics = pgTable("market_metrics", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id),
  
  // Location
  county: text("county").notNull(),
  state: text("state").notNull(),
  
  // Time period
  metricDate: timestamp("metric_date").notNull(),
  periodType: text("period_type").notNull().default("monthly"), // daily, weekly, monthly, quarterly, yearly
  
  // Sales velocity metrics
  salesVolume: integer("sales_volume"), // Number of sales in period
  averageDaysOnMarket: numeric("average_days_on_market"),
  medianDaysOnMarket: numeric("median_days_on_market"),
  inventoryCount: integer("inventory_count"), // Active listings
  absorptionRate: numeric("absorption_rate"), // Months of inventory
  
  // Price metrics
  medianPricePerAcre: numeric("median_price_per_acre"),
  averagePricePerAcre: numeric("average_price_per_acre"),
  medianSalePrice: numeric("median_sale_price"),
  averageSalePrice: numeric("average_sale_price"),
  priceChangePercent: numeric("price_change_percent"), // Period over period
  yearOverYearChangePercent: numeric("year_over_year_change_percent"),
  
  // Listing metrics
  newListingsCount: integer("new_listings_count"),
  priceReductionsCount: integer("price_reductions_count"),
  withdrawnListingsCount: integer("withdrawn_listings_count"),
  expiredListingsCount: integer("expired_listings_count"),
  
  // Growth indicators
  permitData: jsonb("permit_data").$type<{
    residentialPermits?: number;
    commercialPermits?: number;
    totalPermitValue?: number;
    permitTrend?: "increasing" | "stable" | "decreasing";
  }>(),
  
  populationData: jsonb("population_data").$type<{
    currentPopulation?: number;
    populationChange?: number;
    populationChangePercent?: number;
    migrationRate?: number;
  }>(),
  
  infrastructureData: jsonb("infrastructure_data").$type<{
    newRoadsPlanned?: boolean;
    utilityExpansion?: boolean;
    publicTransitProjects?: boolean;
    majorDevelopments?: string[];
    infrastructureScore?: number;
  }>(),
  
  economicData: jsonb("economic_data").$type<{
    unemploymentRate?: number;
    medianHouseholdIncome?: number;
    jobGrowthRate?: number;
    majorEmployers?: string[];
  }>(),
  
  // Computed scores
  marketHealthScore: integer("market_health_score"), // 0-100
  growthPotentialScore: integer("growth_potential_score"), // 0-100
  investmentScore: integer("investment_score"), // 0-100
  marketStatus: text("market_status"), // heating, cooling, stable, volatile
  
  // Data sources used
  dataSources: jsonb("data_sources").$type<{
    sourceId: number;
    sourceName: string;
    fetchedAt: string;
  }[]>(),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertMarketMetricSchema = createInsertSchema(marketMetrics).omit({ 
  id: true, 
  createdAt: true,
  updatedAt: true,
});
export type InsertMarketMetric = z.infer<typeof insertMarketMetricSchema>;
export type MarketMetric = typeof marketMetrics.$inferSelect;

// Market predictions - store predictions with accuracy tracking
export const marketPredictions = pgTable("market_predictions", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id),
  
  // Location
  county: text("county").notNull(),
  state: text("state").notNull(),
  
  // Prediction details
  predictionType: text("prediction_type").notNull(), // price_direction, market_status, growth_potential
  predictionDate: timestamp("prediction_date").notNull().defaultNow(),
  targetDate: timestamp("target_date").notNull(), // When prediction is for
  horizonMonths: integer("horizon_months").notNull(), // 3, 6, 12 months
  
  // Predictions
  predictedValue: numeric("predicted_value"), // Numeric prediction (e.g., price per acre)
  predictedDirection: text("predicted_direction"), // up, down, stable
  predictedChangePercent: numeric("predicted_change_percent"),
  predictedMarketStatus: text("predicted_market_status"), // heating, cooling, stable
  confidenceScore: integer("confidence_score"), // 0-100
  
  // Prediction factors
  predictionFactors: jsonb("prediction_factors").$type<{
    historicalTrend?: {
      weight: number;
      value: number;
      direction: string;
    };
    salesVelocity?: {
      weight: number;
      value: number;
      trend: string;
    };
    inventoryLevels?: {
      weight: number;
      value: number;
      trend: string;
    };
    pricePerAcreTrend?: {
      weight: number;
      value: number;
      trend: string;
    };
    growthIndicators?: {
      weight: number;
      permitScore: number;
      populationScore: number;
      infrastructureScore: number;
    };
    economicFactors?: {
      weight: number;
      unemploymentTrend: string;
      incomeGrowth: number;
    };
    seasonalAdjustment?: {
      weight: number;
      factor: number;
    };
  }>(),
  
  // Model info
  modelVersion: text("model_version").default("v1"),
  algorithmUsed: text("algorithm_used"), // weighted_average, regression, ml_ensemble
  
  // Accuracy tracking (filled in when prediction period ends)
  actualValue: numeric("actual_value"),
  actualDirection: text("actual_direction"),
  actualChangePercent: numeric("actual_change_percent"),
  predictionError: numeric("prediction_error"), // Difference between predicted and actual
  accuracyScore: integer("accuracy_score"), // 0-100 accuracy rating
  
  // Status
  status: text("status").notNull().default("active"), // active, expired, verified
  verifiedAt: timestamp("verified_at"),
  
  // Alert tracking
  alertTriggered: boolean("alert_triggered").default(false),
  alertTriggeredAt: timestamp("alert_triggered_at"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertMarketPredictionSchema = createInsertSchema(marketPredictions).omit({ 
  id: true, 
  createdAt: true,
  updatedAt: true,
  verifiedAt: true,
});
export type InsertMarketPrediction = z.infer<typeof insertMarketPredictionSchema>;
export type MarketPrediction = typeof marketPredictions.$inferSelect;

// ============================================
// TAX SALE RESEARCH
// ============================================

// Tax Sale Types
export const TAX_SALE_TYPES = {
  lien: { name: "Tax Lien", description: "Purchase of tax debt, property may be redeemed" },
  deed: { name: "Tax Deed", description: "Direct property ownership after foreclosure" },
  redeemable_deed: { name: "Redeemable Tax Deed", description: "Deed purchase with redemption period" },
  hybrid: { name: "Hybrid", description: "State with both lien and deed options" },
} as const;

export type TaxSaleType = keyof typeof TAX_SALE_TYPES;

// Redemption risk levels
export const REDEMPTION_RISK_LEVELS = {
  very_low: { name: "Very Low", description: "Owner unlikely to redeem", score: [0, 20] },
  low: { name: "Low", description: "Low chance of redemption", score: [21, 40] },
  moderate: { name: "Moderate", description: "Moderate redemption chance", score: [41, 60] },
  high: { name: "High", description: "High chance owner will redeem", score: [61, 80] },
  very_high: { name: "Very High", description: "Owner very likely to redeem", score: [81, 100] },
} as const;

export type RedemptionRiskLevel = keyof typeof REDEMPTION_RISK_LEVELS;

// Tax Sale Auctions - store auction calendar data
export const taxSaleAuctions = pgTable("tax_sale_auctions", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id),
  
  county: text("county").notNull(),
  state: text("state").notNull(),
  
  auctionType: text("auction_type").notNull(), // lien, deed, redeemable_deed
  auctionDate: timestamp("auction_date").notNull(),
  auctionEndDate: timestamp("auction_end_date"),
  registrationDeadline: timestamp("registration_deadline"),
  
  auctionFormat: text("auction_format").notNull().default("in_person"), // in_person, online, sealed_bid
  auctionUrl: text("auction_url"),
  venueAddress: text("venue_address"),
  venueName: text("venue_name"),
  
  minimumBid: numeric("minimum_bid"),
  depositRequired: numeric("deposit_required"),
  premiumRate: numeric("premium_rate"),
  interestRate: numeric("interest_rate"),
  redemptionPeriodMonths: integer("redemption_period_months"),
  
  parcelCount: integer("parcel_count"),
  totalTaxOwed: numeric("total_tax_owed"),

  // Capital the operator has allocated to THIS sale, integer cents. Powers the
  // live "remaining budget" figure on the day-of worksheet.
  //
  // Founder ruling #15 ("be the rail, not the provider"): this is a notebook
  // number, not a balance. Auction deposits and certificate purchases move
  // between the operator and the county on the operator's OWN rails; no
  // customer money transits AcreOS. Nothing writes to or reads from a
  // processor because of this column.
  sessionBudgetCents: bigint("session_budget_cents", { mode: "number" }),

  contactInfo: jsonb("contact_info").$type<{
    name?: string;
    phone?: string;
    email?: string;
    website?: string;
  }>(),
  
  requirements: jsonb("requirements").$type<{
    registrationRequired?: boolean;
    depositAmount?: number;
    acceptedPaymentMethods?: string[];
    residencyRequired?: boolean;
    disclaimers?: string[];
  }>(),
  
  // V-Tax-1 T3b (0298): the county's time zone as stated + local times and
  // funds, and the bidder-registration stage gate. Shapes in
  // shared/tax/auctionCalendar.ts.
  calendar: jsonb("calendar").$type<AuctionCalendarRecord>(),
  registration: jsonb("registration").$type<RegistrationRecord>(),

  sourceUrl: text("source_url"),
  lastScrapedAt: timestamp("last_scraped_at"),
  // 'manual_entry' for operator-created auctions — the only insert path that
  // exists. 'pending'/'success'/'failed'/'stale' are reserved for a county
  // ingest that is deliberately NOT built (founder-gated large bet), so a row
  // never implies a scrape that never happened.
  scrapeStatus: text("scrape_status").default("pending"),

  status: text("status").notNull().default("scheduled"), // scheduled, in_progress, completed, cancelled, postponed
  notes: text("notes"),

  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  // Org-LEADING composite indexes. Added 2026-07-30 with the table's first
  // real insert path: every query is "this org's auctions, by date" or
  // "this org's auctions in this county", and the table previously carried no
  // index at all (it was in the check-org-leading-index.mjs baseline).
  index("tax_sale_auctions_org_date_idx").on(table.organizationId, table.auctionDate),
  index("tax_sale_auctions_org_state_county_idx").on(
    table.organizationId,
    table.state,
    table.county,
  ),
]);

// Tax Sale Listings - store individual tax sale opportunities
// How the listing entered our pipeline. Marcus (Lens 17, 2026-05-27):
// "Auction is the obvious source, but my best ROI comes from OTC inventory
// — the certs that didn't sell at auction and the county is sitting on at
// the floor rate. And private off-market is rare but the highest margin
// (a county clerk friend mentions an estate sale). Pre-sale list is the
// 30-days-before-auction publication — useful to bidders but already
// crowded." OTC + private are higher-margin than auction. Filter and
// sort on this to surface the high-margin acquisition paths first.
export const TAX_LISTING_ACQUISITION_SOURCES = [
  "auction",       // standard county auction (the bulk of inventory)
  "otc",           // over-the-counter; struck-off / county-held inventory
  "pre_sale_list", // 30-day published delinquent list pre-auction
  "private",       // off-market / private sale / direct-from-owner
] as const;
export type TaxListingAcquisitionSource = typeof TAX_LISTING_ACQUISITION_SOURCES[number];

export const taxSaleListings = pgTable("tax_sale_listings", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id),
  auctionId: integer("auction_id").references(() => taxSaleAuctions.id),
  propertyId: integer("property_id").references(() => properties.id),

  // Marcus / Lens 17 — first-class acquisition-source tagging.
  acquisitionSource: text("acquisition_source").$type<TaxListingAcquisitionSource>().default("auction"),

  apn: text("apn").notNull(),
  county: text("county").notNull(),
  state: text("state").notNull(),
  
  address: text("address"),
  city: text("city"),
  zip: text("zip"),
  legalDescription: text("legal_description"),
  
  saleType: text("sale_type").notNull(), // lien, deed, redeemable_deed
  
  taxYearsDelinquent: text("tax_years_delinquent").array(),
  // NULLABLE since 0294: a list that does not state the amount owed records
  // it as not stated, never as a figure.
  totalTaxOwed: numeric("total_tax_owed"),
  // The sale date the list states (0294), and the import that wrote the row.
  saleDate: date("sale_date"),
  importId: uuid("import_id"),
  penalties: numeric("penalties"),
  interest: numeric("interest"),
  fees: numeric("fees"),
  totalAmountDue: numeric("total_amount_due"),
  
  minimumBid: numeric("minimum_bid"),
  openingBid: numeric("opening_bid"),
  winningBid: numeric("winning_bid"),
  
  assessedValue: numeric("assessed_value"),
  marketValue: numeric("market_value"),
  acreage: numeric("acreage"),
  propertyType: text("property_type"), // vacant_land, residential, commercial, agricultural
  zoning: text("zoning"),
  
  ownerName: text("owner_name"),
  ownerAddress: text("owner_address"),
  ownerIsOutOfState: boolean("owner_is_out_of_state"),
  ownerIsCorporate: boolean("owner_is_corporate"),
  
  redemptionPeriodMonths: integer("redemption_period_months"),
  redemptionDeadline: timestamp("redemption_deadline"),
  interestRate: numeric("interest_rate"),
  
  redemptionRiskScore: integer("redemption_risk_score"), // 0-100
  redemptionRiskLevel: text("redemption_risk_level"), // very_low, low, moderate, high, very_high
  redemptionFactors: jsonb("redemption_factors").$type<{
    propertyValueVsTax?: { score: number; ratio: number; explanation: string };
    ownerIndicators?: { score: number; signals: string[]; explanation: string };
    propertyType?: { score: number; type: string; explanation: string };
    countyRedemptionRate?: { score: number; rate: number; explanation: string };
    timeRemaining?: { score: number; months: number; explanation: string };
    overallExplanation: string;
  }>(),
  
  estimatedRoi: numeric("estimated_roi"),
  roiCalculation: jsonb("roi_calculation").$type<{
    investmentAmount: number;
    interestIfRedeemed: number;
    propertyValueIfNotRedeemed: number;
    estimatedHoldingCosts: number;
    bestCaseRoi: number;
    worstCaseRoi: number;
    expectedRoi: number;
    assumptions: string[];
  }>(),
  
  opportunityScore: integer("opportunity_score"), // 0-100 overall score
  opportunityFactors: jsonb("opportunity_factors").$type<{
    roiPotential?: { score: number; explanation: string };
    riskLevel?: { score: number; explanation: string };
    propertyQuality?: { score: number; explanation: string };
    marketConditions?: { score: number; explanation: string };
  }>(),
  
  status: text("status").notNull().default("available"), // available, watching, bid_placed, won, lost, redeemed, acquired
  watchlistAddedAt: timestamp("watchlist_added_at"),
  bidAmount: numeric("bid_amount"),
  bidDate: timestamp("bid_date"),

  // ── TD-4 pre-auction worksheet fields ───────────────────────────────────
  // SCHEMA-DRIFT FIX (2026-07-30): these four columns have existed in the
  // DATABASE since TD-4 (scripts/migrate.mjs ALTERs "max_bid_cents",
  // "walk_away_above_cents", "walk_away_condition", "partner_split") but were
  // never mirrored here. The worksheet route wrote them through
  // `.set(update as any)`, and the cast was the only thing stopping the type
  // checker from pointing out that Drizzle had no idea these columns existed.
  // Integer cents, per the money rule.
  maxBidCents: bigint("max_bid_cents", { mode: "number" }),
  walkAwayAboveCents: bigint("walk_away_above_cents", { mode: "number" }),
  walkAwayCondition: text("walk_away_condition"),
  partnerSplit: jsonb("partner_split").$type<Array<{ investorName: string; splitBps: number }>>(),
  // V-Tax-1 T3a (0297): the rights-stack decision record behind maxBidCents
  // (null = the max is the operator's bare number), and a pre-bid discard
  // with its recorded reason. Shapes in shared/tax/maxBid.ts.
  maxBidBasis: jsonb("max_bid_basis").$type<MaxBidRecord>(),
  discard: jsonb("discard").$type<DiscardRecord>(),

  sourceUrl: text("source_url"),
  certificateNumber: text("certificate_number"),

  latitude: numeric("latitude"),
  longitude: numeric("longitude"),

  notes: text("notes"),

  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  // Org-LEADING composite indexes. Added 2026-07-30 with the table's first
  // real insert path. `tax_sale_listings_org_source_idx` already existed in
  // migrate.mjs but was never declared here; these three are the query
  // patterns the worksheet, the import de-dupe check and the county summary
  // actually run.
  index("tax_sale_listings_org_auction_idx").on(table.organizationId, table.auctionId),
  index("tax_sale_listings_org_state_county_apn_idx").on(
    table.organizationId,
    table.state,
    table.county,
    table.apn,
  ),
  index("tax_sale_listings_org_status_idx").on(table.organizationId, table.status),
]);

// tax_sale_alerts was retired 2026-10-28 (V-Tax-1 T1, migration 0294): nothing
// read or wrote it. County watches are tax_county_watches (shared/schema/tax-v1.ts).

// county_redemption_rates was retired 2026-10-28 (V-Tax-1 T2a, migration 0295):
// nothing read or wrote it. Per-county procedure (with its redemption period,
// sourced and dated) is tax_procedure_objects (shared/schema/tax-v1.ts).

export const insertTaxSaleAuctionSchema = createInsertSchema(taxSaleAuctions).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertTaxSaleAuction = z.infer<typeof insertTaxSaleAuctionSchema>;
export type TaxSaleAuction = typeof taxSaleAuctions.$inferSelect;

export const insertTaxSaleListingSchema = createInsertSchema(taxSaleListings).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertTaxSaleListing = z.infer<typeof insertTaxSaleListingSchema>;
export type TaxSaleListing = typeof taxSaleListings.$inferSelect;

// ============================================
// PHASE 1: INTELLIGENCE AMPLIFICATION
// ============================================
// (Tables already defined above - reusing existing definitions)

// Market Indicators - Aggregated economic and real estate signals (DUPLICATE - ALREADY EXISTS)
// Using existing marketPredictions table definition from earlier in file
export const marketIndicatorsDuplicate = pgTable("market_indicators_temp", {
  id: serial("id").primaryKey(),
  
  indicatorDate: timestamp("indicator_date").notNull().defaultNow(),
  
  // Interest rates
  federalFundsRate: numeric("federal_funds_rate"),
  mortgageRate30Yr: numeric("mortgage_rate_30_yr"),
  
  // Economic
  gdpGrowthRate: numeric("gdp_growth_rate"),
  inflationRate: numeric("inflation_rate"),
  unemploymentRate: numeric("unemployment_rate"),
  
  // Real estate specific
  nationalHomePriceIndex: numeric("national_home_price_index"),
  landDemandIndex: numeric("land_demand_index"), // custom calculation
  
  // Sentiment
  consumerConfidenceIndex: numeric("consumer_confidence_index"),
  
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertMarketIndicatorSchema = createInsertSchema(marketIndicatorsDuplicate).omit({ id: true, createdAt: true });
export type InsertMarketIndicator = z.infer<typeof insertMarketIndicatorSchema>;
export type MarketIndicator = typeof marketIndicatorsDuplicate.$inferSelect;

// Price Trends - Historical price movements by property type and location
export const priceTrends = pgTable("price_trends", {
  id: serial("id").primaryKey(),
  
  // Location
  state: text("state").notNull(),
  county: text("county").notNull(),
  
  // Property characteristics
  propertyType: text("property_type").notNull(), // raw_land, recreational, agricultural, residential_lot, commercial
  acreageRange: text("acreage_range"), // 0-1, 1-5, 5-10, 10-40, 40+
  
  // Time period
  periodStart: timestamp("period_start").notNull(),
  periodEnd: timestamp("period_end").notNull(),
  
  // Pricing data
  avgPricePerAcre: numeric("avg_price_per_acre").notNull(),
  medianPricePerAcre: numeric("median_price_per_acre"),
  minPrice: numeric("min_price"),
  maxPrice: numeric("max_price"),
  
  // Volume
  transactionCount: integer("transaction_count").notNull(),
  totalAcresSold: numeric("total_acres_sold"),
  
  // Velocity
  avgDaysOnMarket: integer("avg_days_on_market"),
  
  // Comparison to previous period
  priceChange: numeric("price_change"), // percentage
  volumeChange: numeric("volume_change"), // percentage
  
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("price_trends_state_county_idx").on(table.state, table.county),
  index("price_trends_type_idx").on(table.propertyType),
  index("price_trends_period_idx").on(table.periodStart, table.periodEnd),
]);

export const insertPriceTrendSchema = createInsertSchema(priceTrends).omit({ id: true, createdAt: true });
export type InsertPriceTrend = z.infer<typeof insertPriceTrendSchema>;
export type PriceTrend = typeof priceTrends.$inferSelect;

// Scraped Deals - Opportunities found through automation
export const scrapedDeals = pgTable("scraped_deals", {
  id: serial("id").primaryKey(),
  
  // Source information
  sourceId: integer("source_id"), // references dealSources
  sourceType: text("source_type").notNull(), // tax_auction, foreclosure, probate, expired_listing, fsbo
  sourceUrl: text("source_url"),
  
  // Property details
  apn: text("apn"),
  address: text("address"),
  city: text("city"),
  county: text("county").notNull(),
  state: text("state").notNull(),
  zip: text("zip"),
  
  // Property characteristics
  sizeAcres: numeric("size_acres"),
  zoning: text("zoning"),
  
  // Pricing
  listPrice: numeric("list_price"),
  assessedValue: numeric("assessed_value"),
  taxesOwed: numeric("taxes_owed"),
  minimumBid: numeric("minimum_bid"),
  
  // Auction/sale details
  auctionDate: timestamp("auction_date"),
  auctionStatus: text("auction_status"), // upcoming, live, sold, unsold, cancelled
  
  // Owner information
  ownerName: text("owner_name"),
  ownerAddress: text("owner_address"),
  ownerType: text("owner_type"), // individual, corporate, estate, government
  
  // Distress signals
  distressScore: integer("distress_score"), // 0-100
  distressFactors: jsonb("distress_factors").$type<{
    taxDelinquent?: boolean;
    yearsDelinquent?: number;
    foreclosureStage?: string;
    probateStatus?: string;
    vacantLand?: boolean;
    absenteeOwner?: boolean;
    ownershipDuration?: number;
  }>(),
  
  // Processing status
  status: text("status").notNull().default("new"), // new, reviewed, contacted, added_to_crm, passed, archived
  convertedToLeadId: integer("converted_to_lead_id"),
  convertedToPropertyId: integer("converted_to_property_id"),
  
  // Scraping metadata
  scrapedAt: timestamp("scraped_at").notNull().defaultNow(),
  lastVerified: timestamp("last_verified"),
  
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("scraped_deals_state_county_idx").on(table.state, table.county),
  index("scraped_deals_status_idx").on(table.status),
  index("scraped_deals_auction_date_idx").on(table.auctionDate),
  index("scraped_deals_distress_idx").on(table.distressScore),
]);

export const insertScrapedDealSchema = createInsertSchema(scrapedDeals).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertScrapedDeal = z.infer<typeof insertScrapedDealSchema>;
export type ScrapedDeal = typeof scrapedDeals.$inferSelect;

// Deal Sources - Registry of county websites and data sources for scraping
export const dealSources = pgTable("deal_sources", {
  id: serial("id").primaryKey(),
  
  // Source identification
  name: text("name").notNull(),
  sourceType: text("source_type").notNull(), // county_website, auction_site, foreclosure_tracker, mls
  
  // Location
  state: text("state").notNull(),
  county: text("county"),
  
  // URL and scraping config
  baseUrl: text("base_url").notNull(),
  scrapingConfig: jsonb("scraping_config").$type<{
    scraperType: string; // puppeteer, api, rss
    selectors?: Record<string, string>;
    apiEndpoint?: string;
    apiKey?: string;
    updateFrequency?: string; // daily, weekly, realtime
    customHeaders?: Record<string, string>;
  }>(),
  
  // Status
  isActive: boolean("is_active").default(true),
  lastScraped: timestamp("last_scraped"),
  lastSuccessful: timestamp("last_successful"),
  consecutiveFailures: integer("consecutive_failures").default(0),
  
  // Performance
  avgDealsPerScrape: numeric("avg_deals_per_scrape"),
  totalDealsFound: integer("total_deals_found").default(0),
  conversionRate: numeric("conversion_rate"), // scraped deals to actual deals
  
  // Priority
  priority: integer("priority").default(50), // 0-100, higher = more important
  
  notes: text("notes"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("deal_sources_state_county_idx").on(table.state, table.county),
  index("deal_sources_active_idx").on(table.isActive),
]);

export const insertDealSourceSchema = createInsertSchema(dealSources).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertDealSource = z.infer<typeof insertDealSourceSchema>;
export type DealSource = typeof dealSources.$inferSelect;

// Auto-Bid Rules - User-defined parameters for automatic bidding
export const autoBidRules = pgTable("auto_bid_rules", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  name: text("name").notNull(),
  isActive: boolean("is_active").default(true),
  
  // Geographic filters
  states: jsonb("states").$type<string[]>(),
  counties: jsonb("counties").$type<string[]>(),
  
  // Property filters
  minAcres: numeric("min_acres"),
  maxAcres: numeric("max_acres"),
  propertyTypes: jsonb("property_types").$type<string[]>(),
  
  // Price parameters
  maxBidAmount: numeric("max_bid_amount").notNull(),
  bidStrategy: text("bid_strategy").notNull(), // percentage_of_value, fixed_amount, incremental
  bidPercentage: numeric("bid_percentage"), // if percentage_of_value
  incrementAmount: numeric("increment_amount"), // if incremental
  
  // Distress criteria
  minDistressScore: integer("min_distress_score"),
  requireTaxDelinquent: boolean("require_tax_delinquent").default(false),
  
  // Approval workflow
  requiresApproval: boolean("requires_approval").default(true),
  approvalThreshold: numeric("approval_threshold"), // bids above this require approval
  
  // Budget controls
  monthlyBudget: numeric("monthly_budget"),
  currentMonthSpent: numeric("current_month_spent").default("0"),
  
  // Stats
  bidsPlaced: integer("bids_placed").default(0),
  bidsWon: integer("bids_won").default(0),
  totalSpent: numeric("total_spent").default("0"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("auto_bid_rules_org_idx").on(table.organizationId),
  index("auto_bid_rules_active_idx").on(table.isActive),
]);

export const insertAutoBidRuleSchema = createInsertSchema(autoBidRules).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertAutoBidRule = z.infer<typeof insertAutoBidRuleSchema>;
export type AutoBidRule = typeof autoBidRules.$inferSelect;

// Deal Alerts - Notifications for matching deals
export const dealAlerts = pgTable("deal_alerts", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  scrapedDealId: integer("scraped_deal_id").references(() => scrapedDeals.id).notNull(),
  autoBidRuleId: integer("auto_bid_rule_id").references(() => autoBidRules.id),
  
  alertType: text("alert_type").notNull(), // match, bid_placed, bid_won, bid_lost, auction_soon
  priority: text("priority").notNull().default("medium"), // low, medium, high, urgent
  
  message: text("message").notNull(),
  actionRequired: boolean("action_required").default(false),
  actionUrl: text("action_url"),
  
  // Delivery
  sentAt: timestamp("sent_at"),
  readAt: timestamp("read_at"),
  dismissedAt: timestamp("dismissed_at"),
  
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("deal_alerts_org_idx").on(table.organizationId),
  index("deal_alerts_type_idx").on(table.alertType),
  index("deal_alerts_read_idx").on(table.readAt),
]);

export const insertDealAlertSchema = createInsertSchema(dealAlerts).omit({ id: true, createdAt: true });
export type InsertDealAlert = z.infer<typeof insertDealAlertSchema>;
export type DealAlert = typeof dealAlerts.$inferSelect;

// Negotiation Threads - Track negotiation conversations
export const negotiationThreads = pgTable("negotiation_threads", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  
  leadId: integer("lead_id").references(() => leads.id).notNull(),
  propertyId: integer("property_id").references(() => properties.id),
  dealId: integer("deal_id"),
  // Which strategy is driving this thread — enables per-strategy performance
  // rollups scoped to a single strategy (not all of an org's threads).
  strategyId: integer("strategy_id").references(() => negotiationStrategies.id),

  status: text("status").notNull().default("active"), // active, stalled, closed_won, closed_lost, archived
  
  // Current state
  currentOfferAmount: numeric("current_offer_amount"),
  targetPrice: numeric("target_price"),
  walkawayPrice: numeric("walkaway_price"),
  
  // Psychology profile
  sellerProfile: jsonb("seller_profile").$type<{
    communicationStyle?: string; // responsive, slow, aggressive, friendly
    motivationLevel?: string; // high, medium, low
    urgency?: string; // immediate, flexible, no_rush
    priceFlexibility?: string; // firm, somewhat_flexible, very_flexible
    keyMotivators?: string[]; // cash, speed, terms, family, tax
  }>(),
  
  // Sentiment analysis
  overallSentiment: text("overall_sentiment"), // positive, neutral, negative, frustrated
  sentimentTrend: text("sentiment_trend"), // improving, stable, declining
  
  // AI strategy
  currentStrategy: text("current_strategy"), // anchor_low, meet_middle, add_terms, wait_and_watch
  strategyConfidence: numeric("strategy_confidence"), // 0-1
  
  // Stats
  totalExchanges: integer("total_exchanges").default(0),
  avgResponseTimeHours: numeric("avg_response_time_hours"),
  daysInNegotiation: integer("days_in_negotiation"),
  
  startedAt: timestamp("started_at").notNull().defaultNow(),
  lastActivityAt: timestamp("last_activity_at").defaultNow(),
  closedAt: timestamp("closed_at"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("negotiation_threads_org_idx").on(table.organizationId),
  index("negotiation_threads_lead_idx").on(table.leadId),
  index("negotiation_threads_status_idx").on(table.status),
]);

export const insertNegotiationThreadSchema = createInsertSchema(negotiationThreads).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertNegotiationThread = z.infer<typeof insertNegotiationThreadSchema>;
export type NegotiationThread = typeof negotiationThreads.$inferSelect;

// Negotiation Moves - Individual offers and counter-offers
export const negotiationMoves = pgTable("negotiation_moves", {
  id: serial("id").primaryKey(),
  threadId: integer("thread_id").references(() => negotiationThreads.id).notNull(),
  
  moveNumber: integer("move_number").notNull(),
  moveType: text("move_type").notNull(), // initial_offer, counter_offer, acceptance, rejection, terms_change
  party: text("party").notNull(), // buyer, seller
  
  // Offer details
  offerAmount: numeric("offer_amount"),
  terms: text("terms"),
  reasoning: text("reasoning"), // AI's reasoning for this move
  
  // AI generation
  generatedByAI: boolean("generated_by_ai").default(false),
  aiModel: text("ai_model"),
  aiConfidence: numeric("ai_confidence"),
  alternativeStrategies: jsonb("alternative_strategies").$type<Array<{
    strategy: string;
    amount: number;
    reasoning: string;
    confidence: number;
  }>>(),
  
  // Response
  responseReceived: boolean("response_received").default(false),
  responseTime: integer("response_time"), // hours
  responseType: text("response_type"), // accepted, rejected, countered, no_response
  
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("negotiation_moves_thread_idx").on(table.threadId),
  index("negotiation_moves_party_idx").on(table.party),
]);

export const insertNegotiationMoveSchema = createInsertSchema(negotiationMoves).omit({ id: true, createdAt: true });
export type InsertNegotiationMove = z.infer<typeof insertNegotiationMoveSchema>;
export type NegotiationMove = typeof negotiationMoves.$inferSelect;

// Negotiation Outcomes - Learning data for AI improvement
export const negotiationOutcomes = pgTable("negotiation_outcomes", {
  id: serial("id").primaryKey(),
  // Tenant scope. Nullable for rows written before org-scoping landed; new
  // rows always carry it, and org-scoped reads filter on it (NULL rows are
  // never surfaced cross-org). Added 2026-06-15 with the negotiation
  // tenant-isolation fix.
  organizationId: integer("organization_id").references(() => organizations.id),
  threadId: integer("thread_id").references(() => negotiationThreads.id).notNull(),

  outcome: text("outcome").notNull(), // deal_closed, seller_walked, buyer_walked, stalled
  
  // Final terms
  finalPrice: numeric("final_price"),
  initialOffer: numeric("initial_offer"),
  targetPrice: numeric("target_price"),
  negotiationDiscount: numeric("negotiation_discount"), // percentage saved from initial ask
  
  // Performance metrics
  totalDays: integer("total_days"),
  totalMoves: integer("total_moves"),
  strategyUsed: text("strategy_used"),
  strategyEffectiveness: integer("strategy_effectiveness"), // 1-10
  
  // Learnings
  keyFactors: jsonb("key_factors").$type<string[]>(), // what made this succeed/fail
  lessonsLearned: text("lessons_learned"),
  
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("negotiation_outcomes_org_idx").on(table.organizationId, table.createdAt),
  index("negotiation_outcomes_outcome_idx").on(table.outcome),
]);

export const insertNegotiationOutcomeSchema = createInsertSchema(negotiationOutcomes).omit({ id: true, createdAt: true });
export type InsertNegotiationOutcome = z.infer<typeof insertNegotiationOutcomeSchema>;
export type NegotiationOutcome = typeof negotiationOutcomes.$inferSelect;

// Negotiation Strategies - A/B test variants
export const negotiationStrategies = pgTable("negotiation_strategies", {
  id: serial("id").primaryKey(),
  // Tenant scope — see negotiationOutcomes. Nullable for pre-existing rows;
  // org-scoped reads (getBestStrategy / updateStrategyPerformance) filter on it
  // so one tenant's strategy performance can never influence another's.
  organizationId: integer("organization_id").references(() => organizations.id),

  name: text("name").notNull(),
  description: text("description"),
  
  strategyType: text("strategy_type").notNull(), // anchor_low, anchor_high, meet_middle, terms_heavy, cash_heavy
  
  // Parameters
  initialOfferPercentage: numeric("initial_offer_percentage"), // % of target
  incrementStrategy: text("increment_strategy"), // fixed, percentage, adaptive
  maxMoves: integer("max_moves"),
  
  // Performance tracking
  timesUsed: integer("times_used").default(0),
  successRate: numeric("success_rate"),
  avgDiscount: numeric("avg_discount"), // avg % saved
  avgDaysToClose: numeric("avg_days_to_close"),
  
  isActive: boolean("is_active").default(true),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("negotiation_strategies_org_idx").on(table.organizationId, table.successRate),
]);

export const insertNegotiationStrategySchema = createInsertSchema(negotiationStrategies).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertNegotiationStrategy = z.infer<typeof insertNegotiationStrategySchema>;
export type NegotiationStrategy = typeof negotiationStrategies.$inferSelect;

// ============================================
// COUNTY MARKETS
// ============================================

export const countyMarkets = pgTable("county_markets", {
  id: serial("id").primaryKey(),
  state: text("state").notNull(),
  county: text("county").notNull(),
  medianPricePerAcre: text("median_price_per_acre"),
  recentSalesCount: integer("recent_sales_count"),
  avgDaysOnMarket: integer("avg_days_on_market"),
  priceChangePercent: text("price_change_percent"),
  investorDemandScore: integer("investor_demand_score"),
  // Provenance of the nightly county stats (migration 0322; meanings in
  // server/jobs/countyAssessorIngest.ts). stats_status is "measured" |
  // "insufficient_data" | "no_source"; sample_size is how many arm's-length
  // sales the median was taken over.
  salesLast90Days: integer("sales_last_90_days"),
  sampleSize: integer("sample_size"),
  statsStatus: text("stats_status"),
  statsSource: text("stats_source"),
  lastUpdated: timestamp("last_updated"),
});
export type CountyMarket = typeof countyMarkets.$inferSelect;

// ============================================
// TERRITORIES
// ============================================

export const territories = pgTable("territories", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull(),
  name: text("name").notNull(),
  description: text("description"),
  stateCode: text("state_code").notNull(),
  counties: jsonb("counties").default([]),
  assignedUserId: integer("assigned_user_id"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});
export type Territory = typeof territories.$inferSelect;

// `sessions` table dropped 2026-08-01 by explicit founder ruling: auth is
// Clerk JWT, no session-store package exists in the dependency tree
// (requireClerkMFA.ts documents express-session is deliberately NOT
// installed), and the table never had a reader or writer.

// ============================================
// DAILY DEAL FEED (Section 1)
// ============================================

export interface DealOpportunity {
  id: string; // deterministic hash of apn+county+state
  parcel: {
    apn: string;
    address: string | null;
    county: string;
    state: string;
    /** null when the parcel record carries no usable acreage. */
    acreage: number | null;
    lat: number;
    lng: number;
  };
  scores: {
    // null = the scorer did not answer for this parcel. NOT a neutral
    // midpoint: these were seeded 50 / 575 and a failed scorer left the seed
    // in place, so an unscored parcel was indistinguishable from a genuinely
    // average one — on a surface that RANKS parcels and prints dollar offers
    // beside them. `countyOpportunity` had no scorer wired at all and was the
    // constant 50 for 20% of every composite.
    landCredit: number | null; // 300-850
    landCreditGrade: string | null;
    radarScore: number | null; // 0-100
    ownerMotivation: number | null; // 0-100
    countyOpportunity: number | null; // 0-100
    composite: number | null; // weighted blend over the pillars that scored — the sort key
    /** Which pillars backed `composite`, and how much of the model's weight. */
    basis: {
      scoredPillars: string[];
      missingPillars: string[];
      weightCoverage: number; // 0-1
    };
  };
  signals: {
    motivation: string[]; // "tax delinquent", "out of state", "owned 20+ years"
    environmental: string[]; // "no flood risk", "mapped road nearby (access not verified)"
    market: string[]; // "county values rising 8% YoY"
    risks: string[]; // "wetlands adjacent", "no road access"
  };
  financials: {
    // null throughout when the inputs are not on file. `estimatedValue` used
    // to fall back to `medianSalePerAcre * (acreage || 5)`, so a parcel of
    // unknown size was valued as five acres and three dollar offer amounts
    // were derived from that.
    estimatedValue: number | null;
    suggestedOffer: {
      aggressive: number | null;
      market: number | null;
      generous: number | null;
    };
    cashFlipProfit: {
      aggressive: number | null;
      market: number | null;
      generous: number | null;
    };
    sellerFinanceYield: number | null;
  };
  enrichment: {
    floodZone: string;
    elevation: number | null;
    roadAccess: string;
    terrain: string;
    soil: string;
    nearestTown: string | null;
    nearestTownDistance: number | null;
  };
  matchReason: string; // "Matches your Hudspeth County pattern"
}

export const dailyDealFeed = pgTable("daily_deal_feed", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  opportunities: jsonb("opportunities").$type<DealOpportunity[]>().notNull(),
  generatedAt: timestamp("generated_at").defaultNow().notNull(),
  viewedAt: timestamp("viewed_at"),
  archivedAt: timestamp("archived_at"),
}, (t) => [
  index("ddf_org_generated_idx").on(t.organizationId, t.generatedAt),
]);
export type DailyDealFeed = typeof dailyDealFeed.$inferSelect;

export const dealFeedInteractions = pgTable("deal_feed_interactions", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  opportunityId: text("opportunity_id").notNull(),
  action: text("action").notNull(), // "interested" | "pass" | "offer_sent" | "deal_created"
  metadata: jsonb("metadata"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => [
  index("dfi_org_opportunity_idx").on(t.organizationId, t.opportunityId),
  index("dfi_org_created_idx").on(t.organizationId, t.createdAt),
]);
export type DealFeedInteraction = typeof dealFeedInteractions.$inferSelect;
