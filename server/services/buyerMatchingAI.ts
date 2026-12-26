import { db } from "../db";
import { offerabilityRefusal } from "./listability";
import {
  buyerProfiles,
  buyerPropertyMatches,
  properties,
  leads,
  agentEvents,
  paxMemory,
  type BuyerProfile,
  type InsertBuyerProfile,
  type BuyerPropertyMatch,
  type InsertBuyerPropertyMatch,
  type Property,
  type Lead,
} from "@shared/schema";
import { eq, and, desc, inArray, isNull } from "drizzle-orm";
import { getOpenAIClient } from "../utils/openaiClient";
import { logger } from "../utils/logger";
// Audit Wave 1 (residential_wholesaler beta→core): tpl_buyer_match_found never
// ran because nothing emitted buyer.match_created. Fire it ONLY on the
// fresh-insert branch below (never on the update-existing branch, or a re-run
// re-fires) — see services/buyerEvents.ts.
import { emitBuyerMatchCreated } from "./buyerEvents";
import { unattendedOfferRefusal } from "./wholesale/offerCompliance";
import { clock } from "../utils/clock";

import { meteredChatCompletion } from "./aiSpendGuard";
import { heldPropertyIds, taxHoldRefusal } from "./tax/landExit";
// The refusals live in a db-free module so the route can match them by class
// (census slice 42). A refused request: land the org does not hold
// (DEFECT-0177), land under a tax hold, or a lead that is not the org's own
// (DEFECT-0179) — routes answer 400. A property the org does not have — 404.
import { BuyerMatchPropertyNotFoundError, BuyerMatchRefusal } from "./buyerMatchRefusal";
type ProfileType = "individual" | "investor" | "developer" | "builder";
type MatchStatus = "pending" | "presented" | "interested" | "not_interested" | "purchased";

interface BuyerPreferences {
  minAcreage?: number;
  maxAcreage?: number;
  minPrice?: number;
  maxPrice?: number;
  states?: string[];
  counties?: string[];
  zoningTypes?: string[];
  useTypes?: string[];
  roadAccess?: string[];
  utilities?: string[];
  terrainTypes?: string[];
  waterFeatures?: boolean;
}

interface FinancialInfo {
  budget?: number;
  preApproved?: boolean;
  preApprovalAmount?: number;
  financingType?: string;
  downPaymentCapacity?: number;
  monthlyPaymentCapacity?: number;
  creditScoreRange?: string;
}

interface BuyerIntent {
  purchaseTimeline?: string;
  primaryUse?: string;
  investmentGoal?: string;
  urgency?: number;
  previousPurchases?: number;
}

interface CreateBuyerProfileParams {
  leadId?: number;
  profileType: ProfileType;
  // Optional in fact since the creation route existed: its flat request
  // schema carries none of these, so callers may supply any subset (the
  // route translates its flat fields into the first two — W-DEF-2).
  preferences?: BuyerPreferences;
  financialInfo?: FinancialInfo;
  intent?: BuyerIntent;
}

interface MatchFactors {
  priceMatch: number;
  sizeMatch: number;
  locationMatch: number;
  zoningMatch: number;
  featureMatch: number;
  financingMatch: number;
}

interface PropertyMatchResult {
  propertyId: number;
  matchScore: number;
  matchFactors: MatchFactors;
  matchReasons: string[];
  potentialConcerns: string[];
}

interface BuyerPoolAnalysis {
  totalActiveBuyers: number;
  averageBudget: number;
  medianBudget: number;
  profileTypeDistribution: Record<ProfileType, number>;
  popularStates: Array<{ state: string; count: number }>;
  popularZoningTypes: Array<{ zoning: string; count: number }>;
  financingTypeDistribution: Record<string, number>;
  averageUrgency: number;
  timelineDistribution: Record<string, number>;
  aiInsights?: string;
}


export class BuyerMatchingAIService {

  async createBuyerProfile(
    organizationId: number,
    params: CreateBuyerProfileParams
  ): Promise<BuyerProfile> {
    const { leadId, profileType, preferences, financialInfo, intent } = params;
    // The lead must be this org's own (DEFECT-0179): a foreign leadId named
    // and emailed another tenant's contact through every join downstream.
    if (leadId != null) {
      const [own] = await db
        .select({ id: leads.id })
        .from(leads)
        .where(and(eq(leads.id, leadId), eq(leads.organizationId, organizationId)))
        .limit(1);
      if (!own) throw new BuyerMatchRefusal("That lead is not in this organization.");
    }

    const profile: InsertBuyerProfile = {
      organizationId,
      leadId: leadId ?? null,
      profileType,
      preferences,
      financialInfo,
      intent,
      isActive: true,
    };

    const [inserted] = await db.insert(buyerProfiles)
      .values(profile)
      .returning();

    await this.logEvent(organizationId, "buyer_profile_created", {
      profileId: inserted.id,
      leadId,
      profileType,
    }, "buyer_profile", inserted.id);

    return inserted;
  }

