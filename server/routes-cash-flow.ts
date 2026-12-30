import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { cashFlowForecasterService } from './services/cashFlowForecaster';
import {
  CashFlowNotInOrgError,
  CashFlowNothingToForecastError,
  NOTHING_TO_FORECAST_COPY,
} from './services/cashFlowRefusals';
import { Errors } from './utils/errors';
import { getOrganizationId } from './types/request';
import { routeParam } from "./utils/routeParams";
import { originatedNoteId } from "./utils/originatedNoteId";

const router = Router();

/**
 * A note, property or forecast id that is not this org's answers 404.
 *
 * The org-level handlers here always passed `org.id`; the ones keyed by
 * `:noteId` and `:forecastId` passed the id alone. And `generateForecast` —
 * which DOES take an organization — dropped it one call deep, so a `noteId`
 * from another org in the request body forecast that org's note through the
 * scoped-looking front door.
 */
function refuse(res: Response, err: unknown): void {
  if (err instanceof CashFlowNotInOrgError) {
    // Name the record that was refused. This always said "Note", so a
    // forecast id from another org answered "Note not found".
    Errors.notFound(res, err.what);
    return;
  }
  if (err instanceof CashFlowNothingToForecastError) {
    // A state the customer fixes, in fixed copy — not a fault.
    Errors.unprocessable(res, NOTHING_TO_FORECAST_COPY, { code: err.code });
    return;
  }
  // Was `refuse(res, err)` — infinite recursion on any other error, a stack
  // overflow that surfaced as a generic 500 (DEFECT-0175 audit).
  Errors.internal(res, err);
}


// =====================
// GENERATE FORECAST
// =====================

/**
 * The forecast body. The page posts `{ periodMonths: 12 }`; a note or property
 * id narrows the forecast to that holding. Without this the raw body went to
 * the service, so `periodMonths: "abc"` or `-3` produced an empty projection
 * reported as a forecast, and every throw — a database fault included — came
 * back as a 400 in its own words.
 */
const forecastBodySchema = z.object({
  noteId: z.number().int().positive().optional(),
  propertyId: z.number().int().positive().optional(),
  periodMonths: z.number().int().min(1).max(120).default(12),
});

router.post('/forecast', async (req: Request, res: Response) => {
  const parsed = forecastBodySchema.safeParse(req.body ?? {});
  if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
  try {
    const forecast = await cashFlowForecasterService.generateForecast(
      getOrganizationId(req),
      parsed.data,
    );
    res.json({ forecast });
  } catch (error) {
    // A note or property from another org answers 404 naming the record; an
    // org with nothing to forecast answers 422 in fixed copy; anything else is
    // a fault and answers 500 — never a 400 quoting the driver.
    refuse(res, error);
  }
});

// =====================
// PORTFOLIO SUMMARY
// =====================

router.get('/portfolio/summary', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const summary = await cashFlowForecasterService.getPortfolioCashFlowSummary(org.id);
    res.json({ summary });
  } catch (error) {
    refuse(res, error);
  }
});

router.get('/portfolio/high-risk', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const highRisk = await cashFlowForecasterService.flagHighRiskNotes(org.id);
    res.json({ highRisk });
  } catch (error) {
    refuse(res, error);
  }
});

// =====================
// NOTE HEALTH
// =====================

router.get('/notes/:noteId/health', async (req: Request, res: Response) => {
  try {
    const noteId = originatedNoteId(routeParam(req.params.noteId));
    if (noteId === null) return Errors.notFound(res, "Note");
    const health = await cashFlowForecasterService.analyzePaymentHealth(noteId, getOrganizationId(req));
    res.json({ health });
  } catch (error) {
    refuse(res, error);
  }
});

router.get('/notes/:noteId/risk-score', async (req: Request, res: Response) => {
  try {
    const noteId = originatedNoteId(routeParam(req.params.noteId));
    if (noteId === null) return Errors.notFound(res, "Note");
    const riskScore = await cashFlowForecasterService.calculatePaymentRiskScore(noteId, getOrganizationId(req));
    const riskFactors = await cashFlowForecasterService.identifyRiskFactors(noteId, getOrganizationId(req));
    res.json({ riskScore, riskFactors });
  } catch (error) {
    refuse(res, error);
  }
});

// =====================
// INSIGHTS
// =====================

router.get('/forecast/:forecastId/insights', async (req: Request, res: Response) => {
  try {
    const insights = await cashFlowForecasterService.generateInsights(parseInt(routeParam(req.params.forecastId)), getOrganizationId(req));
    res.json({ insights });
  } catch (error) {
    refuse(res, error);
  }
});

// =====================
// PORTFOLIO TIMELINE
// =====================

// GET /api/cash-flow/portfolio/timeline?months=24
// Returns month-by-month income projections across all active notes + owned properties.
//
// `months` is bounded 1..36 (default 24). It was `Math.min(parseInt(…), 36)`,
// so `months=abc` or `months=-2` reached the service as NaN or a negative and
// came back as an empty timeline — a 200 reporting no income at all.
const timelineQuerySchema = z.object({
  months: z.coerce.number().int().min(1).max(36).default(24),
});

router.get('/portfolio/timeline', async (req: Request, res: Response) => {
  const parsed = timelineQuerySchema.safeParse(req.query);
  if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
  try {
    const timeline = await cashFlowForecasterService.getPortfolioTimeline(
      getOrganizationId(req),
      parsed.data.months,
    );
    res.json({ timeline });
  } catch (error) {
    refuse(res, error);
  }
});

// =====================
// ACCURACY TRACKING
// =====================

// `periodMonths` is bounded 1..60 (default 6). `parseInt` of a non-number
// reached the service as NaN, whose cutoff date is invalid — the query then
// failed and the customer read a 500 for a typo in a URL.
const accuracyQuerySchema = z.object({
  periodMonths: z.coerce.number().int().min(1).max(60).default(6),
});

router.get('/forecast/actual-vs-projected', async (req: Request, res: Response) => {
  const parsed = accuracyQuerySchema.safeParse(req.query);
  if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
  try {
    const comparison = await cashFlowForecasterService.compareActualVsProjected(
      getOrganizationId(req),
      parsed.data.periodMonths,
    );
    res.json({ comparison });
  } catch (error) {
    refuse(res, error);
  }
});

export default router;
