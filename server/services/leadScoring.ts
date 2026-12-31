/**
 * Lead Scoring Service - Betty-style lead scoring for real estate professionals
 * 
 * Uses public data enrichment and configurable weights to score leads
 * based on likelihood to sell at a discount.
 * 
 * Score range: -400 to +400 (similar to Betty)
 * Recommendations:
 *   >= 100: "mail" - High priority target
 *   0 to 99: "maybe" - Consider with budget
 *   < 0: "skip" - Low probability
 */

import { db } from "../db";
import { 
  leads, 
  leadScoringProfiles, 
  leadScoreHistory, 
  leadConversions,
  properties,
  campaigns,
  leadActivities,
  type Lead,
  type LeadScoringProfile,
  type LeadScoreHistory
} from "@shared/schema";
import { eq, and, desc, gte, sql, count } from "drizzle-orm";
import { DataSourceBroker } from "./data-source-broker";
import { logger } from "../utils/logger";

import { ENGAGED_LEAD_STATUSES } from "@shared/lifecycle/pipeline-status";
import { clock } from "../utils/clock";
import { countyAttributeFacts } from "./countyParcelAttributes";
import { coerceSaleDate } from "./data-cache/observation-log";
import { isDelinquentStatus } from "./parcel-biography";
import { tellTeamOfBigLeads, type ScoredLead } from "./leads/bigLeadAlert";
interface ScoreFactorResult {
  value: number | boolean | string;
  score: number;
  weight: number;
  explanation: string;
  rawData?: Record<string, unknown>;
}

interface ScoringResult {
  leadId: number;
  score: number;
  normalizedScore: number;
  recommendation: "mail" | "maybe" | "skip";
  factors: Record<string, ScoreFactorResult>;
  enrichmentData: EnrichmentData;
  scoredAt: Date;
  /** The score out of 100 this run replaced and the one it saved, for the team's message. */
  saved: ScoredLead;
}

/**
 * What each lookup returned, kept verbatim: it is written to
 * `lead_score_history.enrichment_data` exactly as received. The factors never
 * read these payloads directly — they read the typed facts `factsOf` picks
 * out of them, so what a factor can see is declared in one place.
 *
 * `enrichLead` sets only `parcelData` and `floodData`. Nothing sets
 * `taxData` or `marketData` today; they are read when present so a future
 * source plugs in without touching the factors.
 */
interface EnrichmentData {
  parcelData?: unknown;
  floodData?: unknown;
  taxData?: unknown;
  marketData?: unknown;
}

/**
 * The parcel facts the factors read, by the names they read them under.
 *
 * Picked from the TOP LEVEL of the parcel payload, which is where the factors
 * have always looked, and — for the `county_gis` envelope that the
 * `parcel_data` lookup in `enrichLead` actually returns,
 * `{ parcelData: <the county's raw attributes>, source, lastUpdated }` — from
 * the county attributes inside it, read by the same names every parcel lookup
 * reads (`countyAttributeFacts`). Only three facts have a county reading:
 * size (`ACRES`), the last sale date, and a tax status that reads delinquent
 * (see `countyFactsOf`). The rest stay absent on a county row, and each
 * factor says "unknown" for a missing fact rather than reporting a check
 * that never ran. (Founder ruling batch C, 2026-12-16, #1417 D2.)
 */
interface ParcelFacts {
  lastSaleDate?: string | number;
  taxDelinquent?: boolean;
  propertyState?: string;
  state?: string;
  mailingDifferent?: boolean;
  acres?: number;
  sizeAcres?: number;
  blmAdjacent?: boolean;
  publicLandAdjacent?: boolean;
  wildfireRisk?: string;
  disasterCount10yr?: number;
  femaDeclarations?: number;
  endangeredSpecies?: boolean;
  lienCount?: number;
  hasStructure?: boolean;
  improvementValue?: number;
  daysOnMarket?: number;
  priceReduced?: boolean;
  absorptionRate?: number;
  forestPercent?: number;
  developedPercent?: number;
  nccpiScore?: number;
}

/** A flood reading (`floodZoneFromNfhl`), by the names the flood factor reads. */
interface FloodFacts {
  zone?: string;
  floodZone?: string;
  riskLevel?: string;
  endangeredSpecies?: boolean;
}

interface TaxFacts {
  delinquent?: boolean;
  delinquentAmount?: number;
  lienCount?: number;
}

interface MarketFacts {
  daysOnMarket?: number;
  priceReduced?: boolean;
  monthsOfSupply?: number;
}

interface EnrichmentFacts {
  parcel: ParcelFacts;
  flood: FloodFacts;
  tax: TaxFacts;
  market: MarketFacts;
}