  async updateBuyerProfile(
    organizationId: number,
    profileId: number,
    updates: Partial<{
      profileType: ProfileType;
      preferences: BuyerPreferences;
      financialInfo: FinancialInfo;
      intent: BuyerIntent;
      isActive: boolean;
      qualificationScore: number;
      matchConfidence: number;
    }>
  ): Promise<BuyerProfile> {
    const [updated] = await db.update(buyerProfiles)
      .set({
        ...updates,
        updatedAt: clock.now(),
      })
      .where(and(eq(buyerProfiles.id, profileId), eq(buyerProfiles.organizationId, organizationId)))
      .returning();

    if (!updated) {
      throw new Error(`Buyer profile ${profileId} not found`);
    }

    await this.logEvent(updated.organizationId, "buyer_profile_updated", {
      profileId,
      updatedFields: Object.keys(updates),
    }, "buyer_profile", profileId);

    return updated;
  }

  /**
   * Resolve the real buyer contact for a match from buyer_profiles.leadId →
   * leads. Returns all-null when the profile has no linked lead (or the lead is
   * gone, or the lead is not this org's) — never a fabricated recipient/name.
   * Feeds the buyer.match_created payload (tpl_buyer_match_found's
   * {{buyerEmail}}/{{buyerName}}/{{buyerFirstName}}).
   *
   * TENANCY — the org predicate belongs on THIS query, not upstream.
   * `buyer_profiles.leadId` is caller-supplied at profile-creation time
   * (POST /api/ai/buyer-matching/profile validates it as `z.number().optional()`
   * and createBuyerProfile stores it verbatim) and is never ownership-checked.
   * So an org-scoped fetch of the PROFILE does not scope the LEAD it points at:
   * an org-A profile carrying an org-B leadId used to resolve that org-B lead's
   * email and name straight into the buyer.match_created payload. The caller's
   * organizationId is therefore required and pinned in the where clause; a
   * foreign leadId now resolves to no row, i.e. all-null, by construction.
   */
  private async resolveBuyerContact(
    organizationId: number,
    buyerProfile: BuyerProfile | undefined
  ): Promise<{ buyerEmail: string | null; buyerName: string | null; buyerFirstName: string | null }> {
    const empty = { buyerEmail: null, buyerName: null, buyerFirstName: null };
    if (!buyerProfile?.leadId) return empty;
    try {
      const [lead] = await db.select().from(leads).where(and(
        eq(leads.id, buyerProfile.leadId),
        eq(leads.organizationId, organizationId)
      ));
      if (!lead) return empty;
      const fullName = `${lead.firstName ?? ""} ${lead.lastName ?? ""}`.trim();
      return {
        buyerEmail: lead.email ?? null,
        buyerName: fullName || null,
        buyerFirstName: lead.firstName ?? null,
      };
    } catch {
      return empty; // contact resolution is best-effort; never fail the match write
    }
  }

