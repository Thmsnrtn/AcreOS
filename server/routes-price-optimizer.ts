/**
 * T150 — Price Optimizer Routes
 *
 * POST /api/price-optimizer/:propertyId/acquisition   — recommend acquisition price
 * POST /api/price-optimizer/:propertyId/disposition   — recommend disposition price
 * POST /api/price-optimizer/:propertyId/counter       — recommend counter-offer price
 * GET  /api/price-optimizer/:propertyId               — get all recommendations for property
 * POST /api/price-optimizer/outcome/:id               — record actual price outcome
 * GET  /api/price-optimizer/accuracy                  — accuracy metrics for org
 */

import { Router, type Request, type Response } from "express";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { priceOptimizerService } from "./services/priceOptimizer";
import { PriceOptimizerPropertyNotFoundError } from "./services/priceOptimizerErrors";
import { Errors } from "./utils/errors";
import { getOrganizationId } from "./types/request";
import { routeParam } from "./utils/routeParams";

const router = Router();

/**
 * A recommendation refuses only when the property is not in the caller's
 * organization: a 404. Anything else (a database fault, a comps failure) is a
 * logged 500 whose text stays in the log. All three used to be a 400 echoing
 * whatever was thrown.
 */
function answerRecommendationFailure(res: Response, err: unknown): void {
  if (err instanceof PriceOptimizerPropertyNotFoundError) {
    Errors.notFound(res, "Property");
    return;
  }
  Errors.internal(res, err);
}


// Recommend acquisition price for a property
router.post("/:propertyId/acquisition", async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const propertyId = parseInt(routeParam(req.params.propertyId));
    if (isNaN(propertyId)) return Errors.badRequest(res, "Invalid propertyId");

    const { targetMargin } = req.body;
    const recommendation = await priceOptimizerService.recommendAcquisitionPrice(
      org.id,
      propertyId,
      targetMargin
    );
    res.json({ recommendation });
  } catch (err) {
    answerRecommendationFailure(res, err);
  }
});

// Recommend disposition/listing price
router.post("/:propertyId/disposition", async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const propertyId = parseInt(routeParam(req.params.propertyId));
    if (isNaN(propertyId)) return Errors.badRequest(res, "Invalid propertyId");

    const { quickSale } = req.body;
    const recommendation = await priceOptimizerService.recommendDispositionPrice(
      org.id,
      propertyId,
      quickSale
    );
    res.json({ recommendation });
  } catch (err) {
    answerRecommendationFailure(res, err);
  }
});

// Recommend counter-offer price
router.post("/:propertyId/counter", async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const propertyId = parseInt(routeParam(req.params.propertyId));
    if (isNaN(propertyId)) return Errors.badRequest(res, "Invalid propertyId");

    const { currentOffer, sellerAsk } = req.body;
    if (!currentOffer || !sellerAsk) {
      return Errors.badRequest(res, "currentOffer and sellerAsk are required");
    }

    const recommendation = await priceOptimizerService.recommendCounterOffer(
      org.id,
      propertyId,
      Number(currentOffer),
      Number(sellerAsk)
    );
    res.json({ recommendation });
  } catch (err) {
    answerRecommendationFailure(res, err);
  }
});

// Get all recommendations for a property
router.get("/:propertyId", async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const propertyId = parseInt(routeParam(req.params.propertyId));
    if (isNaN(propertyId)) return Errors.badRequest(res, "Invalid propertyId");

    const recommendations = await priceOptimizerService.getPropertyRecommendations(org.id, propertyId);
    res.json({ recommendations });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Record actual price outcome for a recommendation
router.post("/outcome/:id", async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id));
    if (isNaN(id)) return Errors.badRequest(res, "Invalid recommendation id");

    const { actualPrice, accepted } = req.body;
    if (actualPrice === undefined || accepted === undefined) {
      return Errors.badRequest(res, "actualPrice and accepted are required");
    }

    await priceOptimizerService.recordPriceOutcome(id, getOrganizationId(req), Number(actualPrice), Boolean(accepted));
    res.json({ success: true });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Get accuracy metrics for the organization
router.get("/accuracy/stats", async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const metrics = await priceOptimizerService.analyzeRecommendationAccuracy(org.id);
    res.json({ metrics });
  } catch (err) {
    Errors.internal(res, err);
  }
});

export default router;
