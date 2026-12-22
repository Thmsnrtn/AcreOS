/**
 * T142 — Seller Intent Predictor Routes
 *
 * GET  /api/seller-intent/:leadId              — predict intent for a lead
 * GET  /api/seller-intent/:leadId/signals      — breakdown of all signals
 * GET  /api/seller-intent/:leadId/urgency      — urgency signal analysis
 * GET  /api/seller-intent/:leadId/financial    — financial distress signals
 * GET  /api/seller-intent/:leadId/engagement   — engagement pattern signals
 * POST /api/seller-intent/:leadId/approach     — recommended approach strategy
 * POST /api/seller-intent/:leadId/offer-range  — suggested offer range
 * POST /api/seller-intent/:leadId/outcome      — record negotiation outcome
 * GET  /api/seller-intent/accuracy             — model accuracy stats
 * GET  /api/seller-intent/hot-leads            — leads with high intent (org-wide)
 */

import { Router, type Request, type Response } from "express";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import {
  sellerIntentPredictorService,
  SellerIntentNotInOrgError,
  SellerIntentLeadNotFoundError,
  PREDICTION_OUTCOMES,
  type PredictionOutcome,
} from "./services/sellerIntentPredictor";
import { Errors } from "./utils/errors";
import { getOrganizationId } from "./types/request";
import { routeParam } from "./utils/routeParams";

const router = Router();

/**
 * A prediction refuses only when the lead is not the caller's: a 404 with the
 * standard copy. Anything else is a fault: a logged 500 whose text stays in
 * the log.
 */
/** One of the five outcomes the service records; anything else is a 400. */
function isPredictionOutcome(value: unknown): value is PredictionOutcome {
  return (PREDICTION_OUTCOMES as readonly unknown[]).includes(value);
}

function answerPredictionFailure(res: Response, err: unknown): void {
  if (err instanceof SellerIntentLeadNotFoundError) {
    Errors.notFound(res, "Lead");
    return;
  }
  Errors.internal(res, err);
}


  // accuracy — registered BEFORE /:leadId so the literal path wins (2026-07-11 route-order sweep).
// Model accuracy stats
router.get("/accuracy", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const accuracy = await sellerIntentPredictorService.analyzeAccuracy(org.id);
    res.json({ accuracy });
  } catch (err) {
    Errors.internal(res, err);
  }
});

  // hot-leads — registered BEFORE /:leadId so the literal path wins (2026-07-11 route-order sweep).
// Hot leads (high intent) for the organization
router.get("/hot-leads", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const raw = req.query.minScore;
    const minScore = raw === undefined ? 60 : Number(raw);
    if (!Number.isFinite(minScore) || minScore < 0 || minScore > 100) {
      return Errors.badRequest(res, "minScore must be a number from 0 to 100");
    }
    res.json(await sellerIntentPredictorService.getHotLeads(org.id, minScore));
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Full intent prediction for a lead
router.get("/:leadId", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const leadId = parseInt(routeParam(req.params.leadId));
    if (isNaN(leadId)) return Errors.badRequest(res, "Invalid lead ID");
    const prediction = await sellerIntentPredictorService.predictIntent(org.id, leadId);
    res.json({ prediction });
  } catch (err) {
    answerPredictionFailure(res, err);
  }
});