  async matchBuyerToProperties(
    organizationId: number,
    buyerProfileId: number
  ): Promise<BuyerPropertyMatch[]> {
    const [buyerProfile] = await db.select().from(buyerProfiles)
      .where(and(
        eq(buyerProfiles.id, buyerProfileId),
        eq(buyerProfiles.organizationId, organizationId)
      ));

    if (!buyerProfile) {
      throw new Error(`Buyer profile ${buyerProfileId} not found`);
    }

    // The one offerability rule (DEFECT-0177): the same statuses a listing,
    // a syndication and a blast accept — not a second inline list.
    const held = await heldPropertyIds(organizationId); // V-Tax-1 T4b: tax-held land is not offered
    const availableProperties = (
      await db.select().from(properties).where(eq(properties.organizationId, organizationId))
    ).filter((p) => !offerabilityRefusal(p.status) && !held.has(p.id));

    const matchResults: PropertyMatchResult[] = [];

    // Score every candidate: an existing match that no longer fits is
    // re-scored, not left at its old score (DEFECT-0177).
    for (const property of availableProperties) {
      const { score, factors, reasons, concerns } = this.calculateMatchScore(buyerProfile, property);
      matchResults.push({
        propertyId: property.id,
        matchScore: score,
        matchFactors: factors,
        matchReasons: reasons,
        potentialConcerns: concerns,
      });
    }

    matchResults.sort((a, b) => b.matchScore - a.matchScore);

    // Resolve the buyer contact once (the buyer is fixed for this matcher) and
    // index the loaded properties for the fresh-insert emit below.
    const buyerContact = await this.resolveBuyerContact(organizationId, buyerProfile);
    const propertiesById = new Map(availableProperties.map((p) => [p.id, p]));

    const createdMatches: BuyerPropertyMatch[] = [];
    const existingRows = await db.select().from(buyerPropertyMatches)
      .where(and(
        eq(buyerPropertyMatches.organizationId, organizationId),
        eq(buyerPropertyMatches.buyerProfileId, buyerProfileId)
      ));
    const existingByProperty = new Map(existingRows.map((r) => [r.propertyId, r]));

    for (const result of matchResults) {
      const existing = existingByProperty.get(result.propertyId);

      if (existing) {
        const [updated] = await db.update(buyerPropertyMatches)
          .set({
            matchScore: result.matchScore,
            matchFactors: result.matchFactors,
            matchReasons: result.matchReasons,
            potentialConcerns: result.potentialConcerns,
            updatedAt: clock.now(),
          })
          .where(and(eq(buyerPropertyMatches.id, existing.id), eq(buyerPropertyMatches.organizationId, organizationId)))
          .returning();
        if (result.matchScore >= 40) createdMatches.push(updated);
      } else if (result.matchScore >= 40) {
        const match: InsertBuyerPropertyMatch = {
          organizationId,
          buyerProfileId,
          propertyId: result.propertyId,
          matchScore: result.matchScore,
          matchFactors: result.matchFactors,
          matchReasons: result.matchReasons,
          potentialConcerns: result.potentialConcerns,
          status: "pending",
        };

        const [inserted] = await db.insert(buyerPropertyMatches)
          .values(match)
          .returning();
        createdMatches.push(inserted);
        // Fresh-insert branch ONLY: a genuinely NEW match fires
        // buyer.match_created. The update-existing branch above deliberately
        // does not, so a re-run of the matcher never re-fires.
        const matchedProperty = propertiesById.get(result.propertyId);
        // Assignment compliance (Leg 3): the event emails the buyer, so it is an
        // outward offer. Nobody is present to acknowledge a warn, so a property
        // under contract in a block OR warn state is matched (internal) but not
        // announced.
        if (matchedProperty && !(await unattendedOfferRefusal(matchedProperty))) {
          emitBuyerMatchCreated(inserted, {
            propertyAddress: matchedProperty.address ?? null,
            ...buyerContact,
          });
        }
      }
    }

    await this.logEvent(organizationId, "buyer_matched_to_properties", {
      buyerProfileId,
      matchCount: createdMatches.length,
      topMatchScore: createdMatches[0]?.matchScore ?? 0,
    }, "buyer_profile", buyerProfileId);

    return createdMatches;
  }

  async matchPropertyToBuyers(
    organizationId: number,
    propertyId: number
  ): Promise<BuyerPropertyMatch[]> {
    const [property] = await db.select().from(properties)
      .where(and(
        eq(properties.id, propertyId),
        eq(properties.organizationId, organizationId)
      ));

    if (!property) {
      throw new BuyerMatchPropertyNotFoundError(propertyId);
    }
    // A match offers the property to a buyer, and a fresh match emails them
    // (tpl_buyer_match_found). Sold, prospect or offer-stage land is not
    // offerable (DEFECT-0177), so it is refused before anything is written.
    const notOfferable = offerabilityRefusal(property.status);
    if (notOfferable) throw new BuyerMatchRefusal(notOfferable);
    // V-Tax-1 T4b: nor land still held by a tax position (not yet marketable in AcreOS).
    const taxHold = await taxHoldRefusal(organizationId, property.id, "Matching buyers to this property");
    if (taxHold) throw new BuyerMatchRefusal(taxHold.message);

    const activeBuyers = await db.select().from(buyerProfiles)
      .where(and(
        eq(buyerProfiles.organizationId, organizationId),
        eq(buyerProfiles.isActive, true)
      ));

    const matchResults: Array<{
      buyerProfileId: number;
      matchScore: number;
      matchFactors: MatchFactors;
      matchReasons: string[];
      potentialConcerns: string[];
    }> = [];

    // Every active buyer is scored, not only the ones that clear 40: an
    // existing match row whose buyer no longer fits must be RE-scored, or its
    // old high score keeps it in the blast audience (DEFECT-0177). Only a
    // NEW match needs the threshold.
    for (const buyer of activeBuyers) {
      const { score, factors, reasons, concerns } = this.calculateMatchScore(buyer, property);
      matchResults.push({
        buyerProfileId: buyer.id,
        matchScore: score,
        matchFactors: factors,
        matchReasons: reasons,
        potentialConcerns: concerns,
      });
    }

    matchResults.sort((a, b) => b.matchScore - a.matchScore);

    // Index the loaded buyer profiles so the fresh-insert emit below can resolve
    // each matched buyer's contact (buyer_profiles.leadId → leads).
    const buyersById = new Map(activeBuyers.map((b) => [b.id, b]));

    const createdMatches: BuyerPropertyMatch[] = [];
    const existingRows = await db.select().from(buyerPropertyMatches)
      .where(and(
        eq(buyerPropertyMatches.organizationId, organizationId),
        eq(buyerPropertyMatches.propertyId, propertyId)
      ));
    const existingByBuyer = new Map(existingRows.map((r) => [r.buyerProfileId, r]));

    for (const result of matchResults) {
      const existing = existingByBuyer.get(result.buyerProfileId);

      if (existing) {
        const [updated] = await db.update(buyerPropertyMatches)
          .set({
            matchScore: result.matchScore,
            matchFactors: result.matchFactors,
            matchReasons: result.matchReasons,
            potentialConcerns: result.potentialConcerns,
            updatedAt: clock.now(),
          })
          .where(and(eq(buyerPropertyMatches.id, existing.id), eq(buyerPropertyMatches.organizationId, organizationId)))
          .returning();
        if (result.matchScore >= 40) createdMatches.push(updated);
      } else if (result.matchScore >= 40) {
        const match: InsertBuyerPropertyMatch = {
          organizationId,
          buyerProfileId: result.buyerProfileId,
          propertyId,
          matchScore: result.matchScore,
          matchFactors: result.matchFactors,
          matchReasons: result.matchReasons,
          potentialConcerns: result.potentialConcerns,
          status: "pending",
        };

        const [inserted] = await db.insert(buyerPropertyMatches)
          .values(match)
          .returning();
        createdMatches.push(inserted);
        // Fresh-insert branch ONLY: a genuinely NEW match fires
        // buyer.match_created. The update-existing branch above deliberately
        // does not, so a re-run of the matcher never re-fires.
        const matchedBuyer = buyersById.get(result.buyerProfileId);
        const contact = await this.resolveBuyerContact(organizationId, matchedBuyer);
        // Assignment compliance (Leg 3): see the buyer-side branch above.
        if (!(await unattendedOfferRefusal(property))) {
          emitBuyerMatchCreated(inserted, {
            propertyAddress: property.address ?? null,
            ...contact,
          });
        }
      }
    }

    await this.logEvent(organizationId, "property_matched_to_buyers", {
      propertyId,
      matchCount: createdMatches.length,
      topMatchScore: createdMatches[0]?.matchScore ?? 0,
    }, "property", propertyId);

    return createdMatches;
  }

