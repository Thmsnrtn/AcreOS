import { z } from "zod";
import { storage } from "../storage";
import { dataSourceBroker, type LookupCategory } from "./data-source-broker";
import { earthquakeAndWildfire, ratingLevel } from "./femaRiskIndex";
import { lookupParcelByAPN } from "./parcel";
import { REFUSAL_REASON_COPY } from "@shared/coverageDemand";
import { getPropertyComps, calculateMarketValue, calculateOfferPrices, calculateDesirabilityScore } from "./comps";
import { generateOfferLetter as generateOfferDocument } from "./documents";
import { PropertyEnrichmentService } from "./propertyEnrichment";
import { logger } from "../utils/logger";
import { getPaxPauseState, paxPauseRefusalMessage } from "./paxPause";

import { sanitizePromptInline } from "../utils/sanitizePrompt";
import { clock } from "../utils/clock";
import { summarizeEnvironmentalRisk } from "./environmentalRiskSummary";
import { meteredChatCompletion } from "./aiSpendGuard";
import { removeCountySuffix } from "@shared/parcel/countySuffix";
import { thrownText, thrownMessageOr } from "../utils/thrownText";
export type CoreAgentType = "research" | "deals" | "communications" | "operations";

/**
 * Skills that may still run while the org's Pax pause is active: pure
 * calculations and read-only lookups / analyses that change nothing of the
 * customer's and reach no counterparty — the pause promise is "read-only
 * lookups and drafts still work". Every other registered skill is refused by
 * executeSkill while paused, for EVERY caller of the registry (workflow
 * engine, task runner, autonomous task processor, company agents — all
 * unattended; no human is present to approve).
 *
 * Fail-closed by construction: a newly registered skill is gated until
 * someone deliberately lists it here. tests/unit/paxPauseCoverage.test.ts
 * pins the classification against SKILL_RISK
 * (server/jobs/autonomousTaskProcessor.ts): an entry here must be classified
 * research/draft, non-external and reversible there, and every registered
 * skill must appear on exactly one side. Deliberately NOT exported — the
 * test reads the literal out of this source, the same way
 * paxPauseSupportGate reads PAUSE_SAFE_SUPPORT_TOOLS.
 */
const PAUSE_SAFE_SKILLS: ReadonlySet<string> = new Set([
  // Pure calculation
  "calculateFinancing",
  // Read-only CRM analysis (reads leads / activities / notes; writes nothing)
  "scoreLead",
  "scoreBuyer",
  "analyzeNote",
  "suggestFollowUp",
  "marketAnalysis",
  "researchComps",
  // External data lookups (read the world; change nothing of the org's).
  // researchCounty is deliberately absent: it upserts county_research rows.
  "lookupParcel",
  "lookupEnvironmental",
  "gis_property_enrichment",
  "gis_flood_lookup",
  "gis_environmental_lookup",
  "gis_infrastructure_lookup",
  "gis_hazards_lookup",
  // Produces copy from a property record; sends nothing, writes nothing
  "generateAdCopy",
]);

export interface AgentContext {
  organizationId: number;
  userId?: string;
  relatedLeadId?: number;
  relatedPropertyId?: number;
  relatedDealId?: number;
}

export interface SkillResult {
  success: boolean;
  data?: any;
  message?: string;
  error?: string;
  costIncurred?: number;
}

export interface Skill {
  id: string;
  name: string;
  description: string;
  agentTypes: CoreAgentType[];
  inputSchema: z.ZodSchema;
  execute: (params: any, context: AgentContext) => Promise<SkillResult>;
  examples?: string[];
  costEstimate?: "free" | "low" | "medium" | "high";
}

const lookupParcelInputSchema = z.object({
  apn: z.string().describe("Assessor Parcel Number"),
  state: z.string().describe("Two-letter state code"),
  county: z.string().describe("County name"),
});

const lookupParcelSkill: Skill = {
  id: "lookupParcel",
  name: "Lookup Parcel",
  description: "Retrieves parcel boundary and ownership data from county GIS or Regrid API",
  agentTypes: ["research", "deals"],
  inputSchema: lookupParcelInputSchema,
  costEstimate: "low",
  examples: [
    'lookupParcel({ apn: "123-456-789", state: "TX", county: "Travis" })',
    "Use this to get parcel boundaries, owner info, and tax data",
  ],
  execute: async (params, context) => {
    try {
      const { apn, state, county } = lookupParcelInputSchema.parse(params);
      // Format state/county path for lookupParcelByAPN
      const stateCountyPath = `${state}/${county.replace(/\s+/g, "-")}`;
      const result = await lookupParcelByAPN(apn, stateCountyPath, context.organizationId);
      
      if (!result.found) {
        // P1-7 / A-2: the refusal is named and, when coverage work can move
        // it, the "request this county" affordance rides along — Pax can
        // offer the request (POST the affordance's endpoint with its
        // state/county/reason and surface "pax") instead of reporting a
        // bare not-found for what was really a licence-gate refusal.
        return {
          success: false,
          message:
            result.refusalReason === "gated"
              ? `${result.error || "Parcel not found"} — ${REFUSAL_REASON_COPY.gated} The county can be requested: coverage demand is recorded per county and drives which counties get connected next.`
              : result.error || "Parcel not found",
          ...(result.refusalReason ? { refusalReason: result.refusalReason } : {}),
          ...(result.demand ? { coverageDemand: { ...result.demand, surface: "pax" as const } } : {}),
        };
      }

      return {
        success: true,
        data: result.parcel,
        message: `Found parcel ${apn} via ${result.source}`,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: thrownMessageOr(error, "Parcel lookup failed"),
      };
    }
  },
};

const lookupEnvironmentalInputSchema = z.object({
  latitude: z.number().describe("Property latitude"),
  longitude: z.number().describe("Property longitude"),
  categories: z
    .array(z.enum(["flood_zone", "wetlands", "soil", "environmental"]))
    .optional()
    .describe("Specific categories to lookup"),
  state: z.string().optional(),
  county: z.string().optional(),
});

const lookupEnvironmentalSkill: Skill = {
  id: "lookupEnvironmental",
  name: "Lookup Environmental Risks",
  description: "Checks for flood zones, wetlands, soil conditions, and EPA sites near a property",
  agentTypes: ["research"],
  inputSchema: lookupEnvironmentalInputSchema,
  costEstimate: "free",
  examples: [
    'lookupEnvironmental({ latitude: 30.2672, longitude: -97.7431 })',
    'lookupEnvironmental({ latitude: 30.2672, longitude: -97.7431, categories: ["flood_zone", "wetlands"] })',
  ],
  execute: async (params, context) => {
    try {
      const { latitude, longitude, categories, state, county } = lookupEnvironmentalInputSchema.parse(params);
      const lookupCategories: LookupCategory[] = categories || ["flood_zone", "wetlands", "soil", "environmental"];
      
      const results: Record<string, any> = {};

      for (const category of lookupCategories) {
        try {
          const result = await dataSourceBroker.lookup(category, {
            latitude,
            longitude,
            state,
            county,
          });
          results[category] = result;
        } catch (error: unknown) {
          results[category] = { success: false, error: thrownText(error) };
        }
      }

      const risk = summarizeEnvironmentalRisk(results, lookupCategories);

      return {
        success: true,
        data: {
          lookupResults: results,
          riskAssessment: { level: risk.level, score: risk.score, factors: risk.factors },
        },
        message:
          risk.notChecked.length > 0
            ? `Environmental lookups ran, but these gave no answer: ${risk.notChecked.join(", ")}`
            : `Environmental analysis complete: ${risk.level} risk`,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: thrownMessageOr(error, "Environmental lookup failed"),
      };
    }
  },
};

const generateOfferInputSchema = z.object({
  leadId: z.number().optional().describe("Lead ID for seller information"),
  propertyId: z.number().optional().describe("Property ID for property details"),
  offerPrice: z.number().describe("Offer amount in dollars"),
  terms: z.string().optional().describe("Offer terms (e.g., cash purchase, 30-day close)"),
  customNotes: z.string().optional().describe("Additional notes to include"),
});

const generateOfferSkill: Skill = {
  id: "generateOffer",
  name: "Generate Offer Letter",
  description: "Creates a professional land purchase offer letter with all necessary details",
  agentTypes: ["deals", "communications"],
  inputSchema: generateOfferInputSchema,
  costEstimate: "low",
  examples: [
    'generateOffer({ leadId: 123, propertyId: 456, offerPrice: 25000 })',
    'generateOffer({ propertyId: 789, offerPrice: 15000, terms: "Cash, 45-day close" })',
  ],
  execute: async (params, context) => {
    try {
      const { leadId, propertyId, offerPrice, terms, customNotes } = generateOfferInputSchema.parse(params);

      let lead = null;
      let property = null;

      if (leadId) {
        lead = await storage.getLead(context.organizationId, leadId);
      }
      if (propertyId) {
        property = await storage.getProperty(context.organizationId, propertyId);
      }

      const org = await storage.getOrganization(context.organizationId);
      const sellerName = lead ? `${sanitizePromptInline(lead.firstName ?? "")} ${sanitizePromptInline(lead.lastName ?? "")}` : "[Seller Name]";
      const propertyAddress = property?.address || "[Property Address]";
      const propertyLocation = property ? `${property.city || ""}, ${property.state || ""}`.trim() : "";

      const offerLetter = `
PURCHASE OFFER

Date: ${clock.now().toLocaleDateString()}

To: ${sellerName}
From: ${org?.name || "RangeMeridian"}

Dear ${lead?.firstName || "Property Owner"},

We are pleased to present you with a formal offer to purchase your property located at:

${propertyAddress}
${propertyLocation}

OFFER DETAILS:
- Purchase Price: $${offerPrice.toLocaleString()}
- Terms: ${terms || "Cash purchase, 30-day closing"}
${customNotes ? `\nAdditional Notes:\n${customNotes}` : ""}

This offer is contingent upon:
1. Clear and marketable title
2. Satisfactory inspection of the property
3. Verification of property boundaries

This offer is valid for 30 days from the date above.

We look forward to your response and would be happy to discuss any questions you may have.

Sincerely,
${org?.name || "RangeMeridian"}
      `.trim();

      return {
        success: true,
        data: {
          offerLetter,
          offerPrice,
          leadId,
          propertyId,
          generatedAt: clock.now().toISOString(),
        },
        message: `Offer letter generated for $${offerPrice.toLocaleString()}`,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: thrownMessageOr(error, "Failed to generate offer"),
      };
    }
  },
};

const sendEmailInputSchema = z.object({
  to: z.string().email().describe("Recipient email address"),
  subject: z.string().describe("Email subject line"),
  body: z.string().describe("Email body content (HTML or plain text)"),
  leadId: z.number().optional().describe("Optional lead ID for tracking"),
});

/**
 * Email from a skill has no one to approve it.
 *
 * Every caller of the skill registry is an unattended engine (task-runner,
 * workflow-engine, company agents) — there is no human in the loop to tap
 * Approve. Every message Pax writes waits for a tap at every stance (founder
 * decision 1, 2026-09-02), so this skill REFUSES, plainly, before touching
 * anything: no config check, no envelope, no rail. The one lane for a
 * Pax-written email is Pax's own send_email, which freezes as an ask in the
 * approval kernel and sends only after the customer taps. The skill stays
 * registered so the classification ratchets (GATED_SKILLS, SKILL_RISK) keep
 * seeing it as what it is: a send.
 */
const SKILL_EMAIL_REFUSAL =
  "Email from a skill has no one to approve it — send via Pax, where it waits for your tap. Nothing was sent.";

const sendEmailSkill: Skill = {
  id: "sendEmail",
  name: "Send Email",
  description: "Refuses: a skill has no one to approve an email. Send via Pax, where the draft waits for a tap.",
  agentTypes: ["communications"],
  inputSchema: sendEmailInputSchema,
  costEstimate: "low",
  examples: [
    'sendEmail({ to: "seller@example.com", subject: "Property Inquiry", body: "Hello..." })',
  ],
  execute: async () => ({ success: false, error: SKILL_EMAIL_REFUSAL }),
};

const calculateFinancingInputSchema = z.object({
  principal: z.number().describe("Loan principal amount"),
  interestRate: z.number().describe("Annual interest rate (e.g., 10 for 10%)"),
  termMonths: z.number().describe("Loan term in months"),
  downPayment: z.number().optional().describe("Optional down payment amount"),
});

