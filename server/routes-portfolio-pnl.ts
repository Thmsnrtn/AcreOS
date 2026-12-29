/**
 * T144 — Portfolio P&L Routes
 *
 * GET /api/portfolio-pnl          — full P&L report for current year
 * GET /api/portfolio-pnl/:year    — P&L report for a specific year
 * GET /api/portfolio-pnl/periods  — list available reporting periods
 */

import { Router, type Request, type Response } from "express";
import { Errors, sendError } from "./utils/errors";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { getPortfolioPnl } from "./services/portfolioPnl";
import { clock } from "./utils/clock";
import { dayIn } from "@shared/dates/periods";
import { routeParam } from "./utils/routeParams";

const router = Router();


// Full P&L for current year
router.get("/", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const year = Number(dayIn(clock.now(), org.timezone).slice(0, 4));
    const report = await getPortfolioPnl(org.id, `${year}-01-01`, `${year}-12-31`);
    res.json({ report });
  } catch (err) {
    Errors.internal(res, err);
  }
});

  // periods — registered BEFORE /:year so the literal path wins (2026-07-11 route-order sweep).
// List available reporting years (current year minus 5)
router.get("/periods", isAuthenticated, getOrCreateOrg, (req: Request, res: Response) => {
  const currentYear = Number(dayIn(clock.now(), req.organization.timezone).slice(0, 4));
  const years = Array.from({ length: 6 }, (_, i) => currentYear - i);
  res.json({ years });
});

// P&L for a specific year
router.get("/:year", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const year = parseInt(routeParam(req.params.year));
    if (isNaN(year) || year < 2000 || year > 2100) {
      return sendError(res, 400, "BAD_REQUEST", "Invalid year");
    }
    const report = await getPortfolioPnl(org.id, `${year}-01-01`, `${year}-12-31`);
    res.json({ report });
  } catch (err) {
    Errors.internal(res, err);
  }
});


export default router;