  calculateMatchScore(
    buyerProfile: BuyerProfile,
    property: Property
  ): { score: number; factors: MatchFactors; reasons: string[]; concerns: string[] } {
    const preferences = buyerProfile.preferences as BuyerPreferences | null;
    const financialInfo = buyerProfile.financialInfo as FinancialInfo | null;
    const reasons: string[] = [];
    const concerns: string[] = [];

    const priceMatch = this.calculatePriceMatch(property, preferences, financialInfo, reasons, concerns);
    const sizeMatch = this.calculateSizeMatch(property, preferences, reasons, concerns);
    const locationMatch = this.calculateLocationMatch(property, preferences, reasons, concerns);
    const zoningMatch = this.calculateZoningMatch(property, preferences, reasons, concerns);
    const featureMatch = this.calculateFeatureMatch(property, preferences, reasons, concerns);
    const financingMatch = this.calculateFinancingMatch(property, financialInfo, reasons, concerns);

    const factors: MatchFactors = {
      priceMatch,
      sizeMatch,
      locationMatch,
      zoningMatch,
      featureMatch,
      financingMatch,
    };

    const weights = {
      priceMatch: 0.25,
      sizeMatch: 0.15,
      locationMatch: 0.20,
      zoningMatch: 0.15,
      featureMatch: 0.10,
      financingMatch: 0.15,
    };

    const score = Math.round(
      priceMatch * weights.priceMatch +
      sizeMatch * weights.sizeMatch +
      locationMatch * weights.locationMatch +
      zoningMatch * weights.zoningMatch +
      featureMatch * weights.featureMatch +
      financingMatch * weights.financingMatch
    );

    return { score, factors, reasons, concerns };
  }

  private calculatePriceMatch(
    property: Property,
    preferences: BuyerPreferences | null,
    financialInfo: FinancialInfo | null,
    reasons: string[],
    concerns: string[]
  ): number {
    const propertyPrice = property.listPrice 
      ? parseFloat(property.listPrice) 
      : property.marketValue 
        ? parseFloat(property.marketValue)
        : null;

    if (!propertyPrice) {
      concerns.push("Property price not available");
      return 50;
    }

    let maxBudget = financialInfo?.budget ?? preferences?.maxPrice ?? null;
    let minBudget = preferences?.minPrice ?? 0;

    if (!maxBudget) {
      return 60;
    }

    if (propertyPrice < minBudget) {
      concerns.push("Property price below buyer's minimum");
      return 40;
    }

    if (propertyPrice > maxBudget) {
      const overBudgetPercent = ((propertyPrice - maxBudget) / maxBudget) * 100;
      if (overBudgetPercent > 20) {
        concerns.push(`Property is ${overBudgetPercent.toFixed(0)}% over budget`);
        return 20;
      }
      concerns.push(`Property slightly over budget by ${overBudgetPercent.toFixed(0)}%`);
      return 60 - overBudgetPercent * 2;
    }

    const budgetUtilization = propertyPrice / maxBudget;
    // The budget is what the buyer told us; the price may be an estimate
    // when there is no list price (DEFECT-0177: say which).
    const priceWord = property.listPrice ? "Asking price" : "Estimated value (no asking price set)";
    if (budgetUtilization >= 0.7 && budgetUtilization <= 0.95) {
      reasons.push(`${priceWord} fits the buyer's stated budget`);
      return 100;
    } else if (budgetUtilization < 0.5) {
      reasons.push(`${priceWord} is well under the buyer's stated budget`);
      return 85;
    }

    reasons.push(`${priceWord} is within the buyer's stated budget`);
    return 90;
  }