const calculateFinancingSkill: Skill = {
  id: "calculateFinancing",
  name: "Calculate Financing",
  description: "Calculates loan amortization including monthly payment, total interest, and payment schedule",
  agentTypes: ["deals", "operations"],
  inputSchema: calculateFinancingInputSchema,
  costEstimate: "free",
  examples: [
    'calculateFinancing({ principal: 50000, interestRate: 10, termMonths: 60 })',
    'calculateFinancing({ principal: 30000, interestRate: 8.5, termMonths: 48, downPayment: 5000 })',
  ],
  execute: async (params, _context) => {
    try {
      const { principal, interestRate, termMonths, downPayment } = calculateFinancingInputSchema.parse(params);

      const loanAmount = principal - (downPayment || 0);
      const monthlyRate = interestRate / 100 / 12;
      
      let monthlyPayment: number;
      if (monthlyRate === 0) {
        monthlyPayment = loanAmount / termMonths;
      } else {
        monthlyPayment = loanAmount * (monthlyRate * Math.pow(1 + monthlyRate, termMonths)) /
                         (Math.pow(1 + monthlyRate, termMonths) - 1);
      }

      const totalPayments = monthlyPayment * termMonths;
      const totalInterest = totalPayments - loanAmount;

      const schedule = [];
      let balance = loanAmount;
      for (let i = 1; i <= Math.min(termMonths, 12); i++) {
        const interestPayment = balance * monthlyRate;
        const principalPayment = monthlyPayment - interestPayment;
        balance -= principalPayment;
        schedule.push({
          paymentNumber: i,
          payment: Math.round(monthlyPayment * 100) / 100,
          principal: Math.round(principalPayment * 100) / 100,
          interest: Math.round(interestPayment * 100) / 100,
          balance: Math.max(0, Math.round(balance * 100) / 100),
        });
      }

      return {
        success: true,
        data: {
          loanAmount: Math.round(loanAmount * 100) / 100,
          monthlyPayment: Math.round(monthlyPayment * 100) / 100,
          totalPayments: Math.round(totalPayments * 100) / 100,
          totalInterest: Math.round(totalInterest * 100) / 100,
          termMonths,
          interestRate,
          downPayment: downPayment || 0,
          sampleSchedule: schedule,
        },
        message: `Monthly payment: $${(Math.round(monthlyPayment * 100) / 100).toLocaleString()}`,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: thrownMessageOr(error, "Financing calculation failed"),
      };
    }
  },
};

const researchCompsInputSchema = z.object({
  latitude: z.number().describe("Property latitude"),
  longitude: z.number().describe("Property longitude"),
  subjectAcreage: z.number().describe("Subject property acreage"),
  radiusMiles: z.number().optional().default(5).describe("Search radius in miles"),
  minAcreage: z.number().optional().describe("Minimum comparable acreage"),
  maxAcreage: z.number().optional().describe("Maximum comparable acreage"),
  maxResults: z.number().optional().default(20).describe("Maximum number of comps"),
});

const researchCompsSkill: Skill = {
  id: "researchComps",
  name: "Research Comparable Sales",
  description: "Finds comparable property sales nearby and calculates market value estimates",
  agentTypes: ["research", "deals"],
  inputSchema: researchCompsInputSchema,
  costEstimate: "medium",
  examples: [
    'researchComps({ latitude: 30.2672, longitude: -97.7431, subjectAcreage: 5 })',
    'researchComps({ latitude: 30.2672, longitude: -97.7431, subjectAcreage: 10, radiusMiles: 10, maxResults: 30 })',
  ],
  execute: async (params, context) => {
    try {
      const { latitude, longitude, subjectAcreage, radiusMiles, minAcreage, maxAcreage, maxResults } = 
        researchCompsInputSchema.parse(params);

      const result = await getPropertyComps(
        latitude,
        longitude,
        subjectAcreage,
        radiusMiles,
        { minAcreage, maxAcreage, maxResults },
        undefined,
        context.organizationId
      );

      if (!result.success) {
        return {
          success: false,
          error: result.error || "Comps search failed",
        };
      }

      return {
        success: true,
        data: {
          comps: result.comps,
          marketAnalysis: result.marketAnalysis,
          offerPrices: result.offerPrices,
          limitedData: result.limitedData,
          message: result.message,
        },
        message: `Found ${result.comps.length} comparable properties`,
        costIncurred: result.comps.length > 0 ? 2 : 0,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: thrownMessageOr(error, "Comps research failed"),
      };
    }
  },
};

const enrichLeadInputSchema = z.object({
  leadId: z.number().describe("Lead ID to enrich"),
  enrichmentTypes: z
    .array(z.enum(["property_data", "environmental", "comps"]))
    .optional()
    .describe("Types of enrichment to perform"),
});

const enrichLeadSkill: Skill = {
  id: "enrichLead",
  name: "Enrich Lead Data",
  description: "Enriches a lead with additional property data, environmental info, and comparable sales",
  agentTypes: ["research", "operations"],
  inputSchema: enrichLeadInputSchema,
  costEstimate: "medium",
  examples: [
    'enrichLead({ leadId: 123 })',
    'enrichLead({ leadId: 456, enrichmentTypes: ["property_data", "environmental"] })',
  ],
  execute: async (params, context) => {
    try {
      const { leadId, enrichmentTypes } = enrichLeadInputSchema.parse(params);
      
      const lead = await storage.getLead(context.organizationId, leadId);
      if (!lead) {
        return {
          success: false,
          error: "Lead not found",
        };
      }

      const types = enrichmentTypes || ["property_data", "environmental", "comps"];
      const enrichmentResults: Record<string, any> = {};
      
      // Get properties for this org and filter by seller/buyer ID
      // By seller, read whole (DEFECT-0171) — not searched for in the newest
      // 5000 properties.
      const { readPropertiesBySellerIds } = await import("../storage/wholeBookReads");
      const [property] = await readPropertiesBySellerIds(context.organizationId, [leadId]);

      if (!property) {
        return {
          success: false,
          error: "No property associated with this lead",
        };
      }

      const lat = property.latitude ? parseFloat(property.latitude) : null;
      const lng = property.longitude ? parseFloat(property.longitude) : null;

      if (types.includes("property_data") && property.apn && property.state && property.county) {
        try {
          const stateCountyPath = `${property.state}/${property.county.replace(/\s+/g, "-")}`;
          const parcelResult = await lookupParcelByAPN(property.apn, stateCountyPath, context.organizationId);
          enrichmentResults.property_data = parcelResult;
        } catch (error: unknown) {
          enrichmentResults.property_data = { success: false, error: thrownText(error) };
        }
      }

      if (types.includes("environmental") && lat && lng) {
        try {
          const categories: LookupCategory[] = ["flood_zone", "wetlands", "soil", "environmental"];
          const envResults: Record<string, any> = {};
          
          for (const category of categories) {
            try {
              envResults[category] = await dataSourceBroker.lookup(category, {
                latitude: lat,
                longitude: lng,
                state: property.state || undefined,
                county: property.county || undefined,
              });
            } catch {
              envResults[category] = { success: false };
            }
          }
          enrichmentResults.environmental = envResults;
        } catch (error: unknown) {
          enrichmentResults.environmental = { success: false, error: thrownText(error) };
        }
      }

      if (types.includes("comps") && lat && lng) {
        try {
          const acreage = property.sizeAcres ? parseFloat(property.sizeAcres) : 1;
          const compsResult = await getPropertyComps(lat, lng, acreage, 5, {}, undefined, context.organizationId);
          enrichmentResults.comps = {
            count: compsResult.comps.length,
            marketAnalysis: compsResult.marketAnalysis,
            offerPrices: compsResult.offerPrices,
          };
        } catch (error: unknown) {
          enrichmentResults.comps = { success: false, error: thrownText(error) };
        }
      }

      return {
        success: true,
        data: {
          leadId,
          propertyId: property.id,
          enrichments: enrichmentResults,
        },
        message: `Lead ${leadId} enriched with ${types.join(", ")}`,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: thrownMessageOr(error, "Lead enrichment failed"),
      };
    }
  },
};

// ============================================
// VA REPLACEMENT SKILLS - Dirt Rich 2 Methodology
// ============================================

type ListFilters = {
  states?: string[];
  counties?: string[];
  acreageMin?: number;
  acreageMax?: number;
  priceMin?: number;
  priceMax?: number;
  zoning?: string[];
  ownerType?: string[];
  yearsOwned?: number;
  taxDelinquent?: boolean;
} | null;

/**
 * Is this lead a member of a marketing list defined by `filters`? Every set
 * filter must be SUPPORTED by the lead's or its property's record; an
 * unknown field fails the filter (DEFECT-0172). Filters no record carries
 * (owner type, years owned) therefore exclude — a list using them cannot be
 * resolved from RangeMeridian's records, and saying so beats mailing everyone.
 */
function leadMatchesListFilters(
  lead: { state: string | null; county: string | null; taxDelinquent: boolean | null },
  property: { state: string; county: string; sizeAcres: string; zoning: string | null; marketValue: string | null } | undefined,
  filters: ListFilters,
): boolean {
  if (!filters) return true;
  const norm = (v: string | null | undefined) => removeCountySuffix((v ?? "").trim().toLowerCase());
  const inList = (v: string | null | undefined, list: string[]) => !!v && list.some((x) => norm(x) === norm(v));
  const state = property?.state ?? lead.state;
  const county = property?.county ?? lead.county;
  if (filters.states?.length && !inList(state, filters.states)) return false;
  if (filters.counties?.length && !inList(county, filters.counties)) return false;
  const acres = property ? Number(property.sizeAcres) : NaN;
  if (filters.acreageMin != null && !(acres >= filters.acreageMin)) return false;
  if (filters.acreageMax != null && !(acres <= filters.acreageMax)) return false;
  const price = property?.marketValue != null ? Number(property.marketValue) : NaN;
  if (filters.priceMin != null && !(price >= filters.priceMin)) return false;
  if (filters.priceMax != null && !(price <= filters.priceMax)) return false;
  if (filters.zoning?.length && !inList(property?.zoning, filters.zoning)) return false;
  if (filters.taxDelinquent != null && lead.taxDelinquent !== filters.taxDelinquent) return false;
  if (filters.ownerType?.length || filters.yearsOwned != null) return false;
  return true;
}

const generateBatchOffersInputSchema = z.object({
  batchId: z.number().describe("Offer batch ID to generate offers for"),
  pricingOverrides: z.object({
    cashPercentage: z.number().min(0).max(100).optional().describe("Cash offer percentage of market value"),
    termsPercentage: z.number().min(0).max(100).optional().describe("Terms offer percentage of market value"),
    downPaymentPercent: z.number().min(0).max(100).optional().describe("Down payment percentage for terms"),
    interestRate: z.number().min(0).max(30).optional().describe("Annual interest rate for terms"),
    termMonths: z.number().min(1).max(360).optional().describe("Loan term in months"),
  }).optional().describe("Optional pricing matrix overrides"),
});

const generateBatchOffersSkill: Skill = {
  id: "generateBatchOffers",
  name: "Generate Batch Offers",
  description: "Generates cash and terms offers for all leads in a batch using comps-based pricing matrix",
  agentTypes: ["deals", "operations"],
  inputSchema: generateBatchOffersInputSchema,
  costEstimate: "medium",
  examples: [
    'generateBatchOffers({ batchId: 123 })',
    'generateBatchOffers({ batchId: 456, pricingOverrides: { cashPercentage: 25, termsPercentage: 40 } })',
  ],
  execute: async (params, context) => {
    try {
      const { batchId, pricingOverrides } = generateBatchOffersInputSchema.parse(params);
      
      const batch = await storage.getOfferBatchById(context.organizationId, batchId);
      if (!batch) {
        return { success: false, error: "Offer batch not found" };
      }

      const existingOffers = await storage.getOffersByBatch(context.organizationId, batchId);
      const processedLeadIds = new Set(existingOffers.map(o => o.leadId));

      const marketingList = batch.sourceListId
        ? await storage.getMarketingListById(context.organizationId, batch.sourceListId)
        : null;

      // The list's MEMBERS, not every lead in the org (DEFECT-0172): this took
      // all leads whenever a source list existed, ignoring its filters. A
      // list is defined by `filters`; a lead is a member only when its record
      // (and its property's) SUPPORTS every filter set — a filter the record
      // cannot answer excludes it rather than letting it through. Read whole,
      // not the newest 5000.
      const { readAllLeads, readPropertiesBySellerIds } = await import("../storage/wholeBookReads");
      const unprocessed = marketingList
        ? (await readAllLeads(context.organizationId)).filter((l) => !processedLeadIds.has(l.id))
        : [];
      const sellerProperties = await readPropertiesBySellerIds(
        context.organizationId,
        unprocessed.map((l) => l.id),
      );
      const propertyBySeller = new Map(sellerProperties.map((p) => [p.sellerId, p]));
      const batchLeads = marketingList
        ? unprocessed.filter((l) => leadMatchesListFilters(l, propertyBySeller.get(l.id), marketingList.filters ?? null))
        : [];

      const pricing = {
        cashPercentage: pricingOverrides?.cashPercentage ?? 25,
        termsPercentage: pricingOverrides?.termsPercentage ?? 40,
        downPaymentPercent: pricingOverrides?.downPaymentPercent ?? 10,
        interestRate: pricingOverrides?.interestRate ?? 9.9,
        termMonths: pricingOverrides?.termMonths ?? 60,
      };

      const results = {
        offersGenerated: 0,
        skipped: 0,
        errors: [] as string[],
      };

      for (const lead of batchLeads.slice(0, 50)) {
        try {
          const property = propertyBySeller.get(lead.id);

          // No invented price (DEFECT-0172). This started every lead at a
          // $10,000 "market value" and kept it whenever the lead had no
          // property, no coordinates or no comps — then stored a priced offer
          // on it. An offer is priced from a comparable-sales estimate or not
          // generated at all; the skip says why.
          let estimatedValue: number | null = null;
          
          if (property?.latitude && property?.longitude) {
            const lat = parseFloat(property.latitude);
            const lng = parseFloat(property.longitude);
            const acreage = property.sizeAcres ? parseFloat(property.sizeAcres) : 1;
            
            try {
              const compsResult = await getPropertyComps(lat, lng, acreage, 5, {}, undefined, context.organizationId);
              if (compsResult.marketAnalysis?.estimatedValue) {
                estimatedValue = compsResult.marketAnalysis.estimatedValue;
              }
            } catch {
              // Comps failed — no estimate; skipped below, not defaulted.
            }
          }

          if (!estimatedValue || !Number.isFinite(estimatedValue) || estimatedValue <= 0) {
            results.skipped++;
            results.errors.push(
              `Lead ${lead.id}: not priced — ${property ? "no comparable-sales estimate for its property" : "no linked property"}`,
            );
            continue;
          }

          const cashOffer = Math.round(estimatedValue * (pricing.cashPercentage / 100));
          const termsOffer = Math.round(estimatedValue * (pricing.termsPercentage / 100));
          const downPayment = Math.round(termsOffer * (pricing.downPaymentPercent / 100));
          
          const monthlyRate = pricing.interestRate / 100 / 12;
          const loanAmount = termsOffer - downPayment;
          const monthlyPayment = monthlyRate > 0
            ? loanAmount * (monthlyRate * Math.pow(1 + monthlyRate, pricing.termMonths)) / 
              (Math.pow(1 + monthlyRate, pricing.termMonths) - 1)
            : loanAmount / pricing.termMonths;

          await storage.createOffer({
            organizationId: context.organizationId,
            batchId,
            leadId: lead.id,
            propertyId: property?.id || null,
            estimatedMarketValue: String(estimatedValue),
            cashOffer: String(cashOffer),
            termsOffer: String(termsOffer),
            downPayment: String(downPayment),
            monthlyPayment: String(Math.round(monthlyPayment)),
            interestRate: String(pricing.interestRate),
            termMonths: pricing.termMonths,
            status: "pending",
          });

          results.offersGenerated++;
        } catch (err: unknown) {
          results.errors.push(`Lead ${lead.id}: ${thrownText(err)}`);
          results.skipped++;
        }
      }

      await storage.updateOfferBatch(context.organizationId, batchId, {
        // offer_batches has no completedAt column; generatedAt marks completion
        // of offer generation.
        status: "completed",
        generatedAt: clock.now(),
      });

      return {
        success: true,
        data: results,
        message: `Generated ${results.offersGenerated} offers, ${results.skipped} skipped`,
        costIncurred: results.offersGenerated * 2,
      };
    } catch (error: unknown) {
      return { success: false, error: thrownMessageOr(error, "Batch offer generation failed") };
    }
  },
};

