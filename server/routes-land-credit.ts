import { Router, type Request, type Response } from 'express';
import { landCredit } from './services/landCredit';
import { LandCreditPropertyNotFoundError } from './services/landCreditErrors';
import { Errors } from './utils/errors';
import { routeParam } from "./utils/routeParams";
import { getOrganizationId, type AuthenticatedRequest } from "./types/request";

const router = Router();

/**
 * The property id from the path, or null when it is not a positive integer.
 * The service reads properties by `Number(propertyId)`, so a malformed id used
 * to reach the database as NaN.
 */
function propertyIdParam(req: Request): string | null {
  const raw = routeParam(req.params.propertyId);
  return /^[1-9]\d*$/.test(raw ?? "") ? raw : null;
}

/**
 * A property the organization does not have is a 404; anything else is a
 * logged 500. Neither returns the thrown text: these catches used to answer
 * every throw as a 400 carrying it, a database fault included.
 */
function answerScoringFailure(res: Response, error: unknown): void {
  if (error instanceof LandCreditPropertyNotFoundError) {
    Errors.notFound(res, "Property");
    return;
  }
  Errors.internal(res, error);
}


// =====================
// CALCULATE / GET SCORE
// =====================

router.post('/score/:propertyId', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const organizationId = getOrganizationId(req);
    const propertyId = propertyIdParam(req);
    if (!propertyId) return Errors.badRequest(res, "Invalid property id");
    const score = await landCredit.calculateCreditScore(String(organizationId), propertyId);
    res.json({ score });
  } catch (error) {
    answerScoringFailure(res, error);
  }
});

router.get('/property/:propertyId', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const history = await landCredit.getScoreHistory(
      org.id.toString(),
      routeParam(req.params.propertyId)
    );
    res.json({ history });
  } catch (error) {
    Errors.internal(res, error);
  }
});

// =====================
// PORTFOLIO DISTRIBUTION
// =====================

router.get('/portfolio', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const distribution = await landCredit.getPortfolioScoreDistribution(org.id.toString());
    res.json({ distribution });
  } catch (error) {
    Errors.internal(res, error);
  }
});

// =====================
// BULK SCORING
// =====================

// Scores every property of the organization and answers when it is DONE, with
// the counts. It used to discard them and answer "Bulk scoring started" — a
// run that had already finished, and that read the same when every property
// failed.
router.post('/bulk', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const organizationId = getOrganizationId(req);
    const { scored, failed } = await landCredit.calculateBulkScores(String(organizationId));
    res.json({ scored, failed });
  } catch (error) {
    Errors.internal(res, error);
  }
});

// =====================
// FEATURE IMPORTANCE
// =====================

router.get('/feature-importance', async (_req: Request, res: Response) => {
  try {
    const features = landCredit.getFeatureImportance();
    res.json({ features });
  } catch (error) {
    Errors.internal(res, error);
  }
});

// =====================
// SCORE DRILL-DOWN
// =====================

router.get('/drilldown/:propertyId', async (req: AuthenticatedRequest, res: Response) => {
  try {
    const organizationId = getOrganizationId(req);
    const propertyId = propertyIdParam(req);
    if (!propertyId) return Errors.badRequest(res, "Invalid property id");
    const drillDown = await landCredit.generateScoreDrillDown(propertyId, String(organizationId));
    res.json(drillDown);
  } catch (error) {
    answerScoringFailure(res, error);
  }
});

// =====================
// INDUSTRY BENCHMARK
// =====================

router.get('/benchmark/:propertyId', async (req: Request, res: Response) => {
  try {
    // 2026-06-10 (Tier 2A): the benchmark is computed from the own-network
    // cohort (latest score per parcel, state-keyed, k>=5 privacy floor).
    // Below the floor it stays a typed insufficient-data result — the
    // fabricated defaults T0-12 removed do not come back.
    const { propertyType = '', state = '', score } = req.query;
    const numericScore = score ? parseInt(score as string) : 0;
    const benchmark = await landCredit.compareToIndustryBenchmarks(
      numericScore,
      propertyType as string,
      state as string
    );
    res.json({ benchmark });
  } catch (error) {
    Errors.internal(res, error);
  }
});

// =====================
// PERSONALIZE SCORE
// =====================

router.post('/personalize', async (req: Request, res: Response) => {
  try {
    const { baseScore, strategy } = req.body;
    if (!baseScore || !strategy) {
      return Errors.badRequest(res, 'baseScore and strategy are required');
    }
    const result = landCredit.personalizeScore(parseInt(baseScore), strategy);
    res.json(result);
  } catch (error) {
    Errors.internal(res, error);
  }
});

// =====================
// BACKTEST SCORE
// =====================

router.get('/backtest/:propertyId', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const result = await landCredit.backtestScore(org.id, routeParam(req.params.propertyId));
    res.json(result);
  } catch (error) {
    Errors.internal(res, error);
  }
});

// =====================
// LAND CREDIT REPORT PDF
// =====================

router.get('/report/:propertyId', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const pdf = await landCredit.generateLandCreditReport(
      routeParam(req.params.propertyId),
      org.id.toString(),
    );
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename=land-credit-report-${routeParam(req.params.propertyId)}.pdf`);
    res.send(pdf);
  } catch (error) {
    Errors.internal(res, error);
  }
});

export default router;