  private calculateSizeMatch(
    property: Property,
    preferences: BuyerPreferences | null,
    reasons: string[],
    concerns: string[]
  ): number {
    const propertyAcres = property.sizeAcres ? parseFloat(property.sizeAcres) : null;

    if (!propertyAcres) {
      concerns.push("Property size not available");
      return 50;
    }

    const minAcres = preferences?.minAcreage ?? 0;
    const maxAcres = preferences?.maxAcreage ?? Infinity;

    if (propertyAcres < minAcres) {
      const underPercent = ((minAcres - propertyAcres) / minAcres) * 100;
      concerns.push(`Property is ${underPercent.toFixed(0)}% smaller than preferred`);
      return Math.max(20, 70 - underPercent);
    }

    if (maxAcres !== Infinity && propertyAcres > maxAcres) {
      const overPercent = ((propertyAcres - maxAcres) / maxAcres) * 100;
      if (overPercent > 50) {
        concerns.push(`Property is ${overPercent.toFixed(0)}% larger than preferred`);
        return 30;
      }
      concerns.push(`Property slightly larger than preferred`);
      return 70 - overPercent * 0.5;
    }

    reasons.push(`Property size (${propertyAcres.toFixed(2)} acres) matches preferences`);
    return 100;
  }

  private calculateLocationMatch(
    property: Property,
    preferences: BuyerPreferences | null,
    reasons: string[],
    concerns: string[]
  ): number {
    if (!preferences) return 60;

    const preferredStates = preferences.states ?? [];
    const preferredCounties = preferences.counties ?? [];

    if (preferredStates.length === 0 && preferredCounties.length === 0) {
      return 70;
    }

    let stateMatch = false;
    let countyMatch = false;

    if (preferredStates.length > 0) {
      stateMatch = preferredStates.some(
        s => s.toLowerCase() === property.state?.toLowerCase()
      );
    }

    // County names repeat across states (many have a
    // Washington County), so a county counts only in a state the buyer named. A buy box with
    // counties and no states is matched by name alone, as it was written.
    if (preferredCounties.length > 0 && (preferredStates.length === 0 || stateMatch)) {
      countyMatch = preferredCounties.some(
        c => c.toLowerCase() === property.county?.toLowerCase()
      );
    }

    if (countyMatch) {
      reasons.push(`Property in preferred county: ${property.county}`);
      return 100;
    }

    if (stateMatch) {
      reasons.push(`Property in preferred state: ${property.state}`);
      return 85;
    }

    concerns.push(`Property not in buyer's preferred locations`);
    return 30;
  }

  private calculateZoningMatch(
    property: Property,
    preferences: BuyerPreferences | null,
    reasons: string[],
    concerns: string[]
  ): number {
    if (!preferences) return 60;

    const preferredZoning = preferences.zoningTypes ?? [];
    const preferredUses = preferences.useTypes ?? [];

    if (preferredZoning.length === 0 && preferredUses.length === 0) {
      return 70;
    }

    const propertyZoning = property.zoning?.toLowerCase() ?? "";

    if (preferredZoning.length > 0 && propertyZoning) {
      const zoningMatch = preferredZoning.some(
        z => propertyZoning.includes(z.toLowerCase())
      );
      if (zoningMatch) {
        reasons.push(`Zoning label "${property.zoning}" matches a stated preference — legal use not verified`);
        return 100;
      }
    }

    if (preferredUses.length > 0 && propertyZoning) {
      const zoningToUseMap: Record<string, string[]> = {
        residential: ["residential", "r-1", "r-2", "single family", "multi-family"],
        commercial: ["commercial", "c-1", "c-2", "retail", "office"],
        agricultural: ["agricultural", "ag", "farm", "ranch"],
        recreational: ["recreational", "open space", "conservation"],
        industrial: ["industrial", "m-1", "m-2", "manufacturing"],
      };

      for (const use of preferredUses) {
        const matchingZones = zoningToUseMap[use.toLowerCase()] ?? [];
        if (matchingZones.some(z => propertyZoning.includes(z))) {
          reasons.push(`Zoning label "${property.zoning}" is usually associated with ${use} use — legal use not verified`);
          return 90;
        }
      }
    }

    if (!propertyZoning) {
      concerns.push("Property zoning information not available");
      return 50;
    }

    concerns.push("Property zoning may not match preferred uses");
    return 40;
  }

