/**
 * T149 — Deal Pattern Cloning Routes
 *
 * POST /api/deal-patterns/extract/:dealId     — extract pattern from closed deal
 * POST /api/deal-patterns/find-similar        — find deals matching a pattern
 * GET  /api/deal-patterns/performance         — pattern performance stats
 * POST /api/deal-patterns/insights/:matchId   — derive insights from pattern match
 * PATCH /api/deal-patterns/match/:matchId     — update match outcome
 */

import { Router, type Request, type Response } from "express";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { dealPatternCloningService } from "./services/dealPatternCloning";
import { Errors } from "./utils/errors";
import { routeParam } from "./utils/routeParams";

const router = Router();

// Every input is checked before the service runs, and the service refuses by
// returning null, never by throwing. So whatever reaches a catch is a fault:
// a logged 500 whose text stays in the log.


// Extract pattern from a closed deal (record for future matching)
router.post("/extract/:dealId", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const dealId = parseInt(routeParam(req.params.dealId));
    if (isNaN(dealId)) return Errors.badRequest(res, "Invalid deal ID");
    const pattern = await dealPatternCloningService.recordPatternFromClosedDeal(org.id, dealId);
    // null means nothing was recorded: the deal is not this org's, its property
    // is gone, or it has not closed. A 201 carrying `pattern: null` reported a
    // write that did not happen.
    if (!pattern) return Errors.notFound(res, "Closed deal");
    res.status(201).json({ pattern });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Find similar patterns for a property
router.post("/find-similar", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const { propertyId, limit } = req.body;
    // Checked here so a malformed id is the caller's 400, not a database fault.
    const id = Number(propertyId);
    if (!Number.isInteger(id) || id <= 0) {
      return Errors.badRequest(res, "propertyId must be a positive integer");
    }
    const matches = await dealPatternCloningService.findSimilarPatterns(
      org.id,
      id,
      limit ?? 10
    );
    res.json({ matches });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Pattern performance statistics
router.get("/performance", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const performance = await dealPatternCloningService.getPatternPerformance(org.id);
    res.json({ performance });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Derive insights from a pattern match
router.post("/insights/:matchId", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const matchId = parseInt(routeParam(req.params.matchId));
    if (isNaN(matchId)) return Errors.badRequest(res, "Invalid match ID");
    const org = req.organization;
    const insights = await dealPatternCloningService.deriveInsightsForMatch(org.id, matchId);
    if (!insights) return Errors.notFound(res, "Pattern match");
    res.json({ insights });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Update match outcome (did this pattern help close the deal?)
router.patch("/match/:matchId", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const matchId = parseInt(routeParam(req.params.matchId));
    if (isNaN(matchId)) return Errors.badRequest(res, "Invalid match ID");
    const { outcome, helpedClose } = req.body;
    const updated = await dealPatternCloningService.updateMatchOutcome(
      org.id,
      matchId,
      String(outcome),
      !!helpedClose,
    );
    // A match outside this org matches nothing. 404 rather than a bare success,
    // which would report a write that did not happen.
    if (!updated) return Errors.notFound(res, "Match");
    res.json({ success: true });
  } catch (err) {
    Errors.internal(res, err);
  }
});

export default router;