const scrubLeadListInputSchema = z.object({
  listId: z.number().describe("Marketing list ID to scrub"),
  options: z.object({
    removeDuplicates: z.boolean().optional().default(true).describe("Remove duplicate entries"),
    validateAddresses: z.boolean().optional().default(true).describe("Check member addresses against parcel data"),
  }).optional(),
});

/**
 * Scrub a marketing list's MEMBERS (DEFECT-0171). This skill used to scrub
 * every lead in the org — the newest 5000 — and record the result as the
 * list's own, and it misreported what it had done:
 *  - an "enriched" count (and a cost) for enrichment it never performed;
 *  - any address the parcel source could not answer for counted "invalid";
 *  - lookups sent at coordinates (0, 0) and the lead's CITY as its county.
 *
 * Membership is the list's filters, by the same rule batch offers use
 * (`leadMatchesListFilters`), over the whole lead book. An address is
 * VERIFIED only when the parcel source answers for it at the lead's own
 * property coordinates; no coordinates, no answer or a failed lookup leaves it
 * UNVERIFIED. Nothing here can show an address is bad, so the list's
 * invalid-address count is cleared, not filled with a number never measured.
 */
const scrubLeadListSkill: Skill = {
  id: "scrubLeadList",
  name: "Scrub Lead List",
  description: "Removes duplicate entries and checks addresses against parcel data for a marketing list's members",
  agentTypes: ["operations", "research"],
  inputSchema: scrubLeadListInputSchema,
  costEstimate: "medium",
  examples: [
    'scrubLeadList({ listId: 123 })',
    'scrubLeadList({ listId: 456, options: { removeDuplicates: true, validateAddresses: false } })',
  ],
  execute: async (params, context) => {
    try {
      const { listId, options } = scrubLeadListInputSchema.parse(params);
      const opts = {
        removeDuplicates: options?.removeDuplicates ?? true,
        validateAddresses: options?.validateAddresses ?? true,
      };

      const list = await storage.getMarketingListById(context.organizationId, listId);
      if (!list) {
        return { success: false, error: "Marketing list not found" };
      }

      const { readAllLeads, readPropertiesBySellerIds } = await import("../storage/wholeBookReads");
      const allLeads = await readAllLeads(context.organizationId);
      const sellerProperties = await readPropertiesBySellerIds(context.organizationId, allLeads.map((l) => l.id));
      const propertyBySeller = new Map(sellerProperties.map((p) => [p.sellerId, p]));
      const members = allLeads.filter((l) => leadMatchesListFilters(l, propertyBySeller.get(l.id), list.filters ?? null));

      const stats = { members: members.length, kept: 0, duplicates: 0, verified: 0, unverified: 0 };
      const seenKeys = new Set<string>();

      for (const lead of members) {
        const dedupeKey = `${lead.address || ''}-${lead.city || ''}-${lead.state || ''}`.toLowerCase().trim();
        if (opts.removeDuplicates && seenKeys.has(dedupeKey)) {
          stats.duplicates++;
          continue;
        }
        seenKeys.add(dedupeKey);
        stats.kept++;

        if (!opts.validateAddresses) continue;
        const property = propertyBySeller.get(lead.id);
        const latitude = property?.latitude != null ? Number(property.latitude) : NaN;
        const longitude = property?.longitude != null ? Number(property.longitude) : NaN;
        if (!lead.address || !Number.isFinite(latitude) || !Number.isFinite(longitude)) {
          stats.unverified++;
          continue;
        }
        try {
          const result = await dataSourceBroker.lookup("parcel_data", {
            address: lead.address,
            state: lead.state || undefined,
            county: lead.county || undefined,
            latitude,
            longitude,
          });
          if (result.success) stats.verified++;
          else stats.unverified++;
        } catch {
          stats.unverified++;
        }
      }

      await storage.updateMarketingList(context.organizationId, listId, {
        status: "scrubbed",
        totalRecords: stats.members,
        validRecords: opts.validateAddresses ? stats.verified : stats.kept,
        invalidAddresses: null,
        duplicatesRemoved: stats.duplicates,
        processedAt: clock.now(),
      });

      return {
        success: true,
        data: { ...stats, addressesChecked: opts.validateAddresses },
        message:
          `Scrubbed list ${listId}: ${stats.members} members, ${stats.duplicates} duplicates removed` +
          (opts.validateAddresses ? `, ${stats.verified} addresses verified, ${stats.unverified} unverified` : ""),
      };
    } catch (error: unknown) {
      return { success: false, error: thrownMessageOr(error, "Lead list scrubbing failed") };
    }
  },
};

const scoreBuyerInputSchema = z.object({
  leadId: z.number().describe("Buyer lead ID to score"),
  propertyId: z.number().optional().describe("Property ID for context"),
});

const scoreBuyerSkill: Skill = {
  id: "scoreBuyer",
  name: "Score Buyer",
  description: "Analyzes buyer's financial info, communication history, and intent to calculate qualification score",
  agentTypes: ["deals", "communications"],
  inputSchema: scoreBuyerInputSchema,
  costEstimate: "low",
  examples: [
    'scoreBuyer({ leadId: 123 })',
    'scoreBuyer({ leadId: 456, propertyId: 789 })',
  ],
  execute: async (params, context) => {
    try {
      const { leadId, propertyId } = scoreBuyerInputSchema.parse(params);
      
      const lead = await storage.getLead(context.organizationId, leadId);
      if (!lead) {
        return { success: false, error: "Lead not found" };
      }

      const conversations = await storage.getConversations(context.organizationId);
      const leadConversations = conversations.filter(c => c.leadId === leadId);
      
      const activities = await storage.getLeadActivities(context.organizationId, leadId);
      
      const prequalifications = await storage.getBuyerPrequalifications(context.organizationId);
      const prequal = prequalifications.find(p => p.leadId === leadId);

      let score = 50;
      const factors: { name: string; impact: number; reason: string }[] = [];

      if (prequal) {
        if (prequal.downPaymentAvailable && parseFloat(prequal.downPaymentAvailable) > 0) {
          score += 20;
          factors.push({ name: "Down Payment", impact: 20, reason: `Down payment available: $${prequal.downPaymentAvailable}` });
        }
        if (prequal.monthlyPaymentCapacity && parseFloat(prequal.monthlyPaymentCapacity) > 500) {
          score += 10;
          factors.push({ name: "Budget", impact: 10, reason: `Monthly payment capacity: $${prequal.monthlyPaymentCapacity}` });
        }
      }

      if (leadConversations.length > 3) {
        score += 10;
        factors.push({ name: "Engagement", impact: 10, reason: `${leadConversations.length} conversations` });
      } else if (leadConversations.length > 0) {
        score += 5;
        factors.push({ name: "Engagement", impact: 5, reason: `${leadConversations.length} conversation(s)` });
      }

      const responseActivities = activities.filter(a => 
        a.type === "email_replied" || a.type === "sms_replied" || a.type === "call_completed"
      );
      if (responseActivities.length > 2) {
        score += 10;
        factors.push({ name: "Responsiveness", impact: 10, reason: "Highly responsive to outreach" });
      }

      if (lead.source === "referral") {
        score += 10;
        factors.push({ name: "Source", impact: 10, reason: "Referral lead" });
      }

      score = Math.max(0, Math.min(100, score));
      
      let recommendation: "proceed" | "more_info" | "decline";
      let recommendationReason: string;
      
      if (score >= 70) {
        recommendation = "proceed";
        recommendationReason = "Strong buyer candidate with verified qualifications";
      } else if (score >= 40) {
        recommendation = "more_info";
        recommendationReason = "Promising but needs additional verification";
      } else {
        recommendation = "decline";
        recommendationReason = "Low qualification score, recommend focusing on other buyers";
      }

      return {
        success: true,
        data: {
          leadId,
          score,
          grade: score >= 80 ? "A" : score >= 60 ? "B" : score >= 40 ? "C" : score >= 20 ? "D" : "F",
          factors,
          recommendation,
          recommendationReason,
          hasPrequalification: !!prequal,
          conversationCount: leadConversations.length,
        },
        message: `Buyer score: ${score}/100 (${recommendation})`,
      };
    } catch (error: unknown) {
      return { success: false, error: thrownMessageOr(error, "Buyer scoring failed") };
    }
  },
};

const generateAdCopyInputSchema = z.object({
  propertyId: z.number().describe("Property ID to generate ad copy for"),
  style: z.enum(["story", "features", "investment"]).describe("Ad copy style"),
  sellerFinancingOffered: z
    .boolean()
    .optional()
    .describe("True only when the seller has said they offer owner financing on this property"),
});

const generateAdCopySkill: Skill = {
  id: "generateAdCopy",
  name: "Generate Ad Copy",
  description: "Generates compelling property ad copy in narrative story style or other formats",
  agentTypes: ["communications"],
  inputSchema: generateAdCopyInputSchema,
  costEstimate: "low",
  examples: [
    'generateAdCopy({ propertyId: 123, style: "story" })',
    'generateAdCopy({ propertyId: 456, style: "investment" })',
  ],
  execute: async (params, context) => {
    try {
      const { propertyId, style, sellerFinancingOffered } = generateAdCopyInputSchema.parse(params);
      // Financing terms are the seller's offer, never a default of the copy.
      const offersTerms = sellerFinancingOffered === true;
      
      const property = await storage.getProperty(context.organizationId, propertyId);
      if (!property) {
        return { success: false, error: "Property not found" };
      }

      const acreage = property.sizeAcres ? parseFloat(property.sizeAcres) : 0;
      const location = [property.city, property.county, property.state].filter(Boolean).join(", ");
      
      let headline = "";
      let description = "";
      let callToAction = "";

      if (style === "story") {
        headline = `Your Own Piece of ${property.state || "Paradise"} - ${acreage.toFixed(2)} Acres of Freedom`;
        description = `Picture this: You wake up to the sound of nature, step outside your door, and breathe in the fresh ${property.state || "country"} air. No neighbors in sight, just you and ${acreage.toFixed(2)} acres of your very own land in ${location || "a beautiful location"}.

This isn't just property—it's your escape from the chaos. Whether you're dreaming of a weekend retreat, a future homesite, or simply the peace of mind that comes with owning land, this is your opportunity.

${property.roadAccess ? `✓ Easy ${property.roadAccess} road access` : ""}
${property.utilities ? "✓ Utilities available nearby" : ""}
${property.zoning ? `✓ Zoned: ${property.zoning}` : ""}${offersTerms ? "\n\nThe seller offers owner financing — ask about the terms." : ""}`;
        callToAction = "Reply now to claim your piece of the American dream!";
      } else if (style === "features") {
        headline = `${acreage.toFixed(2)} Acres in ${property.county || property.state || "Prime Location"}${offersTerms ? " - Owner Financing Available" : ""}`;
        description = `Property Details:
• Size: ${acreage.toFixed(2)} acres
• Location: ${location || "Contact for details"}
${property.apn ? `• APN: ${property.apn}` : ""}
${property.roadAccess ? `• Road Access: ${property.roadAccess}` : ""}
${property.zoning ? `• Zoning: ${property.zoning}` : ""}
${property.terrain ? `• Terrain: ${property.terrain}` : ""}${offersTerms ? "\n\nOwner financing offered — ask about the terms." : ""}`;
        callToAction = "Contact us today for pricing and details!";
      } else {
        headline = `Investment Opportunity: ${acreage.toFixed(2)} Acres - ${property.county || property.state}`;
        description = `Land investment opportunity in ${location || "growing area"}.

${acreage.toFixed(2)} acres.

Suited to:
• Buy and hold investment
• Future development
• Portfolio diversification${offersTerms ? "\n\nOwner financing terms offered." : ""}`;
        callToAction = "Inquire now for details!";
      }

      return {
        success: true,
        data: {
          propertyId,
          style,
          headline,
          description,
          callToAction,
          fullAd: `${headline}\n\n${description}\n\n${callToAction}`,
          generatedAt: clock.now().toISOString(),
        },
        message: `Generated ${style} ad copy for property ${propertyId}`,
      };
    } catch (error: unknown) {
      return { success: false, error: thrownMessageOr(error, "Ad copy generation failed") };
    }
  },
};