// Urgency signals
router.get("/:leadId/urgency", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const leadId = parseInt(routeParam(req.params.leadId));
    if (isNaN(leadId)) return Errors.badRequest(res, "Invalid lead ID");
    const signals = await sellerIntentPredictorService.analyzeUrgencySignals(org.id, leadId);
    res.json({ signals });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Financial distress signals
router.get("/:leadId/financial", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const leadId = parseInt(routeParam(req.params.leadId));
    if (isNaN(leadId)) return Errors.badRequest(res, "Invalid lead ID");
    const propertyId = req.query.propertyId ? parseInt(req.query.propertyId as string) : undefined;
    const signals = await sellerIntentPredictorService.analyzeFinancialSignals(org.id, leadId, propertyId);
    res.json({ signals });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Engagement signals
router.get("/:leadId/engagement", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const leadId = parseInt(routeParam(req.params.leadId));
    if (isNaN(leadId)) return Errors.badRequest(res, "Invalid lead ID");
    const signals = await sellerIntentPredictorService.analyzeEngagementSignals(org.id, leadId);
    res.json({ signals });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Price flexibility signals
router.get("/:leadId/price-flexibility", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const leadId = parseInt(routeParam(req.params.leadId));
    if (isNaN(leadId)) return Errors.badRequest(res, "Invalid lead ID");
    const signals = await sellerIntentPredictorService.analyzePriceFlexibility(org.id, leadId);
    res.json({ signals });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Recommended approach strategy
router.post("/:leadId/approach", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const leadId = parseInt(routeParam(req.params.leadId));
    if (isNaN(leadId)) return Errors.badRequest(res, "Invalid lead ID");
    // generateApproachRecommendation operates on computed signals; deriving the
    // recommendation for a lead goes through predictIntent, which produces and
    // persists the recommendedApproach + approachReasoning fields.
    const prediction = await sellerIntentPredictorService.predictIntent(org.id, leadId);
    const approach = {
      recommendedApproach: prediction.recommendedApproach,
      approachReasoning: prediction.approachReasoning,
    };
    res.json({ approach });
  } catch (err) {
    answerPredictionFailure(res, err);
  }
});

// Suggested offer range
router.post("/:leadId/offer-range", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const leadId = parseInt(routeParam(req.params.leadId));
    if (isNaN(leadId)) return Errors.badRequest(res, "Invalid lead ID");
    const { propertyId } = req.body;
    // Optional, but when given it must be an id: Number("abc") reached the
    // property read as NaN.
    const property = propertyId === undefined || propertyId === null || propertyId === ""
      ? undefined
      : Number(propertyId);
    if (property !== undefined && (!Number.isInteger(property) || property <= 0)) {
      return Errors.badRequest(res, "propertyId must be a positive integer");
    }
    // Was `suggestOfferRange(leadId, propertyId)` against a
    // `(propertyId, signals)` signature — `req.body` is `any`, so passing the
    // LEAD id as the property id and the property id as the signals object
    // type-checked. The range was therefore derived from whatever property
    // happened to share an id with the lead, or from nothing.
    //
    // `predictIntent` is the canonical path: it scopes by organization, runs
    // all six analysers, and computes `suggestedOfferRange` from the real
    // signals. Deriving it a second way here is what produced the bug.
    const prediction = await sellerIntentPredictorService.predictIntent(
      org.id,
      leadId,
      property,
    );
    res.json({ range: prediction.suggestedOfferRange });
  } catch (err) {
    answerPredictionFailure(res, err);
  }
});

// Record negotiation outcome (for model training)
router.post("/:leadId/outcome", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const leadId = parseInt(routeParam(req.params.leadId));
    if (isNaN(leadId)) return Errors.badRequest(res, "Invalid lead ID");
    const { outcome } = req.body;
    if (!isPredictionOutcome(outcome)) {
      return Errors.badRequest(res, `outcome must be one of: ${PREDICTION_OUTCOMES.join(", ")}`);
    }
    // The service takes a LEAD id now. It used to take a predictionId, and this
    // line passed a leadId to it under a comment that said so — the outcome of
    // lead #42 landed on prediction #42. finalPrice/notes are still not
    // accepted by the service (they were silently dropped at runtime).
    await sellerIntentPredictorService.recordOutcome(getOrganizationId(req), leadId, outcome);
    res.json({ success: true });
  } catch (err) {
    if (err instanceof SellerIntentNotInOrgError) return Errors.notFound(res, "Prediction");
    Errors.internal(res, err);
  }
});



export default router;
