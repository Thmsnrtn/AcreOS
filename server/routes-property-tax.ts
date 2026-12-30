/**
 * T268 — Property Tax Service Routes
 *
 * GET  /api/property-tax/escrow/:noteId  — get escrow status for a note
 * GET  /api/property-tax/portal          — get county tax portal URL
 * GET  /api/property-tax/portfolio       — get portfolio tax summary
 *
 * Founder ruling 2026-12-15 (B10 deletion candidates): the three escrow WRITE
 * doors that sat here on the legacy `notes` model were deleted, not repaired.
 * `POST /escrow/setup` passed its arguments in the wrong positions (state and
 * county into the due-date and portal-URL slots), so it could not succeed;
 * `POST /escrow/:noteId/credit` answered `{ credited: true }` whether or not a
 * credit was written and credited again on every call; `POST
 * /escrow/:noteId/pay` took an unvalidated amount and wrote outside a
 * transaction. None had a client caller. B10 (2026-08-13) names
 * `acquired_notes` / `note_payments` as the successor model.
 */

import { Router, type Request, type Response } from "express";
import {
  getCountyTaxPortalUrl,
  getNoteEscrowStatus,
  getPortfolioTaxSummary,
} from "./services/propertyTaxService";
import { Errors } from "./utils/errors";
import { leadViewerForRequest } from "./utils/assignedLeadScope";
import { routeParam } from "./utils/routeParams";
import { originatedNoteId } from "./utils/originatedNoteId";

const router = Router();

router.get("/escrow/:noteId", async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const noteId = originatedNoteId(routeParam(req.params.noteId));
    if (noteId === null) return Errors.notFound(res, "Note");

    const status = await getNoteEscrowStatus(noteId, org.id);
    if (!status) return Errors.notFound(res, "Note");
    res.json(status);
  } catch (err) {
    Errors.internal(res, err);
  }
});

router.get("/portal", (req: Request, res: Response) => {
  const state = (req.query.state as string) ?? "";
  const county = req.query.county as string | undefined;
  if (!state) return Errors.badRequest(res, "state is required");
  res.json({ url: getCountyTaxPortalUrl(state, county) });
});

router.get("/portfolio", async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const summary = await getPortfolioTaxSummary(org.id, await leadViewerForRequest(req));
    res.json(summary);
  } catch (err) {
    Errors.internal(res, err);
  }
});

export default router;