const startCollectionSequenceInputSchema = z.object({
  noteId: z.number().describe("Note ID to enroll in collection sequence"),
  sequenceId: z.number().optional().describe("Collection sequence ID (uses default if not provided)"),
});

const startCollectionSequenceSkill: Skill = {
  id: "startCollectionSequence",
  name: "Start Collection Sequence",
  description: "Enrolls a note in a collection sequence and schedules the first reminder step",
  agentTypes: ["operations"],
  inputSchema: startCollectionSequenceInputSchema,
  costEstimate: "free",
  examples: [
    'startCollectionSequence({ noteId: 123 })',
    'startCollectionSequence({ noteId: 456, sequenceId: 789 })',
  ],
  execute: async (params, context) => {
    try {
      const { noteId, sequenceId } = startCollectionSequenceInputSchema.parse(params);
      
      const note = await storage.getNote(context.organizationId, noteId);
      if (!note) {
        return { success: false, error: "Note not found" };
      }

      let sequence;
      if (sequenceId) {
        sequence = await storage.getCollectionSequenceById(context.organizationId, sequenceId);
      } else {
        const sequences = await storage.getCollectionSequences(context.organizationId);
        sequence = sequences.find(s => s.isDefault);
      }

      if (!sequence) {
        return { 
          success: false, 
          error: sequenceId 
            ? "Collection sequence not found" 
            : "No default collection sequence configured" 
        };
      }

      const existingEnrollments = await storage.getCollectionEnrollments(context.organizationId);
      const alreadyEnrolled = existingEnrollments.find(
        e => e.noteId === noteId && e.status === "active"
      );

      if (alreadyEnrolled) {
        return {
          success: false,
          error: "Note is already enrolled in an active collection sequence",
        };
      }

      const enrollment = await storage.createCollectionEnrollment({
        organizationId: context.organizationId,
        sequenceId: sequence.id,
        noteId,
        status: "active",
        currentStep: 1,
        nextStepAt: clock.now(),
        startedAt: clock.now(),
      });

      return {
        success: true,
        data: {
          enrollmentId: enrollment.id,
          noteId,
          sequenceId: sequence.id,
          sequenceName: sequence.name,
          currentStep: 1,
          nextStepAt: enrollment.nextStepAt,
        },
        message: `Note ${noteId} enrolled in collection sequence "${sequence.name}"`,
      };
    } catch (error: unknown) {
      return { success: false, error: thrownMessageOr(error, "Failed to start collection sequence") };
    }
  },
};

const researchCountyInputSchema = z.object({
  state: z.string().describe("Two-letter state code"),
  county: z.string().describe("County name"),
});

const researchCountySkill: Skill = {
  id: "researchCounty",
  name: "Research County",
  description: "Gathers county office contact info, GIS availability, recording fees, and market data",
  agentTypes: ["research"],
  inputSchema: researchCountyInputSchema,
  costEstimate: "low",
  examples: [
    'researchCounty({ state: "TX", county: "Travis" })',
    'researchCounty({ state: "AZ", county: "Maricopa" })',
  ],
  execute: async (params, context) => {
    try {
      const { state, county } = researchCountyInputSchema.parse(params);
      const countyKey = `${state.toUpperCase()}-${county.replace(/\s+/g, "-").toUpperCase()}`;

      const existingResearch = await storage.getCountyResearch(state.toUpperCase(), county);
      
      const oneDayAgo = new Date(clock.nowMs() - 24 * 60 * 60 * 1000);
      if (existingResearch && existingResearch.createdAt && new Date(existingResearch.createdAt) > oneDayAgo) {
        return {
          success: true,
          data: existingResearch,
          message: `Retrieved cached research for ${county}, ${state}`,
        };
      }

      const research: Record<string, any> = {
        state: state.toUpperCase(),
        county,
        gisAvailable: false,
        gisUrl: null,
        assessorUrl: null,
        recorderUrl: null,
        recordingFees: null,
        marketData: null,
        researchedAt: clock.now().toISOString(),
      };

      try {
        const dataSources = await storage.getDataSources();
        const countyGisSources = dataSources.filter(
          ds => ds.category === "county_gis"
        );
        
        if (countyGisSources.length > 0) {
          research.gisAvailable = true;
          research.gisUrl = countyGisSources[0].apiUrl;
        }
      } catch {
        // Continue with what we have
      }

      research.countyInfo = {
        name: county,
        state: state.toUpperCase(),
        estimatedRecordingFee: "$30-$50 (verify with county)",
        typicalClosingTime: "2-4 weeks",
      };

      if (existingResearch) {
        await storage.updateCountyResearch(existingResearch.id, {
          hasOnlineMaps: research.gisAvailable,
          gisPortalUrl: research.gisUrl,
          marketNotes: JSON.stringify(research),
        });
      } else {
        await storage.createCountyResearch({
          state: state.toUpperCase(),
          county,
          hasOnlineMaps: research.gisAvailable,
          gisPortalUrl: research.gisUrl,
          marketNotes: JSON.stringify(research),
        });
      }

      return {
        success: true,
        data: research,
        message: `Research complete for ${county}, ${state}`,
      };
    } catch (error: unknown) {
      return { success: false, error: thrownMessageOr(error, "County research failed") };
    }
  },
};

// ============================================
// PHASE 4 SKILLS - Contracts, Closing, Collections
// ============================================

const prepareContractInputSchema = z.object({
  propertyId: z.number().describe("Property ID for the contract"),
  buyerId: z.number().describe("Buyer lead ID"),
  salePrice: z.number().describe("Sale price in dollars"),
  paymentType: z.enum(["cash", "terms"]).describe("Payment type: 'cash' or 'terms'"),
  downPayment: z.number().optional().describe("Down payment amount for terms deals"),
  monthlyPayment: z.number().optional().describe("Monthly payment amount for terms deals"),
  termMonths: z.number().optional().describe("Loan term in months for terms deals"),
});

const prepareContractSkill: Skill = {
  id: "prepareContract",
  name: "Prepare Contract",
  description: "Generates a purchase contract for a property deal",
  agentTypes: ["deals"],
  inputSchema: prepareContractInputSchema,
  costEstimate: "low",
  examples: [
    'prepareContract({ propertyId: 123, buyerId: 456, salePrice: 25000, paymentType: "cash" })',
    'prepareContract({ propertyId: 123, buyerId: 456, salePrice: 50000, paymentType: "terms", downPayment: 5000, monthlyPayment: 500, termMonths: 120 })',
  ],
  execute: async (params, context) => {
    try {
      const { propertyId, buyerId, salePrice, paymentType, downPayment, monthlyPayment, termMonths } = 
        prepareContractInputSchema.parse(params);

      const property = await storage.getProperty(context.organizationId, propertyId);
      if (!property) {
        return { success: false, error: "Property not found" };
      }

      const buyer = await storage.getLead(context.organizationId, buyerId);
      if (!buyer) {
        return { success: false, error: "Buyer not found" };
      }

      const org = await storage.getOrganization(context.organizationId);
      const companyName = org?.name || "Land Acquisition Co.";
      const today = clock.now().toLocaleDateString();
      const buyerName = `${buyer.firstName} ${buyer.lastName}`;
      const propertyAddress = property.address || "[Property Address]";
      const propertyLegal = property.legalDescription || `APN: ${property.apn || "N/A"}`;
      const countyState = `${property.county || ""}, ${property.state || ""}`.trim() || "[County, State]";

      let paymentTermsHtml = "";
      if (paymentType === "cash") {
        paymentTermsHtml = `
          <p><strong>Payment Terms:</strong> Cash at closing</p>
          <p><strong>Purchase Price:</strong> $${salePrice.toLocaleString()}</p>
          <p><strong>Closing Date:</strong> Within 30 days of contract execution</p>
        `;
      } else {
        const dp = downPayment || 0;
        const mp = monthlyPayment || 0;
        const term = termMonths || 60;
        paymentTermsHtml = `
          <p><strong>Payment Terms:</strong> Owner Financing</p>
          <p><strong>Purchase Price:</strong> $${salePrice.toLocaleString()}</p>
          <p><strong>Down Payment:</strong> $${dp.toLocaleString()} (due at closing)</p>
          <p><strong>Financed Amount:</strong> $${(salePrice - dp).toLocaleString()}</p>
          <p><strong>Monthly Payment:</strong> $${mp.toLocaleString()}</p>
          <p><strong>Term:</strong> ${term} months</p>
        `;
      }

      const contractHtml = `
<!DOCTYPE html>
<html>
<head>
  <title>Land Purchase Agreement</title>
  <style>
    body { font-family: Arial, sans-serif; line-height: 1.6; max-width: 800px; margin: 0 auto; padding: 20px; }
    h1 { text-align: center; border-bottom: 2px solid #333; padding-bottom: 10px; }
    .section { margin: 20px 0; }
    .signature-line { border-top: 1px solid #333; width: 250px; margin-top: 50px; padding-top: 5px; }
  </style>
</head>
<body>
  <h1>LAND PURCHASE AGREEMENT</h1>
  
  <div class="section">
    <p><strong>Date:</strong> ${today}</p>
    <p><strong>Seller:</strong> ${companyName}</p>
    <p><strong>Buyer:</strong> ${buyerName}</p>
  </div>

  <div class="section">
    <h2>Property Description</h2>
    <p><strong>Address:</strong> ${propertyAddress}</p>
    <p><strong>Location:</strong> ${countyState}</p>
    <p><strong>Legal Description:</strong> ${propertyLegal}</p>
    <p><strong>Acreage:</strong> ${property.sizeAcres || "N/A"} acres</p>
  </div>

  <div class="section">
    <h2>Purchase Terms</h2>
    ${paymentTermsHtml}
  </div>

  <div class="section">
    <h2>Terms and Conditions</h2>
    <ol>
      <li>Buyer agrees to purchase the property "as-is" in its current condition.</li>
      <li>Seller agrees to provide clear and marketable title.</li>
      <li>This agreement is contingent upon title verification.</li>
      <li>All closing costs shall be split equally unless otherwise agreed.</li>
      ${paymentType === "terms" ? "<li>Buyer agrees to maintain property insurance during the term of financing.</li>" : ""}
    </ol>
  </div>

  <div class="section">
    <h2>Signatures</h2>
    <div style="display: flex; justify-content: space-between;">
      <div>
        <div class="signature-line">Seller Signature</div>
        <p>${companyName}</p>
      </div>
      <div>
        <div class="signature-line">Buyer Signature</div>
        <p>${buyerName}</p>
      </div>
    </div>
  </div>
</body>
</html>
      `.trim();

      const summary = {
        propertyId,
        buyerId,
        buyerName,
        propertyAddress,
        salePrice,
        paymentType,
        downPayment: downPayment || 0,
        monthlyPayment: monthlyPayment || 0,
        termMonths: termMonths || 0,
        generatedAt: clock.now().toISOString(),
      };

      return {
        success: true,
        data: {
          contractHtml,
          summary,
        },
        message: `Contract prepared for ${buyerName} - $${salePrice.toLocaleString()} (${paymentType})`,
      };
    } catch (error: unknown) {
      return { success: false, error: thrownMessageOr(error, "Contract preparation failed") };
    }
  },
};

const generateClosingPacketInputSchema = z.object({
  dealId: z.number().describe("Deal ID to generate closing packet for"),
  includeDocuments: z.array(z.string()).optional().describe("List of documents to include: deed, contract, disclosure, etc."),
});

const generateClosingPacketSkill: Skill = {
  id: "generateClosingPacket",
  name: "Generate Closing Packet",
  description: "Creates a complete closing packet with all required documents for a deal",
  agentTypes: ["deals"],
  inputSchema: generateClosingPacketInputSchema,
  costEstimate: "low",
  examples: [
    'generateClosingPacket({ dealId: 123 })',
    'generateClosingPacket({ dealId: 456, includeDocuments: ["deed", "contract", "disclosure"] })',
  ],
  execute: async (params, context) => {
    try {
      const { dealId, includeDocuments } = generateClosingPacketInputSchema.parse(params);

      const deal = await storage.getDeal(context.organizationId, dealId);
      if (!deal) {
        return { success: false, error: "Deal not found" };
      }

      const defaultDocuments = ["deed", "contract", "disclosure", "affidavit", "closing_statement"];
      const documentsToInclude = includeDocuments && includeDocuments.length > 0 
        ? includeDocuments 
        : defaultDocuments;

      const documentList = documentsToInclude.map(doc => ({
        type: doc,
        name: doc.replace(/_/g, " ").replace(/\b\w/g, l => l.toUpperCase()),
        status: "pending" as const,
        required: ["deed", "contract"].includes(doc),
      }));

      const documents = documentsToInclude.map(doc => ({
        name: doc.replace(/_/g, " ").replace(/\b\w/g, l => l.toUpperCase()),
        type: doc,
      }));

      const packet = await storage.createClosingPacket({
        organizationId: context.organizationId,
        dealId,
        type: "standard",
        status: "pending",
        documents,
      });

      return {
        success: true,
        data: {
          packetId: packet.id,
          dealId,
          documentList,
          status: "pending",
          createdAt: packet.createdAt,
        },
        message: `Closing packet created for deal ${dealId} with ${documentList.length} documents`,
      };
    } catch (error: unknown) {
      return { success: false, error: thrownMessageOr(error, "Failed to generate closing packet") };
    }
  },
};