function fieldsOf(payload: unknown): Record<string, unknown> {
  return payload !== null && typeof payload === "object" && !Array.isArray(payload)
    ? (payload as Record<string, unknown>)
    : {};
}
function textFact(v: unknown): string | undefined {
  return typeof v === "string" && v !== "" ? v : undefined;
}
function numberFact(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}
function flagFact(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

/** The facts a county row gives the parcel factors. */
interface CountyParcelFacts {
  acres?: number;
  lastSaleDate?: string;
  taxDelinquent?: true;
}

/**
 * The parcel facts inside a `county_gis` envelope, or none when the payload
 * is not one. The envelope is recognised by its shape: a `source` string and
 * a `parcelData` object of raw county attributes.
 *
 * - `acres`: the county's `ACRES`, when it is a positive finite number. A
 *   string, zero or negative value is absent, as everywhere else here.
 * - `lastSaleDate`: the first sale/deed date field, when `coerceSaleDate`
 *   reads it as a plausible date (1900 to a year ahead). It accepts ArcGIS
 *   epoch-ms numbers and dated strings. Anything else is absent.
 * - `taxDelinquent`: TRUE only when the tax status reads delinquent
 *   (`isDelinquentStatus`) and carries no negation ("NOT DELINQUENT",
 *   "NON-DELINQUENT"). Nothing here ever reads FALSE: a county status such as
 *   "CURRENT" or "Y"/"N" is not a reading this code can make, so the factor
 *   keeps saying "unknown" rather than "No tax delinquency detected".
 */
function countyFactsOf(payload: unknown): CountyParcelFacts {
  const envelope = fieldsOf(payload);
  const attrs = envelope.parcelData;
  if (typeof envelope.source !== "string" || attrs === null || typeof attrs !== "object" || Array.isArray(attrs)) {
    return {};
  }
  const county = countyAttributeFacts(attrs as Record<string, unknown>);
  const acres = numberFact(county.acres);
  const sale = coerceSaleDate(county.lastSaleDate);
  const status = county.taxStatus;
  const delinquent =
    status !== undefined && isDelinquentStatus(status) && !/\b(?:no|not|non)\b/i.test(status);
  return {
    acres: acres !== undefined && acres > 0 ? acres : undefined,
    lastSaleDate: sale ? sale.toISOString() : undefined,
    taxDelinquent: delinquent ? true : undefined,
  };
}

/** The typed facts each factor may read. A field of the wrong type is absent. */
function factsOf(enrichment: EnrichmentData): EnrichmentFacts {
  const p = fieldsOf(enrichment.parcelData);
  const county = countyFactsOf(enrichment.parcelData);
  const f = fieldsOf(enrichment.floodData);
  const t = fieldsOf(enrichment.taxData);
  const m = fieldsOf(enrichment.marketData);
  return {
    parcel: {
      lastSaleDate: textFact(p.lastSaleDate) ?? numberFact(p.lastSaleDate) ?? county.lastSaleDate,
      taxDelinquent: flagFact(p.taxDelinquent) ?? county.taxDelinquent,
      propertyState: textFact(p.propertyState),
      state: textFact(p.state),
      mailingDifferent: flagFact(p.mailingDifferent),
      acres: numberFact(p.acres) ?? county.acres,
      sizeAcres: numberFact(p.sizeAcres),
      blmAdjacent: flagFact(p.blmAdjacent),
      publicLandAdjacent: flagFact(p.publicLandAdjacent),
      wildfireRisk: textFact(p.wildfireRisk),
      disasterCount10yr: numberFact(p.disasterCount10yr),
      femaDeclarations: numberFact(p.femaDeclarations),
      endangeredSpecies: flagFact(p.endangeredSpecies),
      lienCount: numberFact(p.lienCount),
      hasStructure: flagFact(p.hasStructure),
      improvementValue: numberFact(p.improvementValue),
      daysOnMarket: numberFact(p.daysOnMarket),
      priceReduced: flagFact(p.priceReduced),
      absorptionRate: numberFact(p.absorptionRate),
      forestPercent: numberFact(p.forestPercent),
      developedPercent: numberFact(p.developedPercent),
      nccpiScore: numberFact(p.nccpiScore),
    },
    flood: {
      zone: textFact(f.zone),
      floodZone: textFact(f.floodZone),
      riskLevel: textFact(f.riskLevel),
      endangeredSpecies: flagFact(f.endangeredSpecies),
    },
    tax: {
      delinquent: flagFact(t.delinquent),
      delinquentAmount: numberFact(t.delinquentAmount),
      lienCount: numberFact(t.lienCount),
    },
    market: {
      daysOnMarket: numberFact(m.daysOnMarket),
      priceReduced: flagFact(m.priceReduced),
      monthsOfSupply: numberFact(m.monthsOfSupply),
    },
  };
}

/** One stored factor row: its value and score, plus its raw data spread in. */
type StoredFactor = { value: ScoreFactorResult["value"]; score: number } & Record<string, unknown>;

const dataSourceBroker = new DataSourceBroker();

export class LeadScoringService {
  
  async getOrCreateDefaultProfile(organizationId: number): Promise<LeadScoringProfile> {
    const existing = await db.select().from(leadScoringProfiles)
      .where(and(
        eq(leadScoringProfiles.organizationId, organizationId),
        eq(leadScoringProfiles.isActive, true)
      ))
      .limit(1);
    
    if (existing.length > 0) {
      return existing[0];
    }
    
    const [profile] = await db.insert(leadScoringProfiles)
      .values({
        organizationId,
        name: "Default",
        isActive: true,
      })
      .returning();
    
    return profile;
  }

  async scoreLead(leadId: number, organizationId: number, triggerSource: string = "manual"): Promise<ScoringResult> {
    const [lead] = await db.select().from(leads)
      .where(and(
        eq(leads.id, leadId),
        eq(leads.organizationId, organizationId)
      ));
    
    if (!lead) {
      throw new Error(`Lead ${leadId} not found`);
    }
    
    const profile = await this.getOrCreateDefaultProfile(organizationId);
    const enrichmentData = await this.enrichLead(lead);
    const factors = await this.calculateFactors(lead, profile, enrichmentData);
    
    let totalScore = 0;
    for (const factor of Object.values(factors)) {
      totalScore += factor.score;
    }
    
    const normalizedScore = Math.max(-400, Math.min(400, Math.round(totalScore)));
    
    let recommendation: "mail" | "maybe" | "skip";
    if (normalizedScore >= 100) {
      recommendation = "mail";
    } else if (normalizedScore >= 0) {
      recommendation = "maybe";
    } else {
      recommendation = "skip";
    }
    
    const previousHistory = await db.select().from(leadScoreHistory)
      .where(eq(leadScoreHistory.leadId, leadId))
      .orderBy(desc(leadScoreHistory.scoredAt))
      .limit(1);
    
    const previousScore = previousHistory.length > 0 ? previousHistory[0].score : null;
    
    await db.insert(leadScoreHistory).values({
      leadId,
      organizationId,
      profileId: profile.id,
      score: normalizedScore,
      previousScore,
      factors: {
        ...this.formatFactorsForStorage(factors),
        totalRawScore: totalScore,
        normalizedScore,
        recommendation,
      },
      enrichmentData: {
        ...enrichmentData,
        lastEnriched: clock.now().toISOString(),
      },
      triggerSource,
    });
    
    const outOf100 = Math.round((normalizedScore + 400) / 8);
    await db.update(leads)
      .set({
        score: outOf100,
        lastScoreAt: clock.now(),
        nurturingStage: recommendation === "mail" ? "hot" : recommendation === "maybe" ? "warm" : "cold",
      })
      .where(and(eq(leads.id, leadId), eq(leads.organizationId, organizationId)));
    
    return {
      leadId,
      score: normalizedScore,
      normalizedScore,
      recommendation,
      factors,
      enrichmentData,
      scoredAt: clock.now(),
      saved: { lead, before: lead.score ?? null, after: outOf100 },
    };
  }

  async batchScoreLeads(
    leadIds: number[], 
    organizationId: number, 
    triggerSource: string = "batch"
  ): Promise<ScoringResult[]> {
    const results: ScoringResult[] = [];
    
    for (const leadId of leadIds) {
      try {
        const result = await this.scoreLead(leadId, organizationId, triggerSource);
        results.push(result);
      } catch (error: unknown) {
        logger.error(`[LeadScoring] Failed to score lead ${leadId}`, error);
      }
    }
    
    void tellTeamOfBigLeads(organizationId, results.map((r) => r.saved));
    return results;
  }

  private async enrichLead(lead: Lead): Promise<EnrichmentData> {
    const enrichmentData: EnrichmentData = {};
    
    if (lead.address && lead.state) {
      const coords = await this.geocodeAddress(lead.address, lead.city, lead.state, lead.zip);
      
      if (coords) {
        try {
          const parcelResult = await dataSourceBroker.lookup("parcel_data", {
            latitude: coords.lat,
            longitude: coords.lng,
            state: lead.state,
            address: lead.address,
          });
          if (parcelResult.success) {
            enrichmentData.parcelData = parcelResult.data;
          }
        } catch (e) {
          logger.info("[LeadScoring] Parcel lookup failed", { metadata: { detail: e } });
        }
        
        try {
          const floodResult = await dataSourceBroker.lookup("flood_zone", {
            latitude: coords.lat,
            longitude: coords.lng,
            state: lead.state,
          });
          if (floodResult.success) {
            enrichmentData.floodData = floodResult.data;
          }
        } catch (e) {
          logger.info("[LeadScoring] Flood lookup failed", { metadata: { detail: e } });
        }
      }
    }
    
    return enrichmentData;
  }

  private async geocodeAddress(
    address: string | null,
    city: string | null,
    state: string | null,
    zip: string | null
  ): Promise<{ lat: number; lng: number } | null> {
    if (!address || !state) return null;

    const parts = [address, city, state, zip].filter(Boolean);
    const query = encodeURIComponent(parts.join(', '));

    try {
      const response = await fetch(
        `https://nominatim.openstreetmap.org/search?q=${query}&format=json&limit=1&countrycodes=us`,
        {
          headers: {
            'User-Agent': 'AcreOS/1.0 (land-investing-platform)',
            'Accept-Language': 'en'
          }
        }
      );

      if (!response.ok) return null;

      const results = await response.json();
      if (!results || results.length === 0) return null;

      const { lat, lon } = results[0];
      return { lat: parseFloat(lat), lng: parseFloat(lon) };
    } catch (error) {
      logger.warn('[LeadScoring] Geocoding failed', { metadata: { detail: error } });
      return null;
    }
  }

  private async calculateFactors(
    lead: Lead,
    profile: LeadScoringProfile,
    enrichment: EnrichmentData
  ): Promise<Record<string, ScoreFactorResult>> {
    const factors: Record<string, ScoreFactorResult> = {};

    // Original signals
    factors.ownershipDuration = await this.calcOwnershipDuration(lead, enrichment, profile.ownershipDurationWeight || 15);
    factors.taxDelinquency = await this.calcTaxDelinquency(lead, enrichment, profile.taxDelinquencyWeight || 20);
    factors.absenteeOwner = await this.calcAbsenteeOwner(lead, enrichment, profile.absenteeOwnerWeight || 15);
    factors.propertySize = await this.calcPropertySize(lead, enrichment, profile.propertySizeWeight || 10);
    factors.corporateOwner = await this.calcCorporateOwner(lead, profile.corporateOwnerWeight || 10);
    factors.outOfState = await this.calcOutOfState(lead, enrichment, profile.outOfStateWeight || 15);
    factors.inheritanceIndicator = await this.calcInheritanceIndicator(lead, profile.inheritanceIndicatorWeight || 15);
    factors.floodZone = await this.calcFloodZone(enrichment, profile.floodZoneWeight || 10);
    factors.responseRecency = await this.calcResponseRecency(lead, profile.responseRecencyWeight || 25);
    factors.emailEngagement = await this.calcEmailEngagement(lead, profile.emailEngagementWeight || 15);
    factors.campaignTouches = await this.calcCampaignTouches(lead, profile.campaignTouchesWeight || 10);
    factors.priorResponseHistory = await this.calcPriorResponseHistory(lead, profile);

    return factors;
  }

  // ============================================
  // EPIC C: 15 NEW ACRESCORE PRO SIGNALS
  // ============================================

  private async calcDistanceOwnerToProperty(lead: Lead, enrichmentData: EnrichmentData): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    const ownerState = lead.state;
    const propState = enrichment.parcel.propertyState || enrichment.parcel.state;
    const isDifferentState = ownerState && propState && ownerState.toUpperCase() !== propState.toUpperCase();
    const score = isDifferentState ? 150 : 0;
    return { value: isDifferentState ? ">100 miles (different state)" : "local", score, weight: 150, explanation: isDifferentState ? "Owner in different state from property — strong absentee signal (+150)" : "Owner is local", rawData: { ownerState, propState } };
  }

  // calcOwnerAgeSignal deleted 2026-09-28 (DEFECT-0178): zero callers, and
  // owner age is not a lead-score factor. See protectedTraitsNeverScore.test.ts.

  private async calcBLMAdjacency(enrichmentData: EnrichmentData): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    const adjacent = enrichment.parcel.blmAdjacent || enrichment.parcel.publicLandAdjacent || false;
    const score = adjacent ? 75 : 0;
    return { value: adjacent, score, weight: 75, explanation: adjacent ? "Adjacent to BLM/National Forest — recreational premium (+75)" : "No public land adjacency detected", rawData: { adjacent } };
  }

  private async calcWildfireRiskPenalty(enrichmentData: EnrichmentData): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    const risk = enrichment.parcel.wildfireRisk || "unknown";
    const score = risk === "very_high" ? -50 : risk === "high" ? -25 : 0;
    return { value: risk, score, weight: 50, explanation: score < 0 ? `High wildfire risk (${risk}) — buyer pool and insurability reduced (${score})` : "Low/acceptable wildfire risk", rawData: { risk } };
  }

  private async calcDisasterHistoryPenalty(lead: Lead, enrichmentData: EnrichmentData): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    const disasters = enrichment.parcel.disasterCount10yr || enrichment.parcel.femaDeclarations || 0;
    const score = disasters > 5 ? -75 : disasters > 3 ? -40 : 0;
    return { value: disasters, score, weight: 75, explanation: disasters > 5 ? `${disasters} FEMA disaster declarations in 10yr — high risk county (-75)` : disasters > 0 ? `${disasters} disaster declarations — moderate risk` : "No significant disaster history", rawData: { disasters } };
  }

  private async calcEndangeredSpeciesPenalty(enrichmentData: EnrichmentData): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    const hasSpecies = enrichment.parcel.endangeredSpecies || enrichment.flood.endangeredSpecies || false;
    const score = hasSpecies ? -100 : 0;
    return { value: hasSpecies, score, weight: 100, explanation: hasSpecies ? "Endangered species present — development severely limited (-100)" : "No listed endangered species detected", rawData: { hasSpecies } };
  }

  private async calcMultipleLiens(lead: Lead, enrichmentData: EnrichmentData): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    const lienCount = enrichment.parcel.lienCount || enrichment.tax.lienCount || 0;
    const score = lienCount >= 2 ? 100 : lienCount === 1 ? 50 : 0;
    return { value: lienCount, score, weight: 100, explanation: lienCount >= 2 ? `${lienCount} liens on property — motivated seller signal (+100)` : lienCount === 1 ? "1 lien — some motivation (+50)" : "No liens detected", rawData: { lienCount } };
  }

  private async calcNoStructure(lead: Lead, enrichmentData: EnrichmentData): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    const hasStructure = enrichment.parcel.hasStructure || (enrichment.parcel.improvementValue ?? 0) > 0 || false;
    const score = !hasStructure ? 50 : 0;
    return { value: !hasStructure, score, weight: 50, explanation: !hasStructure ? "No structure on parcel — raw land, ideal for land investing model (+50)" : "Structure present — not raw land", rawData: { hasStructure } };
  }

  private async calcDaysOnMarket(lead: Lead, enrichmentData: EnrichmentData): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    const dom = enrichment.market.daysOnMarket || enrichment.parcel.daysOnMarket || 0;
    const score = dom > 180 ? 100 : dom > 90 ? 50 : 0;
    return { value: dom, score, weight: 100, explanation: dom > 180 ? `Listed ${dom} days — stale listing, motivated seller (+100)` : dom > 90 ? `Listed ${dom} days — aging listing (+50)` : dom > 0 ? `Listed ${dom} days` : "DOM unknown", rawData: { dom } };
  }

  private async calcPriceReduction(lead: Lead, enrichmentData: EnrichmentData): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    const hasPriceReduction = enrichment.market.priceReduced || enrichment.parcel.priceReduced || false;
    const score = hasPriceReduction ? 75 : 0;
    return { value: hasPriceReduction, score, weight: 75, explanation: hasPriceReduction ? "Price reduced — seller is motivated, willing to negotiate (+75)" : "No price reduction history", rawData: { hasPriceReduction } };
  }

  private async calcCountyAbsorption(lead: Lead, enrichmentData: EnrichmentData): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    const absorptionMonths = enrichment.market.monthsOfSupply || enrichment.parcel.absorptionRate || 0;
    const score = absorptionMonths < 3 && absorptionMonths > 0 ? 50 : 0;
    return { value: absorptionMonths, score, weight: 50, explanation: absorptionMonths < 3 && absorptionMonths > 0 ? `County absorption rate ${absorptionMonths} months — fast-moving market (+50)` : `County absorption: ${absorptionMonths} months`, rawData: { absorptionMonths } };
  }

  private async calcOutOfStateTaxDelinquentCombo(lead: Lead, enrichmentData: EnrichmentData): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    const ownerState = lead.state;
    const propState = enrichment.parcel.propertyState;
    const isOutOfState = Boolean(ownerState && propState && ownerState.toUpperCase() !== propState.toUpperCase());
    const isDelinquent = enrichment.tax.delinquent || enrichment.parcel.taxDelinquent || false;
    const score = isOutOfState && isDelinquent ? 200 : 0;
    return { value: isOutOfState && isDelinquent, score, weight: 200, explanation: isOutOfState && isDelinquent ? "COMBO: Out-of-state + tax delinquent — carries the most points in this score (+200)" : "Out-of-state + tax delinquent combo not present", rawData: { isOutOfState, isDelinquent } };
  }

  private async calcForestLandCover(enrichmentData: EnrichmentData): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    const forestPct = enrichment.parcel.forestPercent || 0;
    const score = forestPct > 80 ? 50 : forestPct > 60 ? 25 : 0;
    return { value: forestPct, score, weight: 50, explanation: forestPct > 80 ? `${forestPct}% forest cover — high recreational premium (+50)` : forestPct > 60 ? `${forestPct}% forest cover — recreational signal (+25)` : `${forestPct}% forest cover`, rawData: { forestPct } };
  }

  private async calcLowDevelopmentEncroachment(enrichmentData: EnrichmentData): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    const devPct = enrichment.parcel.developedPercent || 0;
    const score = devPct < 5 && devPct >= 0 ? 25 : 0;
    return { value: devPct, score, weight: 25, explanation: devPct < 5 ? `Only ${devPct}% developed land nearby — pristine rural character (+25)` : `${devPct}% developed nearby — some encroachment`, rawData: { devPct } };
  }

  private async calcSoilNccpi(enrichmentData: EnrichmentData): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    const nccpi = enrichment.parcel.nccpiScore || 0;
    const score = nccpi > 0.6 ? 100 : nccpi > 0.4 ? 50 : 0;
    return { value: nccpi, score, weight: 100, explanation: nccpi > 0.6 ? `NCCPI soil score ${nccpi.toFixed(2)} — prime agricultural productivity (+100)` : nccpi > 0 ? `NCCPI soil score ${nccpi.toFixed(2)}` : "NCCPI soil score unavailable", rawData: { nccpi } };
  }

  private async calcOwnershipDuration(lead: Lead, enrichmentData: EnrichmentData, weight: number): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    let yearsOwned = 0;
    let scoreMultiplier = 0;
    
    if (enrichment.parcel.lastSaleDate) {
      const lastSale = new Date(enrichment.parcel.lastSaleDate);
      const now = clock.now();
      yearsOwned = (now.getTime() - lastSale.getTime()) / (365.25 * 24 * 60 * 60 * 1000);
      
      if (yearsOwned >= 15) scoreMultiplier = 1.0;
      else if (yearsOwned >= 10) scoreMultiplier = 0.8;
      else if (yearsOwned >= 7) scoreMultiplier = 0.6;
      else if (yearsOwned >= 5) scoreMultiplier = 0.4;
      else if (yearsOwned >= 3) scoreMultiplier = 0.2;
      else scoreMultiplier = 0;
    }
    
    return {
      value: yearsOwned,
      score: Math.round(weight * scoreMultiplier * 4),
      weight,
      explanation: yearsOwned > 0 
        ? `Property owned for ${Math.round(yearsOwned)} years` 
        : "Ownership duration unknown",
      rawData: { yearsOwned },
    };
  }

  private async calcTaxDelinquency(lead: Lead, enrichmentData: EnrichmentData, weight: number): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    const isDelinquent = enrichment.tax.delinquent === true || 
                         enrichment.parcel.taxDelinquent === true;
    const delinquentAmount = enrichment.tax.delinquentAmount || 0;
    // Known only when a record actually answered the question. Saying "no
    // delinquency detected" when no tax record was read claims a check that
    // never ran (the score is 0 either way).
    const statusKnown = enrichment.tax.delinquent !== undefined || enrichment.parcel.taxDelinquent !== undefined;
    
    let scoreMultiplier = 0;
    if (isDelinquent) {
      scoreMultiplier = 1.0;
    }
    
    return {
      value: isDelinquent,
      score: Math.round(weight * scoreMultiplier * 4),
      weight,
      explanation: isDelinquent 
        ? `Tax delinquent${delinquentAmount ? ` ($${delinquentAmount})` : ""}` 
        : statusKnown
          ? "No tax delinquency detected"
          : "Tax delinquency unknown — no tax record was available",
      rawData: { isDelinquent, delinquentAmount },
    };
  }

  private async calcAbsenteeOwner(lead: Lead, enrichmentData: EnrichmentData, weight: number): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    let isAbsentee = false;
    
    if (lead.state && enrichment.parcel.propertyState) {
      if (lead.state.toUpperCase() !== enrichment.parcel.propertyState.toUpperCase()) {
        isAbsentee = true;
      }
    }
    
    if (enrichment.parcel.mailingDifferent) {
      isAbsentee = true;
    }

    // "Owner appears local" is a finding only when something was compared:
    // both states known, or the parcel record says whether the mailing address
    // differs.
    const residenceKnown =
      (Boolean(lead.state) && enrichment.parcel.propertyState !== undefined) ||
      enrichment.parcel.mailingDifferent !== undefined;
    
    return {
      value: isAbsentee,
      score: isAbsentee ? Math.round(weight * 4) : 0,
      weight,
      explanation: isAbsentee
        ? "Absentee owner detected"
        : residenceKnown
          ? "Owner appears local"
          : "Absentee status unknown — no parcel owner record was available",
      rawData: { isAbsentee },
    };
  }

  private async calcPropertySize(lead: Lead, enrichmentData: EnrichmentData, weight: number): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    const acres = enrichment.parcel.acres || enrichment.parcel.sizeAcres || 0;
    
    let scoreMultiplier = 0;
    if (acres >= 40) scoreMultiplier = 0.6;
    else if (acres >= 20) scoreMultiplier = 0.8;
    else if (acres >= 5) scoreMultiplier = 1.0;
    else if (acres >= 1) scoreMultiplier = 0.7;
    else if (acres > 0) scoreMultiplier = 0.4;
    
    return {
      value: acres,
      score: Math.round(weight * scoreMultiplier * 4),
      weight,
      explanation: acres > 0 ? `Property is ${acres.toFixed(2)} acres` : "Property size unknown",
      rawData: { acres },
    };
  }

  private async calcCorporateOwner(lead: Lead, weight: number): Promise<ScoreFactorResult> {
    const ownerName = `${lead.firstName} ${lead.lastName}`.toLowerCase();
    const corporateIndicators = ["llc", "inc", "corp", "trust", "estate", "ltd", "lp", "partnership"];
    
    const isCorporate = corporateIndicators.some(ind => ownerName.includes(ind));
    
    let entityType = "individual";
    if (ownerName.includes("llc")) entityType = "LLC";
    else if (ownerName.includes("trust")) entityType = "Trust";
    else if (ownerName.includes("estate")) entityType = "Estate";
    else if (ownerName.includes("inc") || ownerName.includes("corp")) entityType = "Corporation";
    
    return {
      value: isCorporate,
      score: isCorporate ? Math.round(weight * 3) : 0,
      weight,
      explanation: isCorporate ? `${entityType} ownership detected` : "Individual owner",
      rawData: { isCorporate, entityType },
    };
  }

  private async calcOutOfState(lead: Lead, enrichmentData: EnrichmentData, weight: number): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    let isOutOfState = false;
    let ownerState = lead.state;
    let propertyState = enrichment.parcel.propertyState;
    
    if (lead.state && propertyState && lead.state.toUpperCase() !== propertyState.toUpperCase()) {
      isOutOfState = true;
    }
    
    return {
      value: isOutOfState,
      score: isOutOfState ? Math.round(weight * 4) : 0,
      weight,
      explanation: isOutOfState 
        ? `Owner in ${ownerState}, property in ${propertyState}` 
        : ownerState && propertyState
          ? "Owner in same state as property"
          : "Owner or property state unknown — states not compared",
      rawData: { isOutOfState, ownerState, propertyState },
    };
  }

  private async calcInheritanceIndicator(lead: Lead, weight: number): Promise<ScoreFactorResult> {
    const ownerName = `${lead.firstName} ${lead.lastName}`.toLowerCase();
    const inheritanceIndicators = ["estate of", "heir", "trust", "successor", "deceased", "personal rep"];
    
    const hasIndicator = inheritanceIndicators.some(ind => ownerName.includes(ind));
    let indicator = "";
    if (hasIndicator) {
      indicator = inheritanceIndicators.find(ind => ownerName.includes(ind)) || "";
    }
    
    return {
      value: hasIndicator,
      score: hasIndicator ? Math.round(weight * 4) : 0,
      weight,
      explanation: hasIndicator ? `Inheritance indicator: "${indicator}"` : "No inheritance indicators",
      rawData: { hasIndicator, indicator },
    };
  }

  private async calcFloodZone(enrichmentData: EnrichmentData, weight: number): Promise<ScoreFactorResult> {
    const enrichment = factsOf(enrichmentData);
    const floodZone = enrichment.flood.zone || enrichment.flood.floodZone || "unknown";
    // Read the reading's risk level. The zone label is "Zone AE", so the old
    // `startsWith("A")` test never matched and no parcel ever scored as high
    // flood risk; an unmapped point (no zone) is unknown, not minimal.
    const risk = typeof enrichment.flood.riskLevel === "string" ? enrichment.flood.riskLevel : null;
    const bare = String(floodZone).toUpperCase().replace(/^ZONE\s+/, "");
    const isHighRisk = risk ? risk === "high" : /^(A|V)(E|H|O|R|99|\d{1,2})?$/.test(bare);
    const isMinimal = risk ? risk === "low" : bare === "X" || String(floodZone).toLowerCase() === "minimal";

    let scoreMultiplier = 0;
    if (isHighRisk) {
      scoreMultiplier = -0.5;
    } else if (isMinimal) {
      scoreMultiplier = 0.3;
    }
    
    return {
      value: floodZone,
      score: Math.round(weight * scoreMultiplier * 4),
      weight,
      explanation: isHighRisk 
        ? `High flood risk zone: ${floodZone}` 
        : floodZone !== "unknown" 
          ? `Flood zone: ${floodZone}` 
          : "Flood zone unknown",
      rawData: { floodZone, isHighRisk },
    };
  }

  private async calcResponseRecency(lead: Lead, weight: number): Promise<ScoreFactorResult> {
    let daysSinceResponse = -1;
    let scoreMultiplier = 0;
    
    if (lead.responses && lead.responses > 0 && lead.lastContactedAt) {
      const lastContact = new Date(lead.lastContactedAt);
      const now = clock.now();
      daysSinceResponse = Math.floor((now.getTime() - lastContact.getTime()) / (24 * 60 * 60 * 1000));
      
      if (daysSinceResponse <= 7) scoreMultiplier = 1.0;
      else if (daysSinceResponse <= 14) scoreMultiplier = 0.8;
      else if (daysSinceResponse <= 30) scoreMultiplier = 0.6;
      else if (daysSinceResponse <= 60) scoreMultiplier = 0.3;
      else scoreMultiplier = 0.1;
    } else if ((lead.responses || 0) === 0) {
      scoreMultiplier = 0;
    }
    
    return {
      value: daysSinceResponse,
      score: Math.round(weight * scoreMultiplier * 4),
      weight,
      explanation: daysSinceResponse >= 0 
        ? `Last response ${daysSinceResponse} days ago` 
        : "No responses yet",
      rawData: { daysSinceResponse, responses: lead.responses },
    };
  }

  private async calcEmailEngagement(lead: Lead, weight: number): Promise<ScoreFactorResult> {
    const opens = lead.emailOpens || 0;
    const clicks = lead.emailClicks || 0;
    
    let scoreMultiplier = 0;
    if (clicks > 0) {
      scoreMultiplier = 1.0;
    } else if (opens >= 3) {
      scoreMultiplier = 0.7;
    } else if (opens >= 1) {
      scoreMultiplier = 0.4;
    }
    
    return {
      value: opens + clicks,
      score: Math.round(weight * scoreMultiplier * 4),
      weight,
      explanation: clicks > 0 
        ? `${clicks} email clicks, ${opens} opens` 
        : opens > 0 
          ? `${opens} email opens` 
          : "No email engagement",
      rawData: { opens, clicks },
    };
  }

  private async calcCampaignTouches(lead: Lead, weight: number): Promise<ScoreFactorResult> {
    const [touchCount] = await db.select({ count: count() })
      .from(leadActivities)
      .where(and(
        eq(leadActivities.leadId, lead.id),
        sql`${leadActivities.type} IN ('email_sent', 'sms_sent', 'mail_sent', 'call_made')`
      ));
    
    const touches = touchCount?.count || 0;
    
    let scoreMultiplier = 0;
    if (touches >= 5) scoreMultiplier = 0.3;
    else if (touches >= 3) scoreMultiplier = 0.5;
    else if (touches >= 1) scoreMultiplier = 0.2;
    
    return {
      value: touches,
      score: Math.round(weight * scoreMultiplier * 4),
      weight,
      explanation: touches > 0 ? `${touches} campaign touches` : "No campaign touches yet",
      rawData: { touches },
    };
  }

  private async calcPriorResponseHistory(lead: Lead, profile: LeadScoringProfile): Promise<ScoreFactorResult> {
    // If lead has been contacted 3+ times without responding, reduce score
    // If lead has responded previously, boost score significantly
    const touches = Number(lead.responses || 0);
    // WAS `"responding" || "hot" || "contacted"`. Neither `responding` nor
    // `hot` is a lead status, so this reduced to `contacted` — which means
    // WE reached out, not that they replied. `responded`, `negotiating` and
    // `accepted` — the actual evidence of a prior response — never counted.
    const hasResponse = (ENGAGED_LEAD_STATUSES as readonly string[]).includes(lead.status ?? "");
    const isUnresponsive = touches >= 3 && !hasResponse;

    let scoreMultiplier = 0.5; // neutral
    let explanation = "No prior response history";

    if (hasResponse) {
      scoreMultiplier = 1.0;
      explanation = "Lead has previously responded — high likelihood of engagement";
    } else if (isUnresponsive && touches >= 5) {
      scoreMultiplier = 0.0;
      explanation = `Lead has been contacted ${touches}× without response — suppress from campaigns`;
    } else if (isUnresponsive && touches >= 3) {
      scoreMultiplier = 0.2;
      explanation = `Lead contacted ${touches}× without response — low priority`;
    }

    const weight = 20; // significant weight
    return {
      value: hasResponse ? "responded" : `${touches} touches, no response`,
      score: weight * scoreMultiplier * 4,
      weight,
      explanation,
    };
  }

  private formatFactorsForStorage(factors: Record<string, ScoreFactorResult>): Record<string, StoredFactor> {
    const formatted: Record<string, StoredFactor> = {};
    for (const [key, factor] of Object.entries(factors)) {
      formatted[key] = {
        value: factor.value,
        score: factor.score,
        ...factor.rawData,
      };
    }
    return formatted;
  }

  /**
   * Scoped: `leadId` descends from a URL parameter, and
   * `lead_score_history.organization_id` is NOT NULL. Matching on the lead id
   * alone returned any tenant's lead scores and recommendations to any
   * authenticated caller — the route even bound `const org = req.organization`
   * and never used it, which is precisely why the tenancy lint's textual
   * org-context test was satisfied.
   */
  async getScoreHistory(organizationId: number, leadId: number, limit: number = 10): Promise<LeadScoreHistory[]> {
    return db.select().from(leadScoreHistory)
      .where(and(
        eq(leadScoreHistory.leadId, leadId),
        eq(leadScoreHistory.organizationId, organizationId),
      ))
      .orderBy(desc(leadScoreHistory.scoredAt))
      .limit(limit);
  }

  async recordConversion(
    leadId: number, 
    organizationId: number, 
    conversionType: string,
    metadata?: {
      campaignId?: number;
      campaignType?: string;
      touchNumber?: number;
      dealValue?: number;
      profitMargin?: number;
    }
  ): Promise<void> {
    // OWN THE LEAD FIRST. `POST /api/leads/:id/conversion` passes
    // `Number(req.params.id)` straight in behind isAuthenticated + getOrCreateOrg
    // with no ownership check of its own, so without this a caller could name
    // any lead id: the two reads below returned another tenant's score history
    // and first-touch timestamp, and the INSERT then filed a `leadConversions`
    // row under the CALLER's org carrying the foreign lead's id and the foreign
    // org's `scoreAtConversion` — a cross-tenant read and a poisoned write in
    // one call. (The other caller, routes-deals.ts, is safe: its `sellerId`
    // comes from `storage.getProperty(org.id, …)`. Scoping here rather than at
    // that route is what makes the guarantee hold for both.)
    const [ownedLead] = await db.select({ id: leads.id })
      .from(leads)
      .where(and(eq(leads.id, leadId), eq(leads.organizationId, organizationId)))
      .limit(1);
    if (!ownedLead) return;

    const [latestScore] = await db.select().from(leadScoreHistory)
      .where(and(
        eq(leadScoreHistory.leadId, leadId),
        eq(leadScoreHistory.organizationId, organizationId),
      ))
      .orderBy(desc(leadScoreHistory.scoredAt))
      .limit(1);
    
    const [activities] = await db.select({ 
      firstTouch: sql`MIN(${leadActivities.createdAt})` 
    })
      .from(leadActivities)
      .where(and(
        eq(leadActivities.leadId, leadId),
        eq(leadActivities.organizationId, organizationId),
      ));
    
    let daysFromFirstTouch = null;
    if (activities?.firstTouch) {
      const firstTouchDate = new Date(activities.firstTouch as string);
      const now = clock.now();
      daysFromFirstTouch = Math.floor((now.getTime() - firstTouchDate.getTime()) / (24 * 60 * 60 * 1000));
    }
    
    let daysFromScore = null;
    if (latestScore?.scoredAt) {
      const scoreDate = new Date(latestScore.scoredAt);
      const now = clock.now();
      daysFromScore = Math.floor((now.getTime() - scoreDate.getTime()) / (24 * 60 * 60 * 1000));
    }
    
    await db.insert(leadConversions).values({
      leadId,
      organizationId,
      conversionType,
      scoreAtConversion: latestScore?.score,
      campaignId: metadata?.campaignId,
      campaignType: metadata?.campaignType,
      touchNumber: metadata?.touchNumber,
      daysFromFirstTouch,
      daysFromScore,
      dealValue: metadata?.dealValue,
      profitMargin: metadata?.profitMargin,
    });
  }

  async getScoringStats(organizationId: number): Promise<{
    totalScored: number;
    avgScore: number;
    scoreDistribution: Record<string, number>;
    conversionRate: number;
    topFactors: { factor: string; avgContribution: number }[];
  }> {
    const [stats] = await db.select({
      totalScored: count(),
      avgScore: sql<number>`AVG(${leadScoreHistory.score})`,
    })
      .from(leadScoreHistory)
      .where(eq(leadScoreHistory.organizationId, organizationId));
    
    const [mailCount] = await db.select({ count: count() })
      .from(leadScoreHistory)
      .where(and(
        eq(leadScoreHistory.organizationId, organizationId),
        gte(leadScoreHistory.score, 100)
      ));
    
    const [maybeCount] = await db.select({ count: count() })
      .from(leadScoreHistory)
      .where(and(
        eq(leadScoreHistory.organizationId, organizationId),
        gte(leadScoreHistory.score, 0),
        sql`${leadScoreHistory.score} < 100`
      ));
    
    const [skipCount] = await db.select({ count: count() })
      .from(leadScoreHistory)
      .where(and(
        eq(leadScoreHistory.organizationId, organizationId),
        sql`${leadScoreHistory.score} < 0`
      ));
    
    const [conversionStats] = await db.select({
      total: count(),
    })
      .from(leadConversions)
      .where(eq(leadConversions.organizationId, organizationId));
    
    return {
      totalScored: stats?.totalScored || 0,
      avgScore: Math.round(stats?.avgScore || 0),
      scoreDistribution: {
        mail: mailCount?.count || 0,
        maybe: maybeCount?.count || 0,
        skip: skipCount?.count || 0,
      },
      conversionRate: stats?.totalScored 
        ? Math.round(((conversionStats?.total || 0) / stats.totalScored) * 100) 
        : 0,
      topFactors: [],
    };
  }
}

export const leadScoringService = new LeadScoringService();
