import type { Express, Request, Response, NextFunction, Router } from "express";
import { Router as createRouter } from "express";
import { z } from "zod";
import { isAuthenticated } from "./auth";
import { storage } from "./storage";

// ============================================
// VALIDATION SCHEMAS
// ============================================

// Due Diligence
const dueDiligenceRequestSchema = z.object({
  propertyId: z.number({ message: "propertyId is required" }),
  leadId: z.number().optional(),
  priorityLevel: z.enum(["normal", "high", "urgent"]).optional(),
});

// Intent
const intentPredictSchema = z.object({
  leadId: z.number({ message: "leadId is required" }),
  propertyId: z.number().optional(),
});

// Pricing
const pricingAcquisitionSchema = z.object({
  propertyId: z.number({ message: "propertyId is required" }),
  targetMargin: z.number().optional(),
});

const pricingDispositionSchema = z.object({
  propertyId: z.number({ message: "propertyId is required" }),
  quickSale: z.boolean().optional(),
});

const pricingOptimizeSchema = z.object({
  propertyId: z.number({ message: "propertyId is required" }),
  sellerAskingPrice: z.number().optional(),
  dealType: z.enum(["acquisition", "disposition"]).optional(),
});

// Patterns
const patternAnalyzeSchema = z.object({
  dealId: z.number({ message: "dealId is required" }),
});

// Sequences
const sequencePerformanceSchema = z.object({
  messageId: z.number().optional(),
  templateId: z.number().optional(),
  opened: z.boolean().optional(),
  clicked: z.boolean().optional(),
  replied: z.boolean().optional(),
  sentAt: z.string().optional(),
});

// Voice
const voiceRecordSchema = z.object({
  leadId: z.number({ message: "leadId is required" }),
  audioUrl: z.string().optional(),
  transcriptText: z.string().optional(),
  callDuration: z.number().optional(),
});

// Portfolio
const portfolioMonitorSchema = z.object({
  propertyId: z.number({ message: "propertyId is required" }),
});

const portfolioAlertUpdateSchema = z.object({
  action: z.enum(["acknowledge", "resolve", "dismiss"], { message: "action is required" }),
  resolution: z.string().optional(),
});

// Documents
const documentAnalyzeSchema = z.object({
  propertyId: z.number().optional(),
  documentType: z.string().optional(),
  content: z.string().optional(),
  sourceUrl: z.string().optional(),
});

// Cashflow
const cashflowForecastSchema = z.object({
  noteIds: z.array(z.number()).optional(),
  months: z.number().optional().default(12),
});

// Compliance
const complianceRuleSchema = z.object({
  state: z.string({ message: "state is required" }),
  county: z.string().optional(),
  ruleType: z.enum(["document_requirements", "disclosure_rules", "timing_restrictions", "recording_requirements", "tax_rules"], { message: "ruleType is required" }),
  description: z.string({ message: "description is required" }),
  requirements: z.array(z.string()).optional(),
  penalties: z.string().optional(),
});

const complianceCheckSchema = z.object({
  propertyId: z.number({ message: "propertyId is required" }),
});

// Buyer Matching
const buyerProfileSchema = z.object({
  leadId: z.number().optional(),
  targetStates: z.array(z.string()).optional(),
  targetCounties: z.array(z.string()).optional(),
  priceRangeMin: z.number().optional(),
  priceRangeMax: z.number().optional(),
  acreageMin: z.number().optional(),
  acreageMax: z.number().optional(),
  financing: z.boolean().optional(),
});

const buyerMatchSchema = z.object({
  propertyId: z.number({ message: "propertyId is required" }),
});

// Buyer Qualification
const buyerQualifySchema = z.object({
  buyerProfileId: z.number({ message: "buyerProfileId is required" }),
});

// Disposition
const dispositionRecommendSchema = z.object({
  propertyId: z.number({ message: "propertyId is required" }),
});

// ============================================
// VALIDATION HELPERS
// ============================================

function validateRequest<T extends z.ZodSchema>(schema: T) {
  return (req: Request, res: Response, next: NextFunction) => {
    const result = schema.safeParse(req.body);
    if (!result.success) {
      const errors = result.error.issues.map((issue) => ({
        field: issue.path.join("."),
        message: issue.message,
      }));
      return sendErrorWithFields(res, 400, "VALIDATION_FAILED", "Validation failed", {
        errors,
      });
    }
    req.body = result.data;
    next();
  };
}