const processPayoffInputSchema = z.object({
  noteId: z.number().describe("Note ID to calculate payoff for"),
  effectiveDate: z.string().optional().describe("Payoff date (YYYY-MM-DD). Defaults to today in the lender's time zone; a past date is refused."),
});

/**
 * DEFECT-0100: this skill computed its own payoff — interest accrued from the
 * NEXT due date instead of the last payment, a 2–3% "early payoff discount"
 * that no note contains (a reduction of what the borrower owes, invented by
 * the agent), a 30-day validity the math does not support, stored in the
 * legacy `payoff_quotes` table. It now quotes through the same function as the
 * borrower portal: the canonical engine over the note's own payment ledger,
 * good through the payoff date, recorded in `note_payoff_quotes`. The
 * discount option is gone; a model asking for one is told there is none.
 */
const processPayoffSkill: Skill = {
  id: "processPayoff",
  name: "Process Payoff Quote",
  description:
    "Calculates a note's payoff amount through the canonical payoff engine and records the quote. Good through the payoff date only; applies no discount (a note carries none unless its terms say so).",
  agentTypes: ["operations"],
  inputSchema: processPayoffInputSchema,
  costEstimate: "free",
  examples: [
    'processPayoff({ noteId: 123 })',
    'processPayoff({ noteId: 456, effectiveDate: "2026-02-01" })',
  ],
  execute: async (params, context) => {
    try {
      const raw = (params ?? {}) as Record<string, unknown>;
      const { noteId, effectiveDate } = processPayoffInputSchema.parse(params);

      const note = await storage.getNote(context.organizationId, noteId);
      if (!note) {
        return { success: false, error: "Note not found" };
      }

      const { resolveOrgTimeZone, dayInZone } = await import("./form1098Batch");
      const { parseIsoDateUtc, isoDateUtc } = await import("./notePaymentMath");
      const { quoteServicedNotePayoff } = await import("./notes/servicedNotePayoff");

      const lenderTimeZone = await resolveOrgTimeZone(note.organizationId);
      const todayIso = dayInZone(clock.now(), lenderTimeZone) ?? isoDateUtc(clock.now());
      let payoffDate: Date;
      try {
        payoffDate = parseIsoDateUtc(effectiveDate ?? todayIso);
      } catch {
        return { success: false, error: "effectiveDate must be a valid ISO date (YYYY-MM-DD)" };
      }
      if (isoDateUtc(payoffDate) < todayIso) {
        return { success: false, error: "A payoff cannot be quoted for a past date" };
      }

      const borrower = note.borrowerId ? await storage.getLead(note.organizationId, note.borrowerId) : undefined;
      const payerName = borrower ? `${borrower.firstName ?? ""} ${borrower.lastName ?? ""}`.trim() || null : null;

      const { quote, row } = await quoteServicedNotePayoff({
        note,
        payoffDate,
        lenderTimeZone,
        channel: "operator_api",
        payerName,
        quotedByUserId: context.userId ?? null,
        provenance: "agent_skill:processPayoff",
      });

      const dollars = (cents: number) => Math.round(cents) / 100;
      const discountRequested = raw.includeEarlyPayoffDiscount === true;
      return {
        success: true,
        data: {
          quoteId: row.id,
          noteId,
          payoffAmount: dollars(quote.totalPayoffCents),
          breakdown: {
            principalBalance: dollars(quote.principalBalanceCents),
            accruedInterest: dollars(quote.accruedInterestCents),
            perDiemInterest: dollars(quote.perDiemInterestCents),
            daysAccrued: quote.daysAccrued,
            accrualStartDate: quote.accrualStartDate,
            dayCountConvention: quote.dayCountConvention,
          },
          goodThroughDate: quote.payoffDate,
          // From the assessed-fee ledger (ruling 2026-09-29 #6, DEFECT-0099).
          lateFeesOutstanding: dollars(quote.lateFeesOutstandingCents),
          lateFeesOutstandingNote: "Late fees assessed under the note and unpaid as of today; included in the payoff amount.",
          ...(discountRequested
            ? { discountNote: "No early-payoff discount was applied: the note carries no such term. Any concession is the lender's decision, made outside this quote." }
            : {}),
        },
        message: `Payoff quote recorded: $${dollars(quote.totalPayoffCents).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}, good through ${quote.payoffDate}`,
      };
    } catch (error: unknown) {
      return { success: false, error: thrownMessageOr(error, "Payoff calculation failed") };
    }
  },
};

const escalateDelinquencyInputSchema = z.object({
  noteId: z.number().describe("Note ID to escalate"),
  escalationType: z.enum(["reminder", "warning", "demand", "legal"]).describe("Type of escalation step"),
  sendNotification: z.boolean().optional().describe("Whether to send notification to borrower"),
});

const escalateDelinquencySkill: Skill = {
  id: "escalateDelinquency",
  name: "Escalate Delinquency",
  description: "Escalates a delinquent note to the next collection step",
  agentTypes: ["operations"],
  inputSchema: escalateDelinquencyInputSchema,
  costEstimate: "low",
  examples: [
    'escalateDelinquency({ noteId: 123, escalationType: "reminder" })',
    'escalateDelinquency({ noteId: 456, escalationType: "warning", sendNotification: true })',
  ],
  execute: async (params, context) => {
    try {
      const { noteId, escalationType, sendNotification } = escalateDelinquencyInputSchema.parse(params);

      const note = await storage.getNote(context.organizationId, noteId);
      if (!note) {
        return { success: false, error: "Note not found" };
      }

      const escalationTypeToLevel: Record<string, number> = {
        reminder: 1,
        warning: 2,
        demand: 3,
        legal: 4,
      };
      const escalationLevelToType: Record<number, string> = {
        0: "none",
        1: "reminder",
        2: "warning",
        3: "demand",
        4: "legal",
      };

      const existingEscalation = await storage.getDelinquencyEscalationByNote(context.organizationId, noteId);
      const previousLevel = existingEscalation?.escalationLevel || 0;
      const previousStep = escalationLevelToType[previousLevel] || "none";
      const newLevel = escalationTypeToLevel[escalationType] || 1;

      if (newLevel <= previousLevel && existingEscalation?.status === "active") {
        return { 
          success: false, 
          error: `Cannot escalate to ${escalationType} - already at ${previousStep}` 
        };
      }

      const nextActionMap: Record<string, string> = {
        reminder: "Send follow-up reminder in 7 days if no response",
        warning: "Issue demand letter in 14 days if no payment",
        demand: "Refer to legal counsel in 30 days if no resolution",
        legal: "Initiate foreclosure proceedings per state law",
      };

      if (existingEscalation) {
        await storage.updateDelinquencyEscalation(existingEscalation.id, context.organizationId, {
          status: "superseded",
        });
      }

      // No notification rail exists behind this skill (2026-09-02, spec §3d):
      // `sendNotification` used to be echoed back as `notificationSent: true`
      // and stamped a contact date the borrower never received. The
      // escalation record is real; the contact is not, so neither the row
      // nor the result may claim one. Borrower notices go out only through
      // the finance ladder, after the customer's tap.
      const escalation = await storage.createDelinquencyEscalation({
        organizationId: context.organizationId,
        noteId,
        escalationLevel: newLevel,
        status: "active",
        daysDelinquent: note.daysDelinquent || 0,
        amountDue: note.currentBalance || "0",
        nextAction: nextActionMap[escalationType],
      });

      return {
        success: true,
        data: {
          escalationId: escalation.id,
          noteId,
          previousStep,
          currentStep: escalationType,
          nextAction: nextActionMap[escalationType],
          notificationSent: false,
          notificationReason: sendNotification
            ? "No borrower notice was sent — this skill has no notification rail. Borrower reminders go out through the finance ladder after your tap."
            : "No notification requested.",
        },
        message: `Note ${noteId} escalated from ${previousStep} to ${escalationType}${sendNotification ? " (no notice sent — see notificationReason)" : ""}`,
      };
    } catch (error: unknown) {
      return { success: false, error: thrownMessageOr(error, "Escalation failed") };
    }
  },
};

const generateSwotReportInputSchema = z.object({
  propertyId: z.number().describe("Property ID to analyze"),
  includeMarketData: z.boolean().optional().describe("Include market comparable data in analysis"),
  includeEnvironmental: z.boolean().optional().describe("Include environmental risk assessment"),
});

const generateSwotReportSkill: Skill = {
  id: "generateSwotReport",
  name: "Generate SWOT Report",
  description: "Generates a SWOT analysis report for a property investment",
  agentTypes: ["research"],
  inputSchema: generateSwotReportInputSchema,
  costEstimate: "medium",
  examples: [
    'generateSwotReport({ propertyId: 123 })',
    'generateSwotReport({ propertyId: 456, includeMarketData: true, includeEnvironmental: true })',
  ],
  execute: async (params, context) => {
    try {
      const { propertyId, includeMarketData, includeEnvironmental } = generateSwotReportInputSchema.parse(params);

      const property = await storage.getProperty(context.organizationId, propertyId);
      if (!property) {
        return { success: false, error: "Property not found" };
      }

      const strengths: string[] = [];
      const weaknesses: string[] = [];
      const opportunities: string[] = [];
      const threats: string[] = [];
      // A field nobody filled in is unknown. It used to be listed as a
      // weakness ("Limited or no road access" for a parcel nobody checked).
      const unknown: string[] = [];

      const acreage = property.sizeAcres ? parseFloat(property.sizeAcres) : 0;
      if (!(acreage > 0)) unknown.push("lot size");
      else if (acreage >= 5) strengths.push("Good lot size for development or recreational use");
      else if (acreage < 1) weaknesses.push("Small lot size may limit use cases");
      
      if (property.roadAccess === "paved") strengths.push("Paved road access");
      else if (property.roadAccess === "gravel") strengths.push("Gravel road access");
      else if (property.roadAccess === "none") weaknesses.push("Limited or no road access");
      else if (!property.roadAccess) unknown.push("road access");

      if (property.utilities?.electric) strengths.push("Electric utilities available");
      else if (property.utilities?.electric === false) weaknesses.push("No electric utilities on site");
      else unknown.push("electric service");
      
      if (property.utilities?.water) strengths.push("Water utilities available");
      if (property.utilities?.sewer) strengths.push("Sewer connection available");

      if (property.zoning) {
        if (property.zoning.toLowerCase().includes("residential")) {
          opportunities.push("Residential development potential");
        }
        if (property.zoning.toLowerCase().includes("agricultural")) {
          opportunities.push("Agricultural or hobby farm use");
        }
      }

      opportunities.push("Owner financing can attract wider buyer pool");
      opportunities.push("Land values typically appreciate over time");

      threats.push("Market conditions can affect resale timeline");
      threats.push("Property tax increases over time");

      let marketData = null;
      if (includeMarketData && property.latitude && property.longitude) {
        try {
          const lat = parseFloat(property.latitude);
          const lng = parseFloat(property.longitude);
          const compsResult = await getPropertyComps(lat, lng, acreage, 5, {}, undefined, context.organizationId);
          if (compsResult.success && compsResult.marketAnalysis) {
            marketData = compsResult.marketAnalysis;
            if (compsResult.marketAnalysis.averagePricePerAcre) {
              opportunities.push(`Market avg: $${compsResult.marketAnalysis.averagePricePerAcre.toLocaleString()}/acre`);
            }
          }
        } catch {
          // Continue without market data
        }
      }

      let environmentalData = null;
      const answered = new Set<LookupCategory>();
      if (includeEnvironmental && property.latitude && property.longitude) {
        try {
          const lat = parseFloat(property.latitude);
          const lng = parseFloat(property.longitude);
          const categories: LookupCategory[] = ["flood_zone", "wetlands"];
          
          for (const category of categories) {
            try {
              const result = await dataSourceBroker.lookup(category, {
                latitude: lat,
                longitude: lng,
                state: property.state || undefined,
                county: property.county || undefined,
              });
              if (result.success && result.data) {
                answered.add(category);
                if (category === "flood_zone" && result.data.riskLevel === "high") {
                  threats.push("Located in high-risk flood zone");
                } else if (category === "flood_zone" && result.data.riskLevel === "low") {
                  strengths.push("Low flood risk");
                }
                if (category === "wetlands" && result.data.hasWetlands) {
                  weaknesses.push("Wetlands may restrict development");
                }
              }
            } catch {
              // Continue with other lookups
            }
          }
          if (answered.size > 0) environmentalData = { analyzed: true };
        } catch {
          // Continue without environmental data
        }
      }
      if (!answered.has("flood_zone")) unknown.push("flood zone");
      if (!answered.has("wetlands")) unknown.push("wetlands");

      // This report never compares the parcel's price with sales, so it cannot
      // say "buy". It used to print "Strong buy" from a count of strengths.
      const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
      const recommendation = [
        `Found ${count(strengths.length, "strength")}${strengths.length ? ` (${strengths.join(", ")})` : ""} and ${weaknesses.length === 1 ? "1 weakness" : `${weaknesses.length} weaknesses`}${weaknesses.length ? ` (${weaknesses.join(", ")})` : ""}.`,
        ...(unknown.length ? [`Unknown: ${unknown.join(", ")}.`] : []),
        "The price was not compared with sales, so this is not advice to buy.",
      ].join(" ");

      const report = await storage.createSwotReport({
        organizationId: context.organizationId,
        propertyId,
        strengths,
        weaknesses,
        opportunities,
        threats,
        recommendation,
        aiGenerated: true,
        notes: `Analysis included: ${marketData ? 'market data' : ''}${marketData && environmentalData ? ', ' : ''}${environmentalData ? 'environmental' : ''}`.trim() || undefined,
      });

      return {
        success: true,
        data: {
          reportId: report.id,
          propertyId,
          strengths,
          weaknesses,
          opportunities,
          threats,
          recommendation,
          unknown,
          marketData,
          environmentalData,
          generatedAt: report.createdAt,
        },
        message: `SWOT report generated for property ${propertyId}: ${recommendation}`,
      };
    } catch (error: unknown) {
      return { success: false, error: thrownMessageOr(error, "SWOT report generation failed") };
    }
  },
};

