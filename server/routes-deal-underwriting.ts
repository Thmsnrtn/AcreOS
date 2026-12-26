import { Router } from "express";
import { z } from "zod";
import { Errors } from "./utils/errors";
import { DealUnderwritingService } from "./services/dealUnderwriting";

const router = Router();
const svc = new DealUnderwritingService();

/**
 * The /analyze body, validated before the engine runs (2026-12-21, census
 * sendError raw-site slice). The engine never threw on a malformed body: a
 * string price or a zero hold period flowed through its arithmetic and came
 * back as NaN or Infinity figures — serialized as null — under a 200, so a
 * caller saw "results" that were never computed. The catch then answered any
 * fault 400 with the caught error's text. Now a bad body is a 422 naming the
 * field, and a fault is a 500.
 */
const finite = z.number().finite();
const scenarioOverride = z
  .object({
    appreciationRate: finite.min(-1).max(10).optional(),
    holdMonths: z.number().int().min(1).max(600).optional(),
    exitCapRate: finite.min(0).max(1).optional(),
    vacancyRate: finite.min(0).max(1).optional(),
  })
  .strict();
const analyzeBody = z.object({
  purchasePrice: finite.positive(),
  acreage: finite.positive(),
  state: z.string().trim().length(2),
  county: z.string().optional(),
  propertyId: z.number().int().positive().optional(),
  dealId: z.number().int().positive().optional(),
  currentAnnualTaxes: finite.min(0).optional(),
  hasRoadAccess: z.boolean().optional(),
  hasUtilities: z.boolean().optional(),
  zoning: z.string().optional(),
  customScenarios: z.array(scenarioOverride).max(3).optional(),
});

// POST /api/deal-underwriting/analyze
router.post("/analyze", async (req, res) => {
  const parsed = analyzeBody.safeParse(req.body);
  if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
  try {
    const org = req.organization;
    const results = await svc.analyzeScenarios(org.id, parsed.data);
    res.json({ results });
  } catch (e) {
    Errors.internal(res, e);
  }
});

// GET /api/deal-underwriting/history
router.get("/history", async (req, res) => {
  try {
    const org = req.organization;
    const dealId = req.query.dealId ? parseInt(req.query.dealId as string) : undefined;
    const history = await svc.getUnderwritingHistory(org.id, dealId);
    res.json({ history });
  } catch (e) {
    Errors.internal(res, e);
  }
});

export default router;