  private calculateFeatureMatch(
    property: Property,
    preferences: BuyerPreferences | null,
    reasons: string[],
    concerns: string[]
  ): number {
    if (!preferences) return 60;

    let matchedFeatures = 0;
    let totalPreferences = 0;

    if (preferences.roadAccess && preferences.roadAccess.length > 0) {
      totalPreferences++;
      const propertyAccess = property.roadAccess?.toLowerCase() ?? "";
      if (preferences.roadAccess.some(r => propertyAccess.includes(r.toLowerCase()))) {
        matchedFeatures++;
        reasons.push(`Has preferred road access: ${property.roadAccess}`);
      } else if (propertyAccess) {
        concerns.push(`Road access (${property.roadAccess}) may not match preference`);
      }
    }

    if (preferences.utilities && preferences.utilities.length > 0) {
      totalPreferences++;
      const propertyUtilities = property.utilities as { electric?: boolean; water?: boolean; sewer?: boolean; gas?: boolean } | null;
      if (propertyUtilities) {
        const hasRequiredUtilities = preferences.utilities.every(u => {
          const key = u.toLowerCase() as keyof typeof propertyUtilities;
          return propertyUtilities[key] === true;
        });
        if (hasRequiredUtilities) {
          matchedFeatures++;
          reasons.push("Property has all required utilities");
        } else {
          concerns.push("Property may be missing some required utilities");
        }
      }
    }

    if (preferences.terrainTypes && preferences.terrainTypes.length > 0) {
      totalPreferences++;
      const propertyTerrain = property.terrain?.toLowerCase() ?? "";
      if (preferences.terrainTypes.some(t => propertyTerrain.includes(t.toLowerCase()))) {
        matchedFeatures++;
        reasons.push(`Terrain (${property.terrain}) matches preference`);
      }
    }

    if (totalPreferences === 0) {
      return 70;
    }

    const score = Math.round((matchedFeatures / totalPreferences) * 100);
    return Math.max(30, score);
  }

  private calculateFinancingMatch(
    property: Property,
    financialInfo: FinancialInfo | null,
    reasons: string[],
    concerns: string[]
  ): number {
    if (!financialInfo) return 60;

    const propertyPrice = property.listPrice 
      ? parseFloat(property.listPrice) 
      : property.marketValue 
        ? parseFloat(property.marketValue)
        : null;

    if (!propertyPrice) return 50;

    const financingType = financialInfo.financingType?.toLowerCase() ?? "";

    if (financingType === "cash") {
      if (financialInfo.budget && propertyPrice <= financialInfo.budget) {
        reasons.push("Buyer's stated cash budget covers the price (self-reported, not verified)");
        return 100;
      }
      concerns.push("Property may exceed cash available");
      return 60;
    }

    if (financingType === "owner_finance") {
      if (financialInfo.downPaymentCapacity && financialInfo.monthlyPaymentCapacity) {
        const typicalDownPayment = propertyPrice * 0.10;
        const typicalMonthlyPayment = (propertyPrice * 0.90) / 60; // 5 year term estimate

        if (
          financialInfo.downPaymentCapacity >= typicalDownPayment &&
          financialInfo.monthlyPaymentCapacity >= typicalMonthlyPayment
        ) {
          reasons.push(
            "Buyer's stated capacity covers an illustrative 10% down / 60-month payment — not a credit decision or approved terms",
          );
          return 95;
        }
        concerns.push("Buyer's stated capacity is below an illustrative 10% down / 60-month payment");
        return 70;
      }
    }

    if (financialInfo.preApproved && financialInfo.preApprovalAmount) {
      if (propertyPrice <= financialInfo.preApprovalAmount) {
        reasons.push("Buyer reports a pre-approval covering this price (not verified)");
        return 100;
      }
      concerns.push("Property exceeds pre-approval amount");
      return 50;
    }

    return 60;
  }

  // generateMatchPitch, generateDefaultPitch deleted 2026-08-29 — zero callers, adversarially verified (rule-1 register close-out).

  async presentMatchToBuyer(organizationId: number, matchId: number): Promise<BuyerPropertyMatch> {
    const [updated] = await db.update(buyerPropertyMatches)
      .set({
        status: "presented",
        presentedAt: clock.now(),
        updatedAt: clock.now(),
      })
      .where(and(eq(buyerPropertyMatches.id, matchId), eq(buyerPropertyMatches.organizationId, organizationId)))
      .returning();

    if (!updated) {
      throw new Error(`Match ${matchId} not found`);
    }

    await this.logEvent(updated.organizationId, "match_presented_to_buyer", {
      matchId,
      buyerProfileId: updated.buyerProfileId,
      propertyId: updated.propertyId,
    }, "buyer_property_match", matchId);

    return updated;
  }

