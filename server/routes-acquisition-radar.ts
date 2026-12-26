import { Router, type Request, type Response } from 'express';
import { Errors } from './utils/errors';
import { acquisitionRadar } from './services/acquisitionRadar';
import { omitServerOwnedFields } from "./utils/updatePayload";
import { routeParam } from "./utils/routeParams";
import { RADAR_OPPORTUNITY_STATUSES, type RadarOpportunityStatus } from "@shared/schema";

const router = Router();

// A radar config or opportunity id is a positive whole number. Anything else
// is the caller's mistake and is answered as one, before any query runs.
function positiveIdParam(text: string): number | null {
  if (!/^[1-9][0-9]*$/.test(text)) return null;
  const id = Number(text);
  return Number.isSafeInteger(id) ? id : null;
}

function opportunityStatus(text: string): RadarOpportunityStatus | null {
  return RADAR_OPPORTUNITY_STATUSES.find((s) => s === text.trim()) ?? null;
}
const STATUS_CHOICES = `The status must be one of: ${RADAR_OPPORTUNITY_STATUSES.join(", ")}.`;

// =====================
// CONFIGURATION
// =====================

router.get('/config', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const config = await acquisitionRadar.getOrCreateConfig(org.id);
    res.json({ config });
  } catch (error) {
    Errors.internal(res, error);
  }
});

router.put('/config/:id', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const configId = positiveIdParam(routeParam(req.params.id));
    if (configId === null) {
      return Errors.badRequest(res, "The radar config id must be a positive whole number.");
    }
    const config = await acquisitionRadar.updateConfig(
      org.id,
      configId,
      // The config's id and tenant key are the server's; the body edits the rest.
      omitServerOwnedFields(req.body)
    );
    // No row came back: no config of this org has that id. Saying 200 here
    // would tell the caller their change was saved when nothing was.
    if (!config) return Errors.notFound(res, "Radar config");
    res.json({ config });
  } catch (error) {
    // The service refuses nothing on purpose, so anything caught is a fault:
    // a 500 with fixed copy, never the fault's own text as a 400.
    Errors.internal(res, error);
  }
});

// =====================
// OPPORTUNITIES
// =====================

router.get('/opportunities', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const { limit, county, state, opportunityType, minScore } = req.query;
    // An unknown status matches nothing, and an empty list reads as "you have
    // no opportunities".
    let status: RadarOpportunityStatus | undefined;
    if (req.query.status !== undefined && req.query.status !== "") {
      const known = typeof req.query.status === "string" ? opportunityStatus(req.query.status) : null;
      if (!known) return Errors.badRequest(res, STATUS_CHOICES);
      status = known;
    }
    const opportunities = await acquisitionRadar.getTopOpportunities(org.id, {
      limit: limit ? parseInt(limit as string) : 20,
      county: county as string | undefined,
      state: state as string | undefined,
      opportunityType: opportunityType as any,
      minScore: minScore ? parseInt(minScore as string) : 40,
      status,
    });
    res.json({ opportunities });
  } catch (error) {
    Errors.internal(res, error);
  }
});

router.get('/opportunities/by-market', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const byMarket = await acquisitionRadar.getOpportunitiesByMarket(org.id);
    res.json({ byMarket });
  } catch (error) {
    Errors.internal(res, error);
  }
});

router.get('/stats', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const stats = await acquisitionRadar.getRadarStats(org.id);
    res.json({ stats });
  } catch (error) {
    Errors.internal(res, error);
  }
});

// =====================
// SCORING A PARCEL
// =====================

router.post('/score', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const config = await acquisitionRadar.getOrCreateConfig(org.id);
    const result = await acquisitionRadar.scoreParcel(req.body, config);

    // Save the score
    await acquisitionRadar.saveOpportunityScore(org.id, req.body, result, config.id);

    res.json({ result });
  } catch (error) {
    Errors.internal(res, error);
  }
});

// =====================
// STATUS UPDATE
// =====================

router.patch('/opportunities/:id/status', async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const opportunityId = positiveIdParam(routeParam(req.params.id));
    if (opportunityId === null) {
      return Errors.badRequest(res, "The opportunity id must be a positive whole number.");
    }
    const { status, reviewNotes } = req.body ?? {};
    if (typeof status !== "string" || status.trim() === "") {
      return Errors.badRequest(res, "Send the opportunity's new status.");
    }
    const nextStatus = opportunityStatus(status);
    if (!nextStatus) return Errors.badRequest(res, STATUS_CHOICES);
    if (reviewNotes !== undefined && reviewNotes !== null && typeof reviewNotes !== "string") {
      return Errors.badRequest(res, "Review notes must be text.");
    }
    const updated = await acquisitionRadar.updateOpportunityStatus(
      opportunityId,
      org.id,
      nextStatus,
      reviewNotes ?? undefined,
    );
    // No row came back: no opportunity of this org has that id. Answering
    // success here would report a status change that never happened.
    if (!updated) return Errors.notFound(res, "Opportunity");
    res.json({ success: true, opportunity: updated });
  } catch (error) {
    Errors.internal(res, error);
  }
});

export default router;