// ============================================
// GIS DATA LOOKUP SKILLS
// ============================================

const propertyEnrichmentService = new PropertyEnrichmentService();

const gisPropertyEnrichmentInputSchema = z.object({
  latitude: z.number().describe("Property latitude"),
  longitude: z.number().describe("Property longitude"),
  state: z.string().optional().describe("Two-letter state code"),
  county: z.string().optional().describe("County name"),
  categories: z.array(z.enum([
    "flood_zone", "wetlands", "soil", "environmental", 
    "infrastructure", "wildfire_hazard", "fema_nri", "demographics",
    "public_lands", "transportation", "water_resources"
  ])).optional().describe("Specific data categories to lookup"),
});

const gisPropertyEnrichmentSkill: Skill = {
  id: "gis_property_enrichment",
  name: "GIS Property Enrichment",
  description: "Get comprehensive property intelligence using coordinates - includes flood zones, wetlands, soil, environmental hazards, infrastructure, demographics, and more from 6,797+ GIS sources",
  agentTypes: ["research"],
  inputSchema: gisPropertyEnrichmentInputSchema,
  costEstimate: "free",
  examples: [
    'gis_property_enrichment({ latitude: 30.2672, longitude: -97.7431 })',
    'gis_property_enrichment({ latitude: 30.2672, longitude: -97.7431, state: "TX", county: "Travis", categories: ["flood_zone", "infrastructure"] })',
  ],
  execute: async (params, context) => {
    try {
      const { latitude, longitude, state, county, categories } = gisPropertyEnrichmentInputSchema.parse(params);
      
      const result = await propertyEnrichmentService.enrichByCoordinates(latitude, longitude, {
        state,
        county,
        categories: categories as LookupCategory[] | undefined,
        forceRefresh: false,
      });
      
      return {
        success: true,
        data: result,
        message: `Property enrichment complete for (${latitude}, ${longitude}) in ${result.lookupTimeMs}ms`,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: thrownMessageOr(error, "GIS property enrichment failed"),
      };
    }
  },
};

const gisFloodLookupInputSchema = z.object({
  latitude: z.number().describe("Property latitude"),
  longitude: z.number().describe("Property longitude"),
  state: z.string().optional().describe("Two-letter state code"),
  county: z.string().optional().describe("County name"),
});

const gisFloodLookupSkill: Skill = {
  id: "gis_flood_lookup",
  name: "GIS Flood Zone Lookup",
  description: "Check FEMA flood zones for a location - returns flood zone designation, risk level, and insurance requirements",
  agentTypes: ["research"],
  inputSchema: gisFloodLookupInputSchema,
  costEstimate: "free",
  examples: [
    'gis_flood_lookup({ latitude: 30.2672, longitude: -97.7431 })',
    'gis_flood_lookup({ latitude: 29.7604, longitude: -95.3698, state: "TX", county: "Harris" })',
  ],
  execute: async (params, context) => {
    try {
      const { latitude, longitude, state, county } = gisFloodLookupInputSchema.parse(params);
      
      const result = await dataSourceBroker.lookup("flood_zone", {
        latitude,
        longitude,
        state,
        county,
      });
      
      if (!result.success) {
        return {
          success: false,
          error: "Flood zone lookup failed",
          data: { fallbacksUsed: result.fallbacksUsed },
        };
      }
      
      return {
        success: true,
        data: {
          floodZone: result.data.zone,
          riskLevel: result.data.riskLevel,
          insuranceRequired: result.data.riskLevel === "high",
          source: result.source.title,
          fromCache: result.fromCache,
          lookupTimeMs: result.lookupTimeMs,
          rawData: result.data,
        },
        message: `Flood zone: ${result.data.zone || "Unknown"}, Risk: ${result.data.riskLevel || "Unknown"}`,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: thrownMessageOr(error, "Flood zone lookup failed"),
      };
    }
  },
};

const gisEnvironmentalLookupInputSchema = z.object({
  latitude: z.number().describe("Property latitude"),
  longitude: z.number().describe("Property longitude"),
  state: z.string().optional().describe("Two-letter state code"),
  county: z.string().optional().describe("County name"),
});

const gisEnvironmentalLookupSkill: Skill = {
  id: "gis_environmental_lookup",
  name: "GIS Environmental Lookup",
  description: "Check EPA's Toxics Release Inventory for facilities near a location. It does not check Superfund sites, brownfields or air quality",
  agentTypes: ["research"],
  inputSchema: gisEnvironmentalLookupInputSchema,
  costEstimate: "free",
  examples: [
    'gis_environmental_lookup({ latitude: 30.2672, longitude: -97.7431 })',
    'gis_environmental_lookup({ latitude: 40.7128, longitude: -74.0060, state: "NY", county: "New York" })',
  ],
  execute: async (params, context) => {
    try {
      const { latitude, longitude, state, county } = gisEnvironmentalLookupInputSchema.parse(params);
      
      const result = await dataSourceBroker.lookup("environmental", {
        latitude,
        longitude,
        state,
        county,
      });
      
      if (!result.success) {
        return {
          success: false,
          error: "Environmental lookup failed",
          data: { fallbacksUsed: result.fallbacksUsed },
        };
      }
      
      // The source is EPA's Toxics Release Inventory. It was reported here as
      // "N Superfund site(s) nearby", a list this lookup never reads.
      const facilities = Array.isArray(result.data.superfundSites) ? result.data.superfundSites : null;
      const riskLevel = facilities ? result.data.riskLevel || "unknown" : "unknown";
      
      return {
        success: true,
        data: {
          riskLevel,
          toxicReleaseFacilities: facilities,
          toxicReleaseFacilityCount: facilities?.length ?? null,
          superfundSitesChecked: false,
          source: result.source.title,
          fromCache: result.fromCache,
          lookupTimeMs: result.lookupTimeMs,
          rawData: result.data,
        },
        message: facilities
          ? `EPA Toxics Release Inventory: ${facilities.length} facilities within 3 miles. Superfund sites were not checked`
          : "EPA gave no facility answer for this location",
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: thrownMessageOr(error, "Environmental lookup failed"),
      };
    }
  },
};

const gisInfrastructureLookupInputSchema = z.object({
  latitude: z.number().describe("Property latitude"),
  longitude: z.number().describe("Property longitude"),
  state: z.string().optional().describe("Two-letter state code"),
  county: z.string().optional().describe("County name"),
});

const gisInfrastructureLookupSkill: Skill = {
  id: "gis_infrastructure_lookup",
  name: "GIS Infrastructure Lookup",
  description: "Find nearby hospitals, fire stations, schools, airports, and other critical infrastructure from HIFLD and other federal sources",
  agentTypes: ["research"],
  inputSchema: gisInfrastructureLookupInputSchema,
  costEstimate: "free",
  examples: [
    'gis_infrastructure_lookup({ latitude: 30.2672, longitude: -97.7431 })',
    'gis_infrastructure_lookup({ latitude: 34.0522, longitude: -118.2437, state: "CA", county: "Los Angeles" })',
  ],
  execute: async (params, context) => {
    try {
      const { latitude, longitude, state, county } = gisInfrastructureLookupInputSchema.parse(params);
      
      const result = await dataSourceBroker.lookup("infrastructure", {
        latitude,
        longitude,
        state,
        county,
      });
      
      if (!result.success) {
        return {
          success: false,
          error: "Infrastructure lookup failed",
          data: { fallbacksUsed: result.fallbacksUsed },
        };
      }
      
      const infrastructure = {
        hospitals: result.data.hospitals || { count: 0 },
        fireStations: result.data.fireStations || { count: 0 },
        schools: result.data.schools || { count: 0 },
        airports: result.data.airports || { count: 0 },
        policeStations: result.data.policeStations || { count: 0 },
      };
      
      return {
        success: true,
        data: {
          ...infrastructure,
          source: result.source.title,
          fromCache: result.fromCache,
          lookupTimeMs: result.lookupTimeMs,
          rawData: result.data,
        },
        message: `Found ${infrastructure.hospitals.count} hospitals, ${infrastructure.fireStations.count} fire stations, ${infrastructure.schools.count} schools nearby`,
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: thrownMessageOr(error, "Infrastructure lookup failed"),
      };
    }
  },
};

const gisHazardsLookupInputSchema = z.object({
  latitude: z.number().describe("Property latitude"),
  longitude: z.number().describe("Property longitude"),
  state: z.string().optional().describe("Two-letter state code"),
  county: z.string().optional().describe("County name"),
});

const gisHazardsLookupSkill: Skill = {
  id: "gis_hazards_lookup",
  name: "GIS Natural Hazards Lookup",
  description: "Check natural hazards including earthquake risk, wildfire zones, tornado frequency, hurricane exposure, and other natural disaster risks",
  agentTypes: ["research"],
  inputSchema: gisHazardsLookupInputSchema,
  costEstimate: "free",
  examples: [
    'gis_hazards_lookup({ latitude: 34.0522, longitude: -118.2437 })',
    'gis_hazards_lookup({ latitude: 37.7749, longitude: -122.4194, state: "CA", county: "San Francisco" })',
  ],
  execute: async (params, context) => {
    try {
      const { latitude, longitude, state, county } = gisHazardsLookupInputSchema.parse(params);
      
      const where = { latitude, longitude, state, county };
      const [index, fireMap] = await Promise.all([
        dataSourceBroker.lookup("fema_nri", where),
        dataSourceBroker.lookup("wildfire_hazard", where),
      ]);
      const rated = index.success ? index.data : {};
      const { earthquakeRisk, wildfireRisk } = earthquakeAndWildfire({
        earthquakeRating: rated.earthquakeRisk,
        wildfireRating: rated.wildfireRisk,
        whpClass: fireMap.success ? fireMap.data?.whpClass : null,
      });
      const hazards = {
        earthquakeRisk: earthquakeRisk ?? "unknown",
        wildfireRisk: wildfireRisk ?? "unknown",
        tornadoRisk: ratingLevel(rated.tornadoRisk) ?? "unknown",
        hurricaneRisk: ratingLevel(rated.hurricaneRisk) ?? "unknown",
        landslideRisk: ratingLevel(rated.landslideRisk) ?? "unknown",
      };
      const named = (level: string) =>
        Object.entries(hazards).filter(([, l]) => l === level).map(([hazard]) => hazard.replace("Risk", ""));
      const highRisks = named("high");
      const notRated = named("unknown");
      if (notRated.length === Object.keys(hazards).length) {
        return {
          success: false,
          error: "Natural hazards lookup failed",
          data: { fallbacksUsed: [...index.fallbacksUsed, ...fireMap.fallbacksUsed] },
        };
      }

      return {
        success: true,
        data: {
          ...hazards,
          highRiskHazards: highRisks,
          notRated,
          basis: "FEMA rates the county, not the parcel. Wildfire is the Forest Service map at the parcel when it answers.",
          source: [index.success && "FEMA National Risk Index", fireMap.success && "USFS Wildfire Hazard Potential"].filter(Boolean).join(", "),
          fromCache: index.fromCache && fireMap.fromCache,
          lookupTimeMs: Math.max(index.lookupTimeMs, fireMap.lookupTimeMs),
          rawData: { femaNri: index.success ? index.data : null, wildfireHazard: fireMap.success ? fireMap.data : null },
        },
        message:
          (highRisks.length > 0 ? `High risk for: ${highRisks.join(", ")}.` : "No high rating among the hazards that were rated.") +
          (notRated.length > 0 ? ` No rating for: ${notRated.join(", ")}.` : ""),
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: thrownMessageOr(error, "Natural hazards lookup failed"),
      };
    }
  },
};

// Browser Automation Skill for Research Agent
const browserAutomationInputSchema = z.object({
  templateName: z.string().optional().describe("Name of automation template to use (e.g., 'County Assessor Lookup')"),
  url: z.string().optional().describe("Direct URL to navigate to for simple research"),
  actions: z.array(z.object({
    action: z.enum(["navigate", "click", "type", "screenshot", "extract", "wait", "scroll"]),
    selector: z.string().optional(),
    value: z.string().optional(),
    waitTime: z.number().optional(),
    extractAs: z.string().optional(),
    description: z.string(),
  })).optional().describe("Custom automation steps to execute"),
  inputData: z.record(z.string(), z.any()).optional().describe("Template input variables (e.g., apn, county)"),
  captureScreenshot: z.boolean().optional().default(true).describe("Whether to capture a screenshot"),
});