  async recordBuyerResponse(
    organizationId: number,
    matchId: number,
    response: string,
    status: MatchStatus
  ): Promise<BuyerPropertyMatch> {
    const [updated] = await db.update(buyerPropertyMatches)
      .set({
        status,
        buyerResponse: response,
        updatedAt: clock.now(),
      })
      .where(and(eq(buyerPropertyMatches.id, matchId), eq(buyerPropertyMatches.organizationId, organizationId)))
      .returning();

    if (!updated) {
      throw new Error(`Match ${matchId} not found`);
    }

    await this.logEvent(updated.organizationId, "buyer_response_recorded", {
      matchId,
      buyerProfileId: updated.buyerProfileId,
      propertyId: updated.propertyId,
      status,
      response,
    }, "buyer_property_match", matchId);

    // Pillar 5: Write buyer preference fingerprint to paxMemory on positive response
    // So Pax can proactively notify when future properties match this buyer's criteria
    if (status === "interested" || status === "purchased") {
      process.nextTick(async () => {
        try {
          const [profile] = await db.select().from(buyerProfiles)
            .where(eq(buyerProfiles.id, updated.buyerProfileId))
            .limit(1);
          if (!profile) return;

          const prefs = profile.preferences as Record<string, any> | null;
          const financial = profile.financialInfo as Record<string, any> | null;
          const intent = profile.intent as Record<string, any> | null;

          const parts: string[] = [];
          if (prefs?.states?.length) parts.push(`States: ${prefs.states.join(", ")}`);
          if (prefs?.counties?.length) parts.push(`Counties: ${prefs.counties.join(", ")}`);
          if (prefs?.minAcreage || prefs?.maxAcreage) parts.push(`Acreage: ${prefs.minAcreage ?? "any"}–${prefs.maxAcreage ?? "any"} acres`);
          if (prefs?.zoningTypes?.length) parts.push(`Zoning: ${prefs.zoningTypes.join(", ")}`);
          if (financial?.budget) parts.push(`Budget: $${financial.budget.toLocaleString()}`);
          if (financial?.financingType) parts.push(`Financing: ${financial.financingType}`);
          if (intent?.purchaseTimeline) parts.push(`Timeline: ${intent.purchaseTimeline}`);
          if (intent?.primaryUse) parts.push(`Use: ${intent.primaryUse}`);

          const summary = parts.length > 0
            ? `Buyer ${updated.buyerProfileId} (${profile.profileType}) marked ${status} — criteria: ${parts.join(" | ")}`
            : `Buyer ${updated.buyerProfileId} (${profile.profileType}) marked ${status}`;

          await db.insert(paxMemory).values({
            organizationId: updated.organizationId,
            userId: "system",
            memoryType: "preference",
            key: `buyer_${updated.buyerProfileId}_fingerprint`,
            value: {
              summary,
              details: { buyerProfileId: updated.buyerProfileId, propertyId: updated.propertyId, status, preferences: prefs, financial, intent },
              timestamp: clock.now().toISOString(),
            },
            importance: status === "purchased" ? 9 : 7,
          }).onConflictDoUpdate({
            target: [paxMemory.organizationId, paxMemory.key, paxMemory.userId],
            set: {
              value: { summary, details: { buyerProfileId: updated.buyerProfileId, status }, timestamp: clock.now().toISOString() },
              importance: status === "purchased" ? 9 : 7,
              updatedAt: clock.now(),
            },
          } as any).catch(() => {});
        } catch {}
      });
    }

    return updated;
  }

  async getTopMatchesForBuyer(
    organizationId: number,
    buyerProfileId: number,
    limit: number = 10
  ): Promise<BuyerPropertyMatch[]> {
    return db.select().from(buyerPropertyMatches)
      .where(and(
        eq(buyerPropertyMatches.organizationId, organizationId),
        eq(buyerPropertyMatches.buyerProfileId, buyerProfileId)
      ))
      .orderBy(desc(buyerPropertyMatches.matchScore))
      .limit(limit);
  }

  async getTopBuyersForProperty(
    organizationId: number,
    propertyId: number,
    limit: number = 10
  ): Promise<BuyerPropertyMatch[]> {
    return db.select().from(buyerPropertyMatches)
      .where(and(
        eq(buyerPropertyMatches.organizationId, organizationId),
        eq(buyerPropertyMatches.propertyId, propertyId)
      ))
      .orderBy(desc(buyerPropertyMatches.matchScore))
      .limit(limit);
  }

  async getActiveBuyerProfiles(organizationId: number): Promise<BuyerProfile[]> {
    return db.select().from(buyerProfiles)
      .where(and(
        eq(buyerProfiles.organizationId, organizationId),
        eq(buyerProfiles.isActive, true)
      ))
      .orderBy(desc(buyerProfiles.createdAt));
  }

