import { Router, type Request, type Response } from 'express';
import { portfolioOptimizer } from './services/portfolioOptimizer';
import { Errors } from './utils/errors';
import { routeParam } from "./utils/routeParams";
import { PortfolioEmptyError } from './services/portfolioOptimizerRefusal';

const router = Router();

// Bounds on the simulation inputs. The page offers 3, 5, 10 and 20 years and
// always asks for 10,000 runs; the simulation allocates numSimulations x
// yearsForward values, so an unbounded body was an unbounded allocation.
const YEARS_FORWARD_MAX = 30;
const SIMULATIONS_MIN = 100;
const SIMULATIONS_MAX = 10_000;
const RECOMMENDATION_STATUSES = ['new', 'reviewed', 'implemented', 'dismissed'] as const;
type RecommendationStatus = (typeof RECOMMENDATION_STATUSES)[number];

/** An integer in [min, max], or null. `fallback` stands in for an absent value. */
function boundedInt(value: unknown, fallback: number, min: number, max: number): number | null {
  const n = value === undefined ? fallback : Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

const NO_HOLDINGS = 'No owned properties found in portfolio';


// =====================
// FULL ANALYSIS
// =====================

router.post('/analyze', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const yearsForward = boundedInt(req.body?.yearsForward, 5, 1, YEARS_FORWARD_MAX);
    if (yearsForward === null) {
      return Errors.badRequest(res, `yearsForward must be a whole number from 1 to ${YEARS_FORWARD_MAX}`);
    }
    const analysis = await portfolioOptimizer.runCompleteAnalysis(
      org.id,
      yearsForward
    );
    res.json({ analysis });
  } catch (error) {
    // The service's one refusal is an empty portfolio; anything else is a fault.
    if (error instanceof PortfolioEmptyError) return Errors.badRequest(res, NO_HOLDINGS);
    Errors.internal(res, error);
  }
});

// =====================
// MONTE CARLO
// =====================

router.post('/simulate', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const yearsForward = boundedInt(req.body?.yearsForward, 5, 1, YEARS_FORWARD_MAX);
    if (yearsForward === null) {
      return Errors.badRequest(res, `yearsForward must be a whole number from 1 to ${YEARS_FORWARD_MAX}`);
    }
    const numSimulations = boundedInt(req.body?.numSimulations, SIMULATIONS_MAX, SIMULATIONS_MIN, SIMULATIONS_MAX);
    if (numSimulations === null) {
      return Errors.badRequest(
        res,
        `numSimulations must be a whole number from ${SIMULATIONS_MIN} to ${SIMULATIONS_MAX}`,
      );
    }
    const holdings = await portfolioOptimizer.getPortfolioHoldings(org.id);
    if (holdings.length === 0) {
      return Errors.badRequest(res, NO_HOLDINGS);
    }
    const monteCarlo = await portfolioOptimizer.runMonteCarloSimulation(
      org.id,
      holdings,
      yearsForward,
      numSimulations
    );
    res.json({ monteCarlo });
  } catch (error) {
    Errors.internal(res, error);
  }
});

router.get('/simulations', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const { limit = 10 } = req.query;
    const simulations = await portfolioOptimizer.getSimulations(
      org.id,
      parseInt(limit as string)
    );
    res.json({ simulations });
  } catch (error) {
    Errors.internal(res, error);
  }
});

// =====================
// METRICS & DIVERSIFICATION
// =====================

router.get('/metrics', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const holdings = await portfolioOptimizer.getPortfolioHoldings(org.id);
    if (holdings.length === 0) {
      return res.json({ metrics: null, holdings: [] });
    }
    const metrics = await portfolioOptimizer.calculatePortfolioMetrics(
      org.id,
      holdings
    );
    res.json({ metrics, holdings });
  } catch (error) {
    Errors.internal(res, error);
  }
});

router.get('/diversification', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const holdings = await portfolioOptimizer.getPortfolioHoldings(org.id);
    if (holdings.length === 0) {
      return res.json({ diversification: null });
    }
    const diversification = await portfolioOptimizer.analyzeDiversification(
      org.id,
      holdings
    );
    res.json({ diversification });
  } catch (error) {
    Errors.internal(res, error);
  }
});

// =====================
// RECOMMENDATIONS
// =====================

router.get('/recommendations', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const recommendations = await portfolioOptimizer.getPendingRecommendations(
      org.id
    );
    res.json({ recommendations });
  } catch (error) {
    Errors.internal(res, error);
  }
});

router.patch('/recommendations/:id', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const id = Number(routeParam(req.params.id));
    if (!Number.isInteger(id) || id <= 0) {
      return Errors.badRequest(res, 'Invalid recommendation id');
    }
    const status = req.body?.status;
    // The column is free text, so an unchecked status was stored as given.
    if (!RECOMMENDATION_STATUSES.includes(status)) {
      return Errors.badRequest(res, `status must be one of: ${RECOMMENDATION_STATUSES.join(', ')}`);
    }
    const updated = await portfolioOptimizer.updateRecommendationStatus(
      org.id,
      id,
      status as RecommendationStatus
    );
    // No row of this org matched: say so, rather than report a write.
    if (!updated) return Errors.notFound(res, 'Recommendation');
    res.json({ success: true });
  } catch (error) {
    Errors.internal(res, error);
  }
});

export default router;
