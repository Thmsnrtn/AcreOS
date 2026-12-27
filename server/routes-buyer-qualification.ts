/**
 * T147 — Buyer Qualification Bot Routes
 *
 * POST /api/buyer-qualification/start            — start qualification for a buyer
 * GET  /api/buyer-qualification/:id              — get qualification by ID
 * GET  /api/buyer-qualification/org/qualified    — all qualified buyers
 * GET  /api/buyer-qualification/org/high-risk    — high-risk buyers
 * POST /api/buyer-qualification/:id/financial    — run financial check
 * POST /api/buyer-qualification/:id/background   — run background checks
 * POST /api/buyer-qualification/:id/financing    — assess financing readiness
 * POST /api/buyer-qualification/:id/assess       — generate full assessment
 * GET  /api/buyer-qualification/:id/report       — qualification report
 * GET  /api/buyer-qualification/:id/probability  — closing probability estimate
 * PATCH /api/buyer-qualification/:id/status      — update qualification status
 */

import { Router, type Request, type Response } from "express";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { z } from "zod";
import { buyerQualificationBotService } from "./services/buyerQualificationBot";
import {
  BuyerQualificationNotFoundError,
  QUALIFICATION_STATUSES,
} from "./services/buyerQualificationTypes";
import { Errors } from "./utils/errors";
import { routeParam } from "./utils/routeParams";
import { answerWriteFailure } from "./utils/writeFailure";
import { leadViewerForRequest } from "./utils/assignedLeadScope";
import type { LeadViewer } from "./services/noticeLeadScope";
import { linkedVisibleTo, mayOpenRecord } from "./services/recordsForViewer";

const router = Router();

/**
 * How every buyer-qualification call answers a failure. The service names a
 * missing qualification, buyer profile or property with a typed error, matched
 * here by class → 404. A write names its `entity` and anything else goes to
 * `answerWriteFailure`: a malformed value → 400 with fixed copy, every other
 * fault → a logged 500. A read passes no entity, so anything else is a logged
 * 500. No branch answers with the caught error's own text (census slice 6).
 */
function answerQualificationFailure(res: Response, err: unknown, entity?: string) {
  if (err instanceof BuyerQualificationNotFoundError) return Errors.notFound(res, err.entity);
  if (entity === undefined) return Errors.internal(res, err);
  return answerWriteFailure(res, err, entity);
}

const updateStatusSchema = z.object({
  status: z.enum(QUALIFICATION_STATUSES),
});

// Verify the :id qualification belongs to the caller's org before any read or
// mutate. Without this, any authenticated user could read another org's buyer
// financial + background-check data — or run checks / change status on it — just
// by guessing the numeric id (cross-tenant IDOR). Returns the parsed id, or null
// after having already sent the 400/404 response.
/**
 * The owned qualification ROW, or null after responding 404.
 *
 * Returns the row and not just the id, 2026-08-19. The id-only version was an
 * IDOR generator by shape: `:id` is a `buyer_qualifications` primary key, and
 * every caller that needed anything ELSE about the qualification had to guess.
 * `/:id/probability` guessed that it was also the buyer PROFILE id and passed
 * it straight into a query on `buyer_profiles` — a different table with its own
 * independent serial sequence. Proving you own row 41 of one table and then
 * reading row 41 of another is not a tenancy check.
 */
async function requireOwnedQualification(req: Request, res: Response, viewer: LeadViewer) {
  const id = parseInt(routeParam(req.params.id));
  if (isNaN(id)) { Errors.badRequest(res, "Invalid qualification ID"); return null; }
  const org = req.organization;
  // The service is org-scoped as of 2026-08-18, so a foreign qualification
  // comes back as null. The explicit organizationId comparison that used to
  // follow is kept — belt and braces on an IDOR guard is cheap, and it states
  // the invariant at the site a reader checks.
  const qualification = await buyerQualificationBotService.getQualificationById(org.id, id);
  // A buyer who is someone else's lead is, to a person limited to their own, not there.
  const visible = qualification && (await mayOpenRecord(org.id, viewer, { buyerProfileId: qualification.buyerProfileId }));
  if (!qualification || !visible || qualification.organizationId !== org.id) {
    Errors.notFound(res, "Qualification");
    return null;
  }
  return qualification;
}


// Start qualification process for a buyer
router.post("/start", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    // startQualification(organizationId, buyerProfileId). The service operates
    // on an existing buyer profile, not raw buyer details.
    const { buyerProfileId } = req.body;
    const profileId = Number(buyerProfileId);
    if (!Number.isInteger(profileId) || profileId <= 0) {
      return Errors.badRequest(res, "buyerProfileId is required");
    }
    if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { buyerProfileId: profileId }))) return Errors.notFound(res, "Buyer profile");
    const qualification = await buyerQualificationBotService.startQualification(
      org.id,
      profileId
    );
    res.status(201).json({ qualification });
  } catch (err) {
    answerQualificationFailure(res, err, "buyer qualification");
  }
});