const browserResearchSkill: Skill = {
  id: "browserResearch",
  name: "Browser Research",
  description: "Performs automated web research by navigating county websites, public records, and other sources that require browser interaction",
  agentTypes: ["research"],
  inputSchema: browserAutomationInputSchema,
  costEstimate: "medium",
  examples: [
    'browserResearch({ url: "https://assessor.county.gov/search", captureScreenshot: true })',
    'browserResearch({ templateName: "County Assessor Lookup", inputData: { apn: "123-456", assessorUrl: "https://..." } })',
  ],
  execute: async (params, context) => {
    try {
      const { templateName, url, actions, inputData, captureScreenshot } = browserAutomationInputSchema.parse(params);
      
      const browserAutomation = await import("./browserAutomation");
      
      if (url && !templateName) {
        const result = await browserAutomation.executeAdHocAutomation(context.organizationId, {
          name: `AI Research: ${url.substring(0, 50)}...`,
          url,
          actions: actions?.map((a, i) => ({
            order: i + 1,
            action: a.action as any,
            selector: a.selector,
            value: a.value,
            waitTime: a.waitTime,
            extractAs: a.extractAs,
            description: a.description,
          })),
          captureScreenshot: captureScreenshot !== false,
        });
        
        return {
          success: result.success,
          data: {
            outputData: result.outputData,
            screenshotCount: result.screenshots.length,
            executionTimeMs: result.executionTimeMs,
            screenshots: result.screenshots.slice(0, 3).map(s => ({
              name: s.name,
              capturedAt: s.capturedAt,
              dataUrl: s.data,
            })),
          },
          error: result.error,
          message: result.success 
            ? `Research completed in ${result.executionTimeMs}ms with ${result.screenshots.length} screenshot(s). Screenshot data is available in the screenshots array.`
            : `Research failed: ${result.error}`,
        };
      }
      
      if (templateName) {
        const templates = await browserAutomation.getSystemTemplates();
        const orgTemplates = await browserAutomation.getOrganizationTemplates(context.organizationId);
        const allTemplates = [...templates, ...orgTemplates];
        
        const matchedTemplate = allTemplates.find(
          t => t.name.toLowerCase().includes(templateName.toLowerCase())
        );
        
        if (!matchedTemplate) {
          return {
            success: false,
            error: `Template not found: ${templateName}. Available: ${allTemplates.map(t => t.name).join(", ")}`,
          };
        }
        
        const job = await browserAutomation.createJob(context.organizationId, {
          templateId: matchedTemplate.id,
          name: `AI Research: ${matchedTemplate.name}`,
          inputData: inputData || {},
          triggeredByUserId: context.userId,
        });
        
        const result = await browserAutomation.executeJob(job.id);
        
        return {
          success: result.success,
          data: {
            jobId: job.id,
            templateUsed: matchedTemplate.name,
            outputData: result.outputData,
            extractedData: result.outputData,
            screenshotCount: result.screenshots.length,
            executionTimeMs: result.executionTimeMs,
            screenshots: result.screenshots.slice(0, 3).map(s => ({
              name: s.name,
              capturedAt: s.capturedAt,
              dataUrl: s.data,
            })),
          },
          error: result.error,
          errorDetails: result.errorDetails,
          message: result.success 
            ? `Template "${matchedTemplate.name}" executed successfully in ${result.executionTimeMs}ms. Extracted data and screenshots are available.`
            : `Template execution failed: ${result.error}`,
        };
      }
      
      return {
        success: false,
        error: "Either 'url' or 'templateName' must be provided",
      };
    } catch (error: unknown) {
      return {
        success: false,
        error: thrownMessageOr(error, "Browser research failed"),
      };
    }
  },
};

// ============================================
// PAX HIGH-VALUE LAND INVESTING SKILLS
// ============================================

const scoreLeadInputSchema = z.object({
  leadId: z.number().describe("Lead ID to score"),
});

const scoreLeadSkill: Skill = {
  id: "scoreLead",
  name: "Score This Lead",
  description: "Runs AI lead scoring on demand for any lead — evaluates motivation, property value, engagement history, and contact quality to produce a 0–100 score with grade and recommended next action",
  agentTypes: ["research", "deals", "communications"],
  inputSchema: scoreLeadInputSchema,
  costEstimate: "low",
  examples: [
    'scoreLead({ leadId: 42 })',
    'scoreLead({ leadId: 101 })',
  ],
  execute: async (params, context) => {
    try {
      const { leadId } = scoreLeadInputSchema.parse(params);

      const lead = await storage.getLead(context.organizationId, leadId);
      if (!lead) {
        return { success: false, error: "Lead not found" };
      }

      const activities = await storage.getLeadActivities(context.organizationId, leadId);

      let score = 40;
      const factors: { name: string; impact: number; reason: string }[] = [];

      // Motivation signals from status.
      //
      // A `lead.status === "motivated"` branch worth +20 sat above this one
      // and was UNREACHABLE: `motivated` is not a member of LEAD_STATUSES and
      // nothing has ever written it. It is deleted rather than repaired
      // because there is no canonical status that means it — seller motivation
      // is a SCORE (sellerMotivationEngine), not a funnel state, and inventing
      // a status for it would put a second, competing vocabulary in the same
      // column.
      if (lead.status === "interested") {
        score += 10;
        factors.push({ name: "Motivation", impact: 10, reason: "Lead marked as interested" });
      }

      // Contact quality
      if (lead.email) {
        score += 5;
        factors.push({ name: "Email Available", impact: 5, reason: "Has email address" });
      }
      if (lead.phone) {
        score += 5;
        factors.push({ name: "Phone Available", impact: 5, reason: "Has phone number" });
      }

      // Engagement — replies and calls beat passive sends
      const responses = activities.filter(a =>
        a.type === "email_replied" || a.type === "sms_replied" || a.type === "call_completed"
      );
      if (responses.length >= 3) {
        score += 20;
        factors.push({ name: "Engagement", impact: 20, reason: `${responses.length} response events` });
      } else if (responses.length >= 1) {
        score += 10;
        factors.push({ name: "Engagement", impact: 10, reason: `${responses.length} response event(s)` });
      }

      // Recency — contacted in last 14 days is a positive signal
      const daysSinceContact = lead.lastContactedAt
        ? Math.floor((clock.nowMs() - new Date(lead.lastContactedAt).getTime()) / 86_400_000)
        : 999;
      if (daysSinceContact <= 7) {
        score += 10;
        factors.push({ name: "Recency", impact: 10, reason: "Contacted within last 7 days" });
      } else if (daysSinceContact > 30) {
        score -= 10;
        factors.push({ name: "Recency", impact: -10, reason: `Not contacted in ${daysSinceContact} days` });
      }

      // Source quality
      if (lead.source === "referral") {
        score += 10;
        factors.push({ name: "Source", impact: 10, reason: "Referral — higher conversion rate" });
      } else if (lead.source === "inbound") {
        score += 5;
        factors.push({ name: "Source", impact: 5, reason: "Inbound — self-motivated" });
      }

      score = Math.max(0, Math.min(100, score));
      const grade = score >= 80 ? "A" : score >= 60 ? "B" : score >= 40 ? "C" : "D";

      let nextAction: string;
      if (score >= 70) nextAction = "Call immediately — high-probability seller";
      else if (score >= 50) nextAction = "Send personalized follow-up and schedule call";
      else nextAction = "Add to nurture sequence and revisit in 2 weeks";

      return {
        success: true,
        data: { leadId, leadName: `${lead.firstName ?? ""} ${lead.lastName ?? ""}`, score, grade, factors, nextAction },
        message: `Lead score: ${score}/100 (${grade}) — ${nextAction}`,
      };
    } catch (error: unknown) {
      return { success: false, error: thrownMessageOr(error, "Lead scoring failed") };
    }
  },
};

const draftOfferLetterInputSchema = z.object({
  propertyId: z.number().describe("Property ID to generate the offer letter for"),
  leadId: z.number().optional().describe("Seller lead ID (optional — used for personalisation)"),
  offerPrice: z.number().describe("Offer price in dollars"),
  tone: z.enum(["professional", "friendly", "urgent"]).optional().describe("Letter tone"),
});

const draftOfferLetterSkill: Skill = {
  id: "draftOfferLetter",
  name: "Draft Offer Letter",
  description: "Generates a professional purchase offer letter for a property, personalised to the seller, with offer price, standard contingencies, and a response deadline",
  agentTypes: ["deals", "communications"],
  inputSchema: draftOfferLetterInputSchema,
  costEstimate: "low",
  examples: [
    'draftOfferLetter({ propertyId: 55, offerPrice: 12000 })',
    'draftOfferLetter({ propertyId: 55, leadId: 42, offerPrice: 18500, tone: "friendly" })',
  ],
  execute: async (params, context) => {
    try {
      const { propertyId, leadId, offerPrice, tone } = draftOfferLetterInputSchema.parse(params);

      const property = await storage.getProperty(context.organizationId, propertyId);
      if (!property) {
        return { success: false, error: "Property not found" };
      }

      const lead = leadId ? await storage.getLead(context.organizationId, leadId) : null;
      const sellerName = lead ? `${sanitizePromptInline(lead.firstName ?? "")} ${sanitizePromptInline(lead.lastName ?? "")}` : "Property Owner";

      const toneGuide =
        tone === "friendly"
          ? "warm and approachable, like you are talking to a neighbour"
          : tone === "urgent"
          ? "professional but time-sensitive, highlighting that the offer window is limited"
          : "professional and formal";

      const { requireOpenAIClient } = await import("../utils/openaiClient");
      const openai = requireOpenAIClient();

      const prompt = `Write a land purchase offer letter. Be ${toneGuide}.

Seller: ${sellerName}
Property: ${sanitizePromptInline(property.address || "the property")}, ${property.county ? property.county + " County, " : ""}${property.state || ""}
APN: ${property.apn || "N/A"}
Acreage: ${(property as any).sizeAcres || "N/A"} acres
Offer Price: $${offerPrice.toLocaleString()}
Payment Terms: All-cash, 30-day closing

Include:
1. A warm opening that acknowledges the seller
2. Clear offer terms (price, payment method, closing timeline)
3. Two standard contingencies (clear title, satisfactory survey)
4. A response deadline 10 days from today
5. Professional closing and signature block for [Buyer Company]

Do not include legal advice disclaimers inside the letter body. Keep it under 350 words.`;

      const response = await meteredChatCompletion(openai, {
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        max_tokens: 800,
      }, { taskType: "agent_skill", orgId: context.organizationId, origin: "customer" });

      const offerLetter = response.choices[0]?.message?.content || "";

      return {
        success: true,
        data: { propertyId, leadId, offerPrice, tone: tone || "professional", offerLetter, generatedAt: clock.now().toISOString() },
        message: `Offer letter drafted for $${offerPrice.toLocaleString()} on ${property.address || `Property #${propertyId}`}`,
      };
    } catch (error: unknown) {
      return { success: false, error: thrownMessageOr(error, "Offer letter generation failed") };
    }
  },
};

const analyzeNoteInputSchema = z.object({
  noteId: z.number().describe("Seller note (finance note) ID to analyse"),
});

const analyzeNoteSkill: Skill = {
  id: "analyzeNote",
  name: "Analyze This Note",
  description: "Performs a financial health check on a seller note — calculates yield, remaining balance, payment status, delinquency risk, and provides a portfolio health rating",
  agentTypes: ["operations", "research", "deals"],
  inputSchema: analyzeNoteInputSchema,
  costEstimate: "free",
  examples: [
    'analyzeNote({ noteId: 7 })',
    'analyzeNote({ noteId: 23 })',
  ],
  execute: async (params, context) => {
    try {
      const { noteId } = analyzeNoteInputSchema.parse(params);

      // By id (DEFECT-0171): an older note read "Note not found".
      const note = await storage.getNote(context.organizationId, noteId);
      if (!note) {
        return { success: false, error: "Note not found" };
      }

      const principal = parseFloat(note.originalPrincipal?.toString() || "0");
      const interestRate = parseFloat(note.interestRate?.toString() || "0");
      const termMonths = note.termMonths || 0;
      const monthlyPayment = parseFloat(note.monthlyPayment?.toString() || "0");

      // Monthly interest rate
      const monthlyRate = interestRate / 100 / 12;

      // Remaining balance estimate based on payments made
      const startDate = note.startDate ? new Date(note.startDate) : clock.now();
      const monthsElapsed = Math.floor(
        (clock.nowMs() - startDate.getTime()) / (1000 * 60 * 60 * 24 * 30.44)
      );
      const monthsRemaining = Math.max(0, termMonths - monthsElapsed);

      let remainingBalance = 0;
      if (monthlyRate > 0 && monthsRemaining > 0) {
        remainingBalance =
          monthlyPayment *
          ((1 - Math.pow(1 + monthlyRate, -monthsRemaining)) / monthlyRate);
      } else {
        remainingBalance = monthlyPayment * monthsRemaining;
      }

      // Yield (annualised return on remaining principal)
      const yield_ = remainingBalance > 0 ? ((monthlyPayment * 12 - (remainingBalance * (interestRate / 100))) / remainingBalance) * 100 : interestRate;

      // Delinquency
      const today = clock.now();
      const nextPayment = note.nextPaymentDate ? new Date(note.nextPaymentDate) : null;
      const daysPastDue = nextPayment && nextPayment < today
        ? Math.floor((today.getTime() - nextPayment.getTime()) / 86_400_000)
        : 0;

      let healthRating: "Excellent" | "Good" | "Watch" | "At Risk" | "Delinquent";
      if (daysPastDue >= 30) healthRating = "Delinquent";
      else if (daysPastDue >= 1) healthRating = "At Risk";
      else if (note.status !== "active") healthRating = "Watch";
      else if (monthsRemaining <= 6) healthRating = "Good";
      else healthRating = "Excellent";

      return {
        success: true,
        data: {
          noteId,
          status: note.status,
          principal,
          interestRate,
          termMonths,
          monthlyPayment,
          monthsElapsed,
          monthsRemaining,
          remainingBalance: Math.round(remainingBalance),
          estimatedYield: Math.round(yield_ * 10) / 10,
          daysPastDue,
          nextPaymentDate: note.nextPaymentDate,
          healthRating,
        },
        message: `Note #${noteId} — ${healthRating} | Remaining: $${Math.round(remainingBalance).toLocaleString()} | Yield: ~${Math.round(yield_ * 10) / 10}% | ${monthsRemaining} months left`,
      };
    } catch (error: unknown) {
      return { success: false, error: thrownMessageOr(error, "Note analysis failed") };
    }
  },
};

