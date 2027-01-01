import { Router, type Request, type Response } from 'express';
import { portfolioOptimizer } from './services/portfolioOptimizer';
import { Errors } from './utils/errors';
import { PortfolioEmptyError, PortfolioUnvaluedError } from './services/portfolioOptimizerRefusal';

const router = Router();

// Bounds on the simulation inputs. The page offers 3, 5, 10 and 20 years and
// always asks for 10,000 runs; the simulation allocates numSimulations x
// yearsForward values, so an unbounded body was an unbounded allocation.
const YEARS_FORWARD_MAX = 30;
const SIMULATIONS_MIN = 100;
const SIMULATIONS_MAX = 10_000;

/** An integer in [min, max], or null. `fallback` stands in for an absent value. */
function boundedInt(value: unknown, fallback: number, min: number, max: number): number | null {
  const n = value === undefined ? fallback : Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

const NO_HOLDINGS = 'No owned properties found in portfolio';
const NO_VALUES = 'None of your owned properties has a market value or purchase price yet';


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
    const monteCarlo = await portfolioOptimizer.runMonteCarloSimulation(
      org.id,
      holdings,
      yearsForward,
      numSimulations
    );
    res.json({ monteCarlo });
  } catch (error) {
    // The service's two refusals; anything else is a fault.
    if (error instanceof PortfolioEmptyError) return Errors.badRequest(res, NO_HOLDINGS);
    if (error instanceof PortfolioUnvaluedError) return Errors.badRequest(res, NO_VALUES);
    Errors.internal(res, error);
  }
});

router.get('/simulations', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const { limit = 10 } = req.query;
    res.json(await portfolioOptimizer.getSimulations(org.id, parseInt(limit as string)));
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
    const metrics = portfolioOptimizer.calculatePortfolioMetrics(holdings);
    res.json({ metrics, holdings });
  } catch (error) {
    Errors.internal(res, error);
  }
});

router.get('/diversification', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const holdings = await portfolioOptimizer.getPortfolioHoldings(org.id);
    res.json({ diversification: portfolioOptimizer.analyzeDiversification(holdings) });
  } catch (error) {
    Errors.internal(res, error);
  }
});

export default router;
