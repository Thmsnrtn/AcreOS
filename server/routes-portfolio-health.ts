/**
 * T151 — Portfolio Health Routes
 *
 * POST /api/portfolio-health/run   — run health check job and generate alerts
 * GET  /api/portfolio-health/alerts — get active (non-dismissed) portfolio alerts
 * DELETE /api/portfolio-health/alerts/:id — dismiss an alert
 */

import { Router, type Request, type Response } from "express";
import { Errors, sendError } from "./utils/errors";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { runPortfolioHealthJob, getActiveAlerts, dismissAlert, alertIsHidden } from "./services/portfolioHealth";
import { routeParam } from "./utils/routeParams";
import { leadViewerForRequest } from "./utils/assignedLeadScope";

const router = Router();


// Run portfolio health scan for the organization
router.post("/run", async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    await runPortfolioHealthJob(org.id);
    const alerts = await getActiveAlerts(org.id, await leadViewerForRequest(req));
    res.json({ success: true, alertsGenerated: alerts.length, alerts });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Get active portfolio health alerts
router.get("/alerts", async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const alerts = await getActiveAlerts(org.id, await leadViewerForRequest(req));
    res.json({ alerts });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Dismiss an alert
router.delete("/alerts/:id", async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const alertId = parseInt(routeParam(req.params.id));
    if (isNaN(alertId)) return sendError(res, 400, "BAD_REQUEST", "Invalid alert id");

    if (await alertIsHidden(org.id, await leadViewerForRequest(req), alertId)) return Errors.notFound(res, "Alert");
    if (!(await dismissAlert(org.id, alertId))) return Errors.notFound(res, "Alert");
    res.json({ success: true });
  } catch (err) {
    Errors.internal(res, err);
  }
});

export default router;