const suggestFollowUpInputSchema = z.object({
  leadId: z.number().describe("Lead ID to generate follow-up suggestion for"),
});

const suggestFollowUpSkill: Skill = {
  id: "suggestFollowUp",
  name: "Suggest Follow-Up",
  description: "Analyses a lead's full history (messages, activities, last contact, status) and recommends the best next follow-up action — channel, timing, message approach, and goal",
  agentTypes: ["communications", "deals"],
  inputSchema: suggestFollowUpInputSchema,
  costEstimate: "low",
  examples: [
    'suggestFollowUp({ leadId: 42 })',
    'suggestFollowUp({ leadId: 99 })',
  ],
  execute: async (params, context) => {
    try {
      const { leadId } = suggestFollowUpInputSchema.parse(params);

      const lead = await storage.getLead(context.organizationId, leadId);
      if (!lead) {
        return { success: false, error: "Lead not found" };
      }

      const activities = await storage.getLeadActivities(context.organizationId, leadId);
      const conversations = await storage.getConversations(context.organizationId);
      const leadConversations = conversations.filter(c => c.leadId === leadId);

      const daysSinceContact = lead.lastContactedAt
        ? Math.floor((clock.nowMs() - new Date(lead.lastContactedAt).getTime()) / 86_400_000)
        : null;

      const recentReplies = activities.filter(a =>
        (a.type === "email_replied" || a.type === "sms_replied" || a.type === "call_completed") &&
        a.createdAt != null &&
        new Date(a.createdAt) > new Date(clock.nowMs() - 30 * 86_400_000)
      );

      const { requireOpenAIClient } = await import("../utils/openaiClient");
      const openai = requireOpenAIClient();

      const prompt = `You are a land investing expert. Recommend the best next follow-up action for this lead.

Lead: ${sanitizePromptInline(lead.firstName ?? "")} ${sanitizePromptInline(lead.lastName ?? "")}
Status: ${lead.status}
Source: ${lead.source || "unknown"}
Days since last contact: ${daysSinceContact !== null ? daysSinceContact : "never contacted"}
Recent replies (last 30 days): ${recentReplies.length}
Total conversations: ${leadConversations.length}
Total activities: ${activities.length}
Has email: ${!!lead.email}
Has phone: ${!!lead.phone}

Return a JSON object with:
- channel: "email" | "sms" | "call" | "voicemail"
- timing: e.g. "Today", "Within 3 days", "Next Monday morning"
- messageApproach: 1-2 sentences describing tone and angle
- goal: what outcome to aim for in this touchpoint
- suggestedSubject: (email only) a compelling subject line
- suggestedOpener: first sentence of the message

Be specific and actionable.`;

      const response = await meteredChatCompletion(openai, {
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        max_tokens: 400,
        response_format: { type: "json_object" },
      }, { taskType: "agent_skill", orgId: context.organizationId, origin: "customer" });

      let suggestion: Record<string, any> = {};
      try {
        suggestion = JSON.parse(response.choices[0]?.message?.content || "{}");
      } catch {
        suggestion = { messageApproach: response.choices[0]?.message?.content || "" };
      }

      return {
        success: true,
        data: {
          leadId,
          leadName: `${lead.firstName ?? ""} ${lead.lastName ?? ""}`,
          daysSinceContact,
          ...suggestion,
        },
        message: `Follow-up suggestion for ${lead.firstName ?? ""}: ${suggestion.channel || "email"} — ${suggestion.timing || "as soon as possible"}`,
      };
    } catch (error: unknown) {
      return { success: false, error: thrownMessageOr(error, "Follow-up suggestion failed") };
    }
  },
};

const marketAnalysisInputSchema = z.object({
  state: z.string().describe("Two-letter state code (e.g. TX, AZ)"),
  county: z.string().describe("County name (e.g. Travis, Maricopa)"),
});

const marketAnalysisSkill: Skill = {
  id: "marketAnalysis",
  name: "Market Analysis",
  description: "Summarises land market conditions for a given county — average price per acre, demand signals, best use types, competition level, and a buy/hold/avoid recommendation",
  agentTypes: ["research", "deals"],
  inputSchema: marketAnalysisInputSchema,
  costEstimate: "low",
  examples: [
    'marketAnalysis({ state: "TX", county: "Bastrop" })',
    'marketAnalysis({ state: "FL", county: "Alachua" })',
  ],
  execute: async (params, context) => {
    try {
      const { state, county } = marketAnalysisInputSchema.parse(params);

      // Pull any existing county research from storage
      const existing = await storage.getCountyResearch(state.toUpperCase(), county);

      // The org's own properties in this county, counted over the whole book
      // (DEFECT-0171): the capped list dropped the oldest ones.
      const { countyPropertyFigures } = await import("../storage/countyPropertyFigures");
      const countyBook = await countyPropertyFigures(context.organizationId, state, county);
      const avgMarketValue = countyBook.avgMarketValue;

      const { requireOpenAIClient } = await import("../utils/openaiClient");
      const openai = requireOpenAIClient();

      const prompt = `You are an expert real estate professional and market analyst. Provide a concise market analysis for land investing in ${county} County, ${state}.

Internal data: ${countyBook.propertyCount} properties tracked in this county${avgMarketValue ? `, average market value $${Math.round(avgMarketValue).toLocaleString()}` : ""}.
${existing?.marketNotes ? `Previous research notes: ${sanitizePromptInline(existing.marketNotes)}` : ""}

Return a JSON object with:
- demandLevel: "Low" | "Moderate" | "High" | "Very High"
- avgPricePerAcre: estimated dollar range (e.g. "$1,500 – $3,000")
- bestUseTypes: array of top 2-3 land uses (e.g. ["recreational", "rural residential", "hunting"])
- competitionLevel: "Low" | "Moderate" | "High"
- keyTrends: 2-3 bullet points about what's driving the market
- recommendation: "Buy" | "Hold" | "Avoid"
- recommendationReason: 1-2 sentences explaining the recommendation
- targetExitMultiple: e.g. "2x – 3x in 12-18 months"`;

      const response = await meteredChatCompletion(openai, {
        model: "openai/gpt-4o-mini",
        messages: [{ role: "user", content: prompt }],
        max_tokens: 500,
        response_format: { type: "json_object" },
      }, { taskType: "agent_skill", orgId: context.organizationId, origin: "customer" });

      let analysis: Record<string, any> = {};
      try {
        analysis = JSON.parse(response.choices[0]?.message?.content || "{}");
      } catch {
        analysis = { summary: response.choices[0]?.message?.content || "" };
      }

      return {
        success: true,
        data: {
          state: state.toUpperCase(),
          county,
          internalPropertyCount: countyBook.propertyCount,
          avgMarketValue: avgMarketValue ? Math.round(avgMarketValue) : null,
          ...analysis,
          generatedAt: clock.now().toISOString(),
        },
        message: `Market analysis for ${county}, ${state}: ${analysis.recommendation || "See details"} — ${analysis.recommendationReason || ""}`,
      };
    } catch (error: unknown) {
      return { success: false, error: thrownMessageOr(error, "Market analysis failed") };
    }
  },
};

export class SkillRegistry {
  private skills: Map<string, Skill> = new Map();

  constructor() {
    this.registerDefaultSkills();
  }

  private registerDefaultSkills(): void {
    this.registerSkill(lookupParcelSkill);
    this.registerSkill(lookupEnvironmentalSkill);
    this.registerSkill(browserResearchSkill);
    this.registerSkill(generateOfferSkill);
    this.registerSkill(sendEmailSkill);
    this.registerSkill(calculateFinancingSkill);
    this.registerSkill(researchCompsSkill);
    this.registerSkill(enrichLeadSkill);
    this.registerSkill(generateBatchOffersSkill);
    this.registerSkill(scrubLeadListSkill);
    this.registerSkill(scoreBuyerSkill);
    this.registerSkill(generateAdCopySkill);
    this.registerSkill(startCollectionSequenceSkill);
    this.registerSkill(researchCountySkill);
    // Phase 4 skills
    this.registerSkill(prepareContractSkill);
    this.registerSkill(generateClosingPacketSkill);
    this.registerSkill(processPayoffSkill);
    this.registerSkill(escalateDelinquencySkill);
    this.registerSkill(generateSwotReportSkill);
    // GIS Data Lookup Skills
    this.registerSkill(gisPropertyEnrichmentSkill);
    this.registerSkill(gisFloodLookupSkill);
    this.registerSkill(gisEnvironmentalLookupSkill);
    this.registerSkill(gisInfrastructureLookupSkill);
    this.registerSkill(gisHazardsLookupSkill);
    // Pax high-value land investing skills
    this.registerSkill(scoreLeadSkill);
    this.registerSkill(draftOfferLetterSkill);
    this.registerSkill(analyzeNoteSkill);
    this.registerSkill(suggestFollowUpSkill);
    this.registerSkill(marketAnalysisSkill);
  }

  registerSkill(skill: Skill): void {
    if (this.skills.has(skill.id)) {
      logger.warn(`[SkillRegistry] Overwriting existing skill: ${skill.id}`);
    }
    this.skills.set(skill.id, skill);
    logger.info(`[SkillRegistry] Registered skill: ${skill.id}`);
  }

  unregisterSkill(skillId: string): boolean {
    return this.skills.delete(skillId);
  }

  getSkillById(id: string): Skill | undefined {
    return this.skills.get(id);
  }

  getAllSkills(): Skill[] {
    return Array.from(this.skills.values());
  }

  getSkillsForAgent(agentType: CoreAgentType): Skill[] {
    return Array.from(this.skills.values()).filter((skill) =>
      skill.agentTypes.includes(agentType)
    );
  }

  getSkillDescriptionsForAgent(agentType: CoreAgentType): string {
    const skills = this.getSkillsForAgent(agentType);
    if (skills.length === 0) return "";

    const descriptions = skills.map((skill) => {
      let desc = `- ${skill.name} (${skill.id}): ${skill.description}`;
      if (skill.costEstimate) {
        desc += ` [Cost: ${skill.costEstimate}]`;
      }
      if (skill.examples && skill.examples.length > 0) {
        desc += `\n  Example: ${skill.examples[0]}`;
      }
      return desc;
    });

    return `\n\nAVAILABLE SKILLS:\n${descriptions.join("\n")}`;
  }

  async executeSkill(
    skillId: string,
    params: any,
    context: AgentContext
  ): Promise<SkillResult> {
    const skill = this.skills.get(skillId);
    if (!skill) {
      return {
        success: false,
        error: `Skill not found: ${skillId}`,
      };
    }

    // ── Pax pause kill-switch gate (pause coverage, 2026-09-02) ───────────
    // Every caller of this registry is an unattended engine, so the org-wide
    // pause is enforced HERE, once, for all of them. Read-only skills still
    // run; anything else is refused with the honest message and executes
    // nothing. A refusal is a skip, not a failure of the skill: whoever
    // retries after the pause lifts finds it runnable. Fails CLOSED on a
    // failed pause read.
    if (!PAUSE_SAFE_SKILLS.has(skillId)) {
      const pause = await getPaxPauseState(context.organizationId);
      if (pause.paused) {
        logger.info(
          `[SkillRegistry] Refused skill ${skillId} — Pax is paused for org ${context.organizationId}`,
          {
            metadata: {
              skillId,
              organizationId: context.organizationId,
              pausedUntil: pause.pausedUntil?.toISOString() ?? null,
              checkFailed: pause.checkFailed,
            },
          },
        );
        return { success: false, error: paxPauseRefusalMessage(pause) };
      }
    }

    try {
      const validatedParams = skill.inputSchema.parse(params);
      logger.info(`[SkillRegistry] Executing skill: ${skillId}`, { metadata: { detail: { context: { organizationId: context.organizationId } } } });
      
      const startTime = clock.nowMs();
      const result = await skill.execute(validatedParams, context);
      const duration = clock.nowMs() - startTime;
      
      logger.info(`[SkillRegistry] Skill ${skillId} completed in ${duration}ms`, { metadata: { detail: { success: result.success } } });
      
      return result;
    } catch (error: unknown) {
      if (typeof error === "object" && error !== null && "name" in error && error.name === "ZodError") {
        return {
          success: false,
          error: `Invalid parameters: ${thrownText(error)}`,
        };
      }
      return {
        success: false,
        error: thrownMessageOr(error, `Skill execution failed: ${skillId}`),
      };
    }
  }

  getSkillsMetadata(): Array<{
    id: string;
    name: string;
    description: string;
    agentTypes: CoreAgentType[];
    costEstimate?: string;
    examples?: string[];
  }> {
    return Array.from(this.skills.values()).map((skill) => ({
      id: skill.id,
      name: skill.name,
      description: skill.description,
      agentTypes: skill.agentTypes,
      costEstimate: skill.costEstimate,
      examples: skill.examples,
    }));
  }
}

export const skillRegistry = new SkillRegistry();