  async analyzeBuyerPreferences(organizationId: number): Promise<BuyerPoolAnalysis> {
    const activeBuyers = await this.getActiveBuyerProfiles(organizationId);

    if (activeBuyers.length === 0) {
      return {
        totalActiveBuyers: 0,
        averageBudget: 0,
        medianBudget: 0,
        profileTypeDistribution: { individual: 0, investor: 0, developer: 0, builder: 0 },
        popularStates: [],
        popularZoningTypes: [],
        financingTypeDistribution: {},
        averageUrgency: 0,
        timelineDistribution: {},
      };
    }

    const budgets: number[] = [];
    const profileTypes: Record<ProfileType, number> = { individual: 0, investor: 0, developer: 0, builder: 0 };
    const stateCount: Record<string, number> = {};
    const zoningCount: Record<string, number> = {};
    const financingTypes: Record<string, number> = {};
    const timelines: Record<string, number> = {};
    let urgencySum = 0;
    let urgencyCount = 0;

    for (const buyer of activeBuyers) {
      const financialInfo = buyer.financialInfo as FinancialInfo | null;
      const preferences = buyer.preferences as BuyerPreferences | null;
      const intent = buyer.intent as BuyerIntent | null;

      if (financialInfo?.budget) {
        budgets.push(financialInfo.budget);
      }

      const profileType = buyer.profileType as ProfileType;
      if (profileTypes.hasOwnProperty(profileType)) {
        profileTypes[profileType]++;
      }

      if (preferences?.states) {
        for (const state of preferences.states) {
          stateCount[state] = (stateCount[state] ?? 0) + 1;
        }
      }

      if (preferences?.zoningTypes) {
        for (const zoning of preferences.zoningTypes) {
          zoningCount[zoning] = (zoningCount[zoning] ?? 0) + 1;
        }
      }

      if (financialInfo?.financingType) {
        financingTypes[financialInfo.financingType] = (financingTypes[financialInfo.financingType] ?? 0) + 1;
      }

      if (intent?.purchaseTimeline) {
        timelines[intent.purchaseTimeline] = (timelines[intent.purchaseTimeline] ?? 0) + 1;
      }

      if (intent?.urgency) {
        urgencySum += intent.urgency;
        urgencyCount++;
      }
    }

    budgets.sort((a, b) => a - b);
    const averageBudget = budgets.length > 0 
      ? budgets.reduce((sum, b) => sum + b, 0) / budgets.length 
      : 0;
    const medianBudget = budgets.length > 0 
      ? budgets[Math.floor(budgets.length / 2)] 
      : 0;

    const popularStates = Object.entries(stateCount)
      .map(([state, count]) => ({ state, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    const popularZoningTypes = Object.entries(zoningCount)
      .map(([zoning, count]) => ({ zoning, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    const analysis: BuyerPoolAnalysis = {
      totalActiveBuyers: activeBuyers.length,
      averageBudget: Math.round(averageBudget),
      medianBudget: Math.round(medianBudget),
      profileTypeDistribution: profileTypes,
      popularStates,
      popularZoningTypes,
      financingTypeDistribution: financingTypes,
      averageUrgency: urgencyCount > 0 ? urgencySum / urgencyCount : 0,
      timelineDistribution: timelines,
    };

    const openai = getOpenAIClient();
    if (openai && activeBuyers.length >= 5) {
      try {
        const response = await meteredChatCompletion(openai, {
          model: "openai/gpt-4o",
          messages: [
            {
              role: "system",
              content: "You are a real estate market analyst. Provide brief, actionable insights about a buyer pool. Keep it to 2-3 sentences."
            },
            {
              role: "user",
              content: `Analyze this buyer pool data and provide insights:
- Total buyers: ${analysis.totalActiveBuyers}
- Average budget: $${analysis.averageBudget.toLocaleString()}
- Median budget: $${analysis.medianBudget.toLocaleString()}
- Profile types: ${JSON.stringify(profileTypes)}
- Popular states: ${popularStates.map(s => s.state).join(", ")}
- Common financing: ${Object.keys(financingTypes).join(", ")}
- Average urgency (1-10): ${analysis.averageUrgency.toFixed(1)}`
            }
          ],
          max_tokens: 200,
          temperature: 0.7,
        }, { taskType: "buyer_matching", orgId: organizationId, origin: "customer" });

        analysis.aiInsights = response.choices[0]?.message?.content ?? undefined;
      } catch (error) {
        logger.error("Error generating AI insights", error);
      }
    }

    await this.logEvent(organizationId, "buyer_preferences_analyzed", {
      totalBuyers: analysis.totalActiveBuyers,
      averageBudget: analysis.averageBudget,
    }, "organization", organizationId);

    return analysis;
  }

  private async logEvent(
    organizationId: number,
    eventType: string,
    payload: Record<string, any>,
    relatedEntityType?: string,
    relatedEntityId?: number
  ): Promise<void> {
    try {
      await db.insert(agentEvents).values({
        organizationId,
        eventType,
        eventSource: "system",
        payload,
        relatedEntityType,
        relatedEntityId,
      });
    } catch (error) {
      logger.error("Error logging event", error);
    }
  }
}

export const buyerMatchingAIService = new BuyerMatchingAIService();