function validateNumericParam(paramName: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const value = routeParam(req.params[paramName]);
    const parsed = parseInt(value, 10);
    if (isNaN(parsed)) {
      return sendErrorWithFields(res, 400, "VALIDATION_FAILED", "Validation failed", {
        errors: [{ field: paramName, message: `${paramName} must be a valid number` }],
      });
    }
    next();
  };
}

// Org middleware — imported from shared module
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { logger } from "./utils/logger";
import { BuyerMatchPropertyNotFoundError, BuyerMatchRefusal } from "./services/buyerMatchRefusal";
import { Errors, sendErrorWithFields } from "./utils/errors";
import { getOrganizationId, getUserId } from "./types/request";
import { routeParam } from "./utils/routeParams";
import { leadViewerForRequest } from "./utils/assignedLeadScope";
import { teamMemberIdOf } from "./services/teamMemberId";
import { linkedVisibleTo, mayOpenRecord } from "./services/recordsForViewer";

export function registerAIOperationsRoutes(app: Express): void {
  const router = createRouter();

  // ============================================
  // DUE DILIGENCE PODS - /api/ai/due-diligence
  // ============================================
  router.post("/due-diligence/request", isAuthenticated, getOrCreateOrg, validateRequest(dueDiligenceRequestSchema), async (req, res) => {
    try {
      const org = req.organization;
      const { propertyId, priorityLevel } = req.body;
      if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { propertyId }))) return Errors.notFound(res, "Property");
      // V-Tax-1 T4b: no due-diligence spend on a parcel still held by a tax position.
      const { refuseRedeemableDeedSpend } = await import("./services/tax/landExit");
      if (!(await refuseRedeemableDeedSpend(res, org.id, propertyId, "A due-diligence dossier"))) return;
      
      const { dueDiligencePodService } = await import("./services/dueDiligencePods");
      // `requestedBy` is the team member who asked (an integer team-member
      // id). This passed `leadId` there, recording a lead as the requester.
      // Nothing reads the column; a requester we do not know is left empty.
      const dossier = await dueDiligencePodService.requestDossier(org.id, propertyId, priorityLevel || "normal");
      
      res.json({ success: true, dossierId: dossier.id });
    } catch (error) {
      // A property outside the org is refused by requestDossier itself — the
      // same rule as /api/due-diligence/request — and answers 404, not 500.
      const { DueDiligenceNotInOrgError } = await import("./services/dueDiligenceRefusals");
      if (error instanceof DueDiligenceNotInOrgError) return Errors.notFound(res, error.what);
      logger.error("Due diligence request error", error);
      Errors.internal(res, error);
    }
  });

  router.get("/due-diligence/:id", isAuthenticated, getOrCreateOrg, validateNumericParam("id"), async (req, res) => {
    try {
      const dossierId = parseInt(routeParam(req.params.id));
      
      const { dueDiligencePodService } = await import("./services/dueDiligencePods");
      // A SECOND router reading the same dossiers. The due-diligence router's
      // own copy of this endpoint was unscoped too; scoping one and not the
      // other would have left the leak reachable under a different path.
      const dossier = await dueDiligencePodService.getDossier(dossierId, getOrganizationId(req));
      
      if (!dossier || !(await mayOpenRecord(getOrganizationId(req), await leadViewerForRequest(req), { propertyId: dossier.propertyId }))) {
        return Errors.notFound(res, "Dossier");
      }
      res.json(dossier);
    } catch (error) {
      logger.error("Get dossier error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // SELLER INTENT PREDICTOR - /api/ai/intent
  // ============================================
  router.post("/intent/predict", isAuthenticated, getOrCreateOrg, validateRequest(intentPredictSchema), async (req, res) => {
    try {
      const org = req.organization;
      const { leadId, propertyId } = req.body;
      
      const { sellerIntentPredictorService } = await import("./services/sellerIntentPredictor");
      const prediction = await sellerIntentPredictorService.predictIntent(org.id, leadId, propertyId);
      
      res.json(prediction);
    } catch (error) {
      logger.error("Intent prediction error", error);
      Errors.internal(res, error);
    }
  });

  router.get("/intent/lead/:leadId", isAuthenticated, getOrCreateOrg, validateNumericParam("leadId"), async (req, res) => {
    try {
      const org = req.organization;
      const leadId = parseInt(routeParam(req.params.leadId));
      
      const { sellerIntentPredictorService } = await import("./services/sellerIntentPredictor");
      const predictions = await sellerIntentPredictorService.getLeadPredictions(org.id, leadId);
      
      res.json(predictions);
    } catch (error) {
      logger.error("Get predictions error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // PRICE OPTIMIZER - /api/ai/pricing
  // ============================================
  router.post("/pricing/acquisition", isAuthenticated, getOrCreateOrg, validateRequest(pricingAcquisitionSchema), async (req, res) => {
    try {
      const org = req.organization;
      const { propertyId, targetMargin } = req.body;
      
      const { priceOptimizerService } = await import("./services/priceOptimizer");
      const recommendation = await priceOptimizerService.recommendAcquisitionPrice(org.id, propertyId, targetMargin);
      
      res.json(recommendation);
    } catch (error) {
      logger.error("Acquisition pricing error", error);
      Errors.internal(res, error);
    }
  });

  router.post("/pricing/disposition", isAuthenticated, getOrCreateOrg, validateRequest(pricingDispositionSchema), async (req, res) => {
    try {
      const org = req.organization;
      const { propertyId, quickSale } = req.body;
      
      const { priceOptimizerService } = await import("./services/priceOptimizer");
      const recommendation = await priceOptimizerService.recommendDispositionPrice(org.id, propertyId, quickSale);
      
      res.json(recommendation);
    } catch (error) {
      logger.error("Disposition pricing error", error);
      Errors.internal(res, error);
    }
  });

  router.post("/pricing/optimize", isAuthenticated, getOrCreateOrg, validateRequest(pricingOptimizeSchema), async (req, res) => {
    try {
      const org = req.organization;
      const { propertyId, sellerAskingPrice, dealType } = req.body;
      
      const { priceOptimizerService } = await import("./services/priceOptimizer");
      const { properties } = await import("@shared/schema");
      const { db } = await import("./db");
      const { eq, and } = await import("drizzle-orm");
      
      const [property] = await db.select().from(properties)
        .where(and(eq(properties.id, propertyId), eq(properties.organizationId, org.id)));
      
      if (!property) {
        return Errors.notFound(res, "Property");
      }
      
      const isDisposition = dealType === 'disposition';
      let recommendation;
      
      if (isDisposition) {
        recommendation = await priceOptimizerService.recommendDispositionPrice(org.id, propertyId, false);
      } else {
        recommendation = await priceOptimizerService.recommendAcquisitionPrice(org.id, propertyId);
      }
      
      const acres = property.sizeAcres ? Number(property.sizeAcres) : 1;
      const suggestedOffer = Number(recommendation.recommendedPrice);
      const pricePerAcre = suggestedOffer / acres;
      
      const confidence = Number(recommendation.confidence) * 100;
      const comparables = recommendation.comparablesSummary || {};
      
      let marketCondition: 'hot' | 'neutral' | 'cold' = 'neutral';
      const strategy = recommendation.strategy as any;
      if (strategy?.marketTiming) {
        if (strategy.marketTiming.toLowerCase().includes('strong') || strategy.marketTiming.toLowerCase().includes('hot')) {
          marketCondition = 'hot';
        } else if (strategy.marketTiming.toLowerCase().includes('weak') || strategy.marketTiming.toLowerCase().includes('slow')) {
          marketCondition = 'cold';
        }
      }
      
      res.json({
        suggestedOffer,
        confidence,
        pricePerAcre,
        priceRangeMin: Number(recommendation.priceRangeMin),
        priceRangeMax: Number(recommendation.priceRangeMax),
        comparables,
        marketCondition,
        reasoning: recommendation.reasoning || "Based on comparable sales and market analysis.",
        propertyAcres: acres,
      });
    } catch (error) {
      logger.error("Pricing optimization error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // DEAL PATTERN CLONING - /api/ai/patterns
  // ============================================
  router.post("/patterns/analyze", isAuthenticated, getOrCreateOrg, validateRequest(patternAnalyzeSchema), async (req, res) => {
    try {
      const org = req.organization;
      const { dealId } = req.body;
      if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { dealId }))) return Errors.notFound(res, "Deal");

      const { dealPatternCloningService } = await import("./services/dealPatternCloning");
      const pattern = await dealPatternCloningService.extractPattern(org.id, dealId);
      
      res.json(pattern);
    } catch (error) {
      logger.error("Pattern analysis error", error);
      Errors.internal(res, error);
    }
  });

  router.get("/patterns/match/:propertyId", isAuthenticated, getOrCreateOrg, validateNumericParam("propertyId"), async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = parseInt(routeParam(req.params.propertyId));
      
      const { dealPatternCloningService } = await import("./services/dealPatternCloning");
      const matches = await dealPatternCloningService.findSimilarPatterns(org.id, propertyId);
      
      res.json(matches);
    } catch (error) {
      logger.error("Pattern matching error", error);
      Errors.internal(res, error);
    }
  });

  // The negotiation-copilot endpoints that lived here — POST /negotiation/session,
  // POST /negotiation/objection, GET /negotiation/:id — were deleted 2026-08-13
  // with the service behind them (deletion-ledger row: standalone negotiation
  // copilot). The live negotiation capability is POST /api/ai/negotiation/script
  // in routes-core-ai.ts, which runs on negotiationOrchestrator and is called by
  // the deal detail view behind the Deals door.

  // ============================================
  // SEQUENCE OPTIMIZER - /api/ai/sequences
  // ============================================
  router.post("/sequences/performance", isAuthenticated, getOrCreateOrg, validateRequest(sequencePerformanceSchema), async (req, res) => {
    try {
      const org = req.organization;
      const performanceData = req.body;
      
      const { sequenceOptimizerService } = await import("./services/sequenceOptimizer");
      await sequenceOptimizerService.recordMessagePerformance(org.id, performanceData);
      
      res.json({ success: true });
    } catch (error) {
      logger.error("Record sequence performance error", error);
      Errors.internal(res, error);
    }
  });

  router.get("/sequences/:sequenceId/analysis", isAuthenticated, getOrCreateOrg, validateNumericParam("sequenceId"), async (req, res) => {
    try {
      const org = req.organization;
      const sequenceId = parseInt(routeParam(req.params.sequenceId));
      
      const { sequenceOptimizerService } = await import("./services/sequenceOptimizer");
      const analysis = await sequenceOptimizerService.analyzeSequencePerformance(org.id, sequenceId);
      
      res.json(analysis);
    } catch (error) {
      logger.error("Sequence analysis error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // VOICE CALL AI - /api/ai/voice
  // ============================================
  router.post("/voice/record", isAuthenticated, getOrCreateOrg, validateRequest(voiceRecordSchema), async (req, res) => {
    try {
      const org = req.organization;
      const callData = req.body;
      
      const { voiceCallAIService } = await import("./services/voiceCallAI");
      const transcriptId = await voiceCallAIService.recordCall(org.id, callData);
      
      res.json({ success: true, transcriptId });
    } catch (error) {
      logger.error("Record voice call error", error);
      Errors.internal(res, error);
    }
  });

  router.get("/voice/:id", isAuthenticated, getOrCreateOrg, validateNumericParam("id"), async (req, res) => {
    try {
      const org = req.organization;
      const leadId = parseInt(routeParam(req.params.id));
      
      const { voiceCallAIService } = await import("./services/voiceCallAI");
      const transcripts = await voiceCallAIService.getCallsForLead(org.id, leadId);
      
      res.json(transcripts);
    } catch (error) {
      logger.error("Get transcript error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // PORTFOLIO SENTINEL - /api/ai/portfolio
  // ============================================
  router.post("/portfolio/monitor", isAuthenticated, getOrCreateOrg, validateRequest(portfolioMonitorSchema), async (req, res) => {
    try {
      const org = req.organization;
      const { propertyId } = req.body;
      
      const { portfolioSentinelService } = await import("./services/portfolioSentinel");
      if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { propertyId }))) return Errors.notFound(res, "Property");
      const result = await portfolioSentinelService.monitorProperty(org.id, propertyId);
      
      res.json(result);
    } catch (error) {
      logger.error("Portfolio monitor error", error);
      Errors.internal(res, error);
    }
  });

  router.get("/portfolio/alerts", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const options = {
        severities: req.query.severities ? String(req.query.severities).split(",") as any[] : undefined,
        limit: Math.min(100, req.query.limit ? parseInt(req.query.limit as string) : 50),
        offset: req.query.offset ? parseInt(req.query.offset as string) : 0,
        status: req.query.status as string | undefined,
        viewer: await leadViewerForRequest(req),
      };
      
      const { portfolioSentinelService } = await import("./services/portfolioSentinel");
      const alerts = await portfolioSentinelService.getActiveAlerts(org.id, options);

      // `withTotal=1` adds the counts over every matching alert, so a page
      // that shows "N active" never states the length of this capped list
      // (DEFECT-0171). Without it the response stays the bare array the
      // founder AI console reads.
      if (req.query.withTotal === "1") {
        const { severities, status, viewer } = options;
        const counts = await portfolioSentinelService.countActiveAlerts(org.id, { severities, status, viewer });
        return res.json({ alerts, total: counts.total, bySeverity: counts.bySeverity });
      }

      res.json(alerts);
    } catch (error) {
      logger.error("Get alerts error", error);
      Errors.internal(res, error);
    }
  });

  router.patch("/portfolio/alerts/:id", isAuthenticated, getOrCreateOrg, validateNumericParam("id"), validateRequest(portfolioAlertUpdateSchema), async (req, res) => {
    try {
      const org = req.organization;
      const alertId = parseInt(routeParam(req.params.id));
      const { action, resolution } = req.body;
      
      const { portfolioSentinelService } = await import("./services/portfolioSentinel");
      const viewer = await leadViewerForRequest(req);
      let alert;
      if (action === "acknowledge") {
        alert = await portfolioSentinelService.acknowledgeAlert(org.id, alertId, await teamMemberIdOf(org.id, getUserId(req)), viewer);
      } else if (action === "resolve") {
        alert = await portfolioSentinelService.resolveAlert(org.id, alertId, resolution, viewer);
      } else if (action === "dismiss") {
        alert = await portfolioSentinelService.dismissAlert(org.id, alertId, viewer);
      }
      
      if (!alert) {
        return Errors.notFound(res, "Alert");
      }
      res.json(alert);
    } catch (error) {
      logger.error("Update alert error", error);
      Errors.internal(res, error);
    }
  });

  router.post("/portfolio/scan", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      
      const { portfolioSentinelService } = await import("./services/portfolioSentinel");
      const results = await linkedVisibleTo(org.id, await leadViewerForRequest(req), await portfolioSentinelService.monitorPortfolio(org.id));
      
      res.json({ success: true, results, alertsGenerated: results.reduce((sum, r) => sum + r.alertsCreated, 0) });
    } catch (error) {
      logger.error("Portfolio scan error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // DOCUMENT INTELLIGENCE - /api/ai/documents
  // ============================================
  router.post("/documents/analyze", isAuthenticated, getOrCreateOrg, validateRequest(documentAnalyzeSchema), async (req, res) => {
    try {
      const org = req.organization;
      const documentData = req.body;
      
      const { documentIntelligenceService } = await import("./services/documentIntelligence");
      if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { propertyId: documentData.propertyId, dealId: documentData.dealId }))) return Errors.notFound(res, "Record");
      const analysis = await documentIntelligenceService.uploadDocument(org.id, documentData);
      
      res.json(analysis);
    } catch (error) {
      logger.error("Document analysis error", error);
      Errors.internal(res, error);
    }
  });

  router.get("/documents/:id", isAuthenticated, getOrCreateOrg, validateNumericParam("id"), async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = parseInt(routeParam(req.params.id));
      
      const { documentIntelligenceService } = await import("./services/documentIntelligence");
      const documents = await documentIntelligenceService.getDocumentsByProperty(org.id, propertyId);
      
      res.json(await linkedVisibleTo(org.id, await leadViewerForRequest(req), documents));
    } catch (error) {
      logger.error("Get document analysis error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // CASH FLOW FORECASTER - /api/ai/cashflow
  // ============================================
  router.post("/cashflow/forecast", isAuthenticated, getOrCreateOrg, validateRequest(cashflowForecastSchema), async (req, res) => {
    try {
      const org = req.organization;
      const forecastParams = req.body;
      
      const { cashFlowForecasterService } = await import("./services/cashFlowForecaster");
      const forecast = await cashFlowForecasterService.generateForecast(org.id, forecastParams);
      
      res.json(forecast);
    } catch (error) {
      logger.error("Cash flow forecast error", error);
      Errors.internal(res, error);
    }
  });

  router.get("/cashflow/organization", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      
      const { cashFlowForecasterService } = await import("./services/cashFlowForecaster");
      const summary = await cashFlowForecasterService.getPortfolioCashFlowSummary(org.id);
      
      res.json(summary);
    } catch (error) {
      logger.error("Get organization cash flow error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // COMPLIANCE GUARDIAN - /api/ai/compliance
  // ============================================
  router.post("/compliance/rules", isAuthenticated, getOrCreateOrg, validateRequest(complianceRuleSchema), async (req, res) => {
    try {
      const ruleData = req.body;
      
      const { complianceGuardianService } = await import("./services/complianceGuardian");
      const rule = await complianceGuardianService.addRule(ruleData);
      
      res.json(rule);
    } catch (error) {
      logger.error("Add compliance rule error", error);
      Errors.internal(res, error);
    }
  });

  router.get("/compliance/rules", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const state = req.query.state as string;
      const county = req.query.county as string | undefined;
      const ruleType = req.query.type as string | undefined;
      
      const { complianceGuardianService } = await import("./services/complianceGuardian");
      const rules = await complianceGuardianService.getRulesForLocation(state, county, ruleType as any);
      
      res.json(rules);
    } catch (error) {
      logger.error("Get compliance rules error", error);
      Errors.internal(res, error);
    }
  });

  router.post("/compliance/check", isAuthenticated, getOrCreateOrg, validateRequest(complianceCheckSchema), async (req, res) => {
    try {
      const org = req.organization;
      const { propertyId } = req.body;
      
      const { complianceGuardianService } = await import("./services/complianceGuardian");
      const result = await complianceGuardianService.checkPropertyCompliance(org.id, propertyId);
      
      res.json(result);
    } catch (error) {
      logger.error("Compliance check error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // BUYER MATCHING AI - /api/ai/buyer-matching
  // ============================================
  router.post("/buyer-matching/profile", isAuthenticated, getOrCreateOrg, validateRequest(buyerProfileSchema), async (req, res) => {
    try {
      const org = req.organization;
      const body = req.body as z.infer<typeof buyerProfileSchema>;

      // W-DEF-2: the flat request fields ARE the buyer's buy box, but the
      // service stores preferences/financialInfo. Passing the flat body
      // through stored nulls for all three, so the buyer matched on neutral
      // defaults and fell out of the default cash blast audience. Translate
      // here, where the flat contract lives; the stored shape is unchanged
      // and only fields the caller actually supplied are set — a profile
      // created with no flat fields stores the same nulls it always did.
      const preferences = {
        ...(body.targetStates !== undefined ? { states: body.targetStates } : {}),
        ...(body.targetCounties !== undefined ? { counties: body.targetCounties } : {}),
        ...(body.priceRangeMin !== undefined ? { minPrice: body.priceRangeMin } : {}),
        ...(body.priceRangeMax !== undefined ? { maxPrice: body.priceRangeMax } : {}),
        ...(body.acreageMin !== undefined ? { minAcreage: body.acreageMin } : {}),
        ...(body.acreageMax !== undefined ? { maxAcreage: body.acreageMax } : {}),
      };
      const financialInfo = {
        // The stated price ceiling is also the buyer's budget: price
        // matching prefers financialInfo.budget, and buyer analytics read
        // budget as the buyer's stated capacity.
        ...(body.priceRangeMax !== undefined ? { budget: body.priceRangeMax } : {}),
        // `financing: true` asserts the buyer has their money in place —
        // the cash-buyer case the default blast audience is built on.
        // `false` asserts nothing about how the buyer pays, so no
        // financingType is stored for it (never an invented audience).
        ...(body.financing === true ? { financingType: "cash" } : {}),
      };
      const params = {
        leadId: body.leadId,
        // The flat schema carries no profile type; "individual" is the
        // column default every profile created through this route has
        // always stored.
        profileType: "individual" as const,
        preferences: Object.keys(preferences).length > 0 ? preferences : undefined,
        financialInfo: Object.keys(financialInfo).length > 0 ? financialInfo : undefined,
        intent: undefined,
      };

      const { buyerMatchingAIService } = await import("./services/buyerMatchingAI");
      const profile = await buyerMatchingAIService.createBuyerProfile(org.id, params);
      
      res.json(profile);
    } catch (error) {
      // Another org's lead is refused, not a server error (DEFECT-0179).
      // Recognised by class, never by name (census slice 42); its message is
      // authored refusal copy.
      if (error instanceof BuyerMatchRefusal) return Errors.badRequest(res, error.message);
      logger.error("Create buyer profile error", error);
      Errors.internal(res, error);
    }
  });

  router.post("/buyer-matching/match", isAuthenticated, getOrCreateOrg, validateRequest(buyerMatchSchema), async (req, res) => {
    try {
      const org = req.organization;
      const { propertyId } = req.body;
      
      const { buyerMatchingAIService } = await import("./services/buyerMatchingAI");
      const viewer = await leadViewerForRequest(req);
      if (!(await mayOpenRecord(org.id, viewer, { propertyId }))) return Errors.notFound(res, "Property");
      const matches = await linkedVisibleTo(org.id, viewer, await buyerMatchingAIService.matchPropertyToBuyers(org.id, propertyId));
      
      res.json(matches);
    } catch (error) {
      // Land the org does not hold is refused, not a server error (DEFECT-0177);
      // a property the org does not have is a 404, not a 500 (census slice 42).
      if (error instanceof BuyerMatchRefusal) return Errors.badRequest(res, error.message);
      if (error instanceof BuyerMatchPropertyNotFoundError) return Errors.notFound(res, "Property");
      logger.error("Find buyer matches error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // BUYER QUALIFICATION BOT - /api/ai/buyer-qualification
  // ============================================
  router.post("/buyer-qualification/qualify", isAuthenticated, getOrCreateOrg, validateRequest(buyerQualifySchema), async (req, res) => {
    try {
      const org = req.organization;
      const { buyerProfileId } = req.body;
      
      if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { buyerProfileId }))) return Errors.notFound(res, "Buyer profile");
      const { buyerQualificationBotService } = await import("./services/buyerQualificationBot");
      const qualification = await buyerQualificationBotService.startQualification(org.id, buyerProfileId);
      
      res.json(qualification);
    } catch (error) {
      logger.error("Buyer qualification error", error);
      Errors.internal(res, error);
    }
  });

  router.get("/buyer-qualification/:id", isAuthenticated, getOrCreateOrg, validateNumericParam("id"), async (req, res) => {
    try {
      const org = req.organization;
      const qualificationId = parseInt(routeParam(req.params.id));

      const { buyerQualificationBotService } = await import("./services/buyerQualificationBot");
      const qualification = await buyerQualificationBotService.getQualificationById(
        org.id,
        qualificationId,
      );
      
      if (!qualification || !(await mayOpenRecord(org.id, await leadViewerForRequest(req), { buyerProfileId: qualification.buyerProfileId }))) {
        return Errors.notFound(res, "Qualification");
      }
      res.json(qualification);
    } catch (error) {
      logger.error("Get qualification error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // DISPOSITION OPTIMIZER - /api/ai/disposition
  // ============================================
  router.post("/disposition/recommend", isAuthenticated, getOrCreateOrg, validateRequest(dispositionRecommendSchema), async (req, res) => {
    try {
      const org = req.organization;
      const { propertyId } = req.body;
      
      const { dispositionOptimizerService } = await import("./services/dispositionOptimizer");
      const recommendations = await dispositionOptimizerService.generateRecommendation(org.id, propertyId);
      
      res.json(recommendations);
    } catch (error) {
      logger.error("Disposition recommendation error", error);
      Errors.internal(res, error);
    }
  });

  router.get("/disposition/property/:id", isAuthenticated, getOrCreateOrg, validateNumericParam("id"), async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = parseInt(routeParam(req.params.id));
      
      const { dispositionOptimizerService } = await import("./services/dispositionOptimizer");
      const recommendations = await dispositionOptimizerService.getRecommendationsByProperty(org.id, propertyId);
      
      res.json(recommendations);
    } catch (error) {
      logger.error("Get property recommendations error", error);
      Errors.internal(res, error);
    }
  });

  app.use("/api/ai", router);
}