// Get qualification by ID
router.get("/:id", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const owned = await requireOwnedQualification(req, res, await leadViewerForRequest(req));
    if (owned === null) return;
    const id = owned.id;
    const qualification = await buyerQualificationBotService.getQualificationById(
      req.organization.id,
      id,
    );
    if (!qualification) return Errors.notFound(res, "Qualification");
    res.json({ qualification });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// All qualified buyers for org
router.get("/org/qualified", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const buyers = await linkedVisibleTo(org.id, await leadViewerForRequest(req), await buyerQualificationBotService.getQualifiedBuyers(org.id));
    res.json({ buyers });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// High-risk buyers
router.get("/org/high-risk", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const buyers = await linkedVisibleTo(org.id, await leadViewerForRequest(req), await buyerQualificationBotService.getHighRiskBuyers(org.id));
    res.json({ buyers });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Run financial check
router.post("/:id/financial", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const owned = await requireOwnedQualification(req, res, await leadViewerForRequest(req));
    if (owned === null) return;
    const id = owned.id;
    const result = await buyerQualificationBotService.runFinancialCheck(req.organization.id, id);
    res.json({ result });
  } catch (err) {
    answerQualificationFailure(res, err, "buyer qualification check");
  }
});

// Run background checks
router.post("/:id/background", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const owned = await requireOwnedQualification(req, res, await leadViewerForRequest(req));
    if (owned === null) return;
    const id = owned.id;
    const result = await buyerQualificationBotService.runBackgroundChecks(req.organization.id, id);
    res.json({ result });
  } catch (err) {
    answerQualificationFailure(res, err, "buyer qualification check");
  }
});

// Assess financing readiness
router.post("/:id/financing", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const owned = await requireOwnedQualification(req, res, await leadViewerForRequest(req));
    if (owned === null) return;
    const id = owned.id;
    const result = await buyerQualificationBotService.assessFinancingReadiness(req.organization.id, id);
    res.json({ result });
  } catch (err) {
    answerQualificationFailure(res, err, "buyer qualification check");
  }
});

// Generate full assessment
router.post("/:id/assess", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const owned = await requireOwnedQualification(req, res, await leadViewerForRequest(req));
    if (owned === null) return;
    const id = owned.id;
    const assessment = await buyerQualificationBotService.generateAssessment(req.organization.id, id);
    res.json({ assessment });
  } catch (err) {
    answerQualificationFailure(res, err, "buyer qualification assessment");
  }
});

// Get qualification report
router.get("/:id/report", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const owned = await requireOwnedQualification(req, res, await leadViewerForRequest(req));
    if (owned === null) return;
    const id = owned.id;
    const report = await buyerQualificationBotService.generateQualificationReport(req.organization.id, id);
    res.json({ report });
  } catch (err) {
    answerQualificationFailure(res, err);
  }
});

// Estimate closing probability
router.get("/:id/probability", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const owned = await requireOwnedQualification(req, res, await leadViewerForRequest(req));
    if (owned === null) return;
    const id = owned.id;
    const propertyId = parseInt(String(req.query.propertyId));
    if (isNaN(propertyId)) return Errors.badRequest(res, "propertyId query param is required");
    // The BUYER PROFILE id off the owned row, not the qualification id. Passing
    // `id` here read `buyer_profiles` by a `buyer_qualifications` key — see
    // requireOwnedQualification above. The org goes with it so the service can
    // scope both of its reads; `propertyId` is caller-supplied and was never
    // checked at all.
    const probability = await buyerQualificationBotService.estimateClosingProbability(
      req.organization.id,
      owned.buyerProfileId,
      propertyId,
    );
    res.json({ probability });
  } catch (err) {
    // An unknown or foreign ?propertyId= is a 404 "Property", not a 500.
    answerQualificationFailure(res, err);
  }
});

// Update qualification status
router.patch("/:id/status", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const owned = await requireOwnedQualification(req, res, await leadViewerForRequest(req));
    if (owned === null) return;
    const id = owned.id;
    // The column is free text: only the four service-named statuses may be
    // written. An unknown status is a 400 naming the field, not a stored row
    // that every "qualified" listing then silently omits (D-6a).
    const { status } = updateStatusSchema.parse(req.body);
    // updateQualificationStatus(organizationId, qualificationId, status) — notes not accepted.
    const qualification = await buyerQualificationBotService.updateQualificationStatus(req.organization.id, id, status);
    if (!qualification) return Errors.notFound(res, "Qualification");
    res.json({ qualification });
  } catch (err) {
    answerQualificationFailure(res, err, "qualification status");
  }
});

export default router;
