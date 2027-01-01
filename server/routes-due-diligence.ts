/**
 * T148 — Due Diligence Pods Routes
 *
 * GET  /api/due-diligence/dossier/:id              — get dossier by ID
 * GET  /api/due-diligence/property/:propertyId     — all dossiers for a property
 * GET  /api/due-diligence/:propertyId/title        — title research only
 * GET  /api/due-diligence/:propertyId/tax          — tax research only
 * GET  /api/due-diligence/:propertyId/environmental — environmental research
 * GET  /api/due-diligence/:propertyId/zoning       — zoning research
 * GET  /api/due-diligence/:propertyId/access       — access research
 * GET  /api/due-diligence/:propertyId/comps        — comparable sales
 * GET  /api/due-diligence/:propertyId/owner        — owner research
 * GET  /api/due-diligence/dossier/:id/summary      — executive summary
 * GET  /api/due-diligence/dossier/:id/recommendation — go/no-go recommendation
 *
 * A dossier is asked for in one place: POST /api/ai/due-diligence/request.
 */

import { Router, type Request, type Response } from "express";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { dueDiligencePodService } from "./services/dueDiligencePods";
import { Errors, sendError } from "./utils/errors";
import { getOrganizationId } from "./types/request";
import { BoundedMap } from "./utils/boundedMap";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";
import { leadViewerForRequest } from "./utils/assignedLeadScope";
import { mayOpenRecord } from "./services/recordsForViewer";

const router = Router();

// Get dossier by ID
router.get("/dossier/:id", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id));
    if (isNaN(id)) return Errors.badRequest(res, "Invalid dossier ID");
    const dossier = await dueDiligencePodService.getDossier(id, getOrganizationId(req));
    if (!dossier || !(await mayOpenRecord(getOrganizationId(req), await leadViewerForRequest(req), { propertyId: dossier.propertyId }))) {
      return Errors.notFound(res, "Dossier");
    }
    res.json({ dossier });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Get all dossiers for a property
router.get("/property/:propertyId", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const propertyId = parseInt(routeParam(req.params.propertyId));
    if (isNaN(propertyId)) return Errors.badRequest(res, "Invalid property ID");
    // None on a property that is not theirs, as on one that does not exist.
    if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { propertyId }))) return res.json({ dossiers: [] });
    const dossiers = await dueDiligencePodService.getPropertyDossiers(org.id, propertyId);
    res.json({ dossiers });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Title research
router.get("/:propertyId/title", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const propertyId = parseInt(routeParam(req.params.propertyId));
    if (isNaN(propertyId)) return Errors.badRequest(res, "Invalid property ID");
    const findings = await dueDiligencePodService.researchTitle(propertyId, getOrganizationId(req));
    res.json({ findings });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Tax research
router.get("/:propertyId/tax", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const propertyId = parseInt(routeParam(req.params.propertyId));
    if (isNaN(propertyId)) return Errors.badRequest(res, "Invalid property ID");
    const findings = await dueDiligencePodService.researchTax(propertyId, getOrganizationId(req));
    res.json({ findings });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Environmental research
router.get("/:propertyId/environmental", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const propertyId = parseInt(routeParam(req.params.propertyId));
    if (isNaN(propertyId)) return Errors.badRequest(res, "Invalid property ID");
    const findings = await dueDiligencePodService.researchEnvironmental(propertyId, getOrganizationId(req));
    res.json({ findings });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Zoning research
router.get("/:propertyId/zoning", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const propertyId = parseInt(routeParam(req.params.propertyId));
    if (isNaN(propertyId)) return Errors.badRequest(res, "Invalid property ID");
    const findings = await dueDiligencePodService.researchZoning(propertyId, getOrganizationId(req));
    res.json({ findings });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Access research
router.get("/:propertyId/access", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const propertyId = parseInt(routeParam(req.params.propertyId));
    if (isNaN(propertyId)) return Errors.badRequest(res, "Invalid property ID");
    const findings = await dueDiligencePodService.researchAccess(propertyId, getOrganizationId(req));
    res.json({ findings });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Comparable sales
router.get("/:propertyId/comps", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const propertyId = parseInt(routeParam(req.params.propertyId));
    if (isNaN(propertyId)) return Errors.badRequest(res, "Invalid property ID");
    const findings = await dueDiligencePodService.researchComps(propertyId, getOrganizationId(req));
    res.json({ findings });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Owner research
router.get("/:propertyId/owner", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const propertyId = parseInt(routeParam(req.params.propertyId));
    if (isNaN(propertyId)) return Errors.badRequest(res, "Invalid property ID");
    if (!(await mayOpenRecord(getOrganizationId(req), await leadViewerForRequest(req), { propertyId }))) return Errors.notFound(res, "Property");
    const findings = await dueDiligencePodService.researchOwner(propertyId, getOrganizationId(req));
    res.json({ findings });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Executive summary for a dossier
router.get("/dossier/:id/summary", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id));
    if (isNaN(id)) return Errors.badRequest(res, "Invalid dossier ID");
    const dossier = await dueDiligencePodService.getDossier(id, getOrganizationId(req));
    if (!dossier || !(await mayOpenRecord(getOrganizationId(req), await leadViewerForRequest(req), { propertyId: dossier.propertyId }))) {
      return Errors.notFound(res, "Dossier");
    }
    const summary = await dueDiligencePodService.aggregateToExecutiveSummary(dossier);
    res.json({ summary });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// Go/No-go recommendation
router.get("/dossier/:id/recommendation", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const id = parseInt(routeParam(req.params.id));
    if (isNaN(id)) return Errors.badRequest(res, "Invalid dossier ID");
    const dossier = await dueDiligencePodService.getDossier(id, getOrganizationId(req));
    if (!dossier || !(await mayOpenRecord(getOrganizationId(req), await leadViewerForRequest(req), { propertyId: dossier.propertyId }))) {
      return Errors.notFound(res, "Dossier");
    }
    // generateRecommendation takes the calculated scores + findings, both
    // persisted on the dossier row (was incorrectly called with the whole row).
    const scores = {
      investabilityScore: dossier.investabilityScore ?? 0,
      riskScore: dossier.riskScore ?? 0,
      breakdown: dossier.scoreBreakdown ?? {},
    } as Parameters<typeof dueDiligencePodService.generateRecommendation>[0];
    const recommendation = await dueDiligencePodService.generateRecommendation(
      scores,
      (dossier.findings ?? {}) as Parameters<typeof dueDiligencePodService.generateRecommendation>[1],
      getOrganizationId(req),
    );
    res.json({ recommendation });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// =====================
// FULL DD REPORT PDF (6 pages)
// =====================

router.get("/:propertyId/dd-report", isAuthenticated, getOrCreateOrg, async (req: Request, res: Response) => {
  try {
    const org = req.organization;
    const propertyId = parseInt(routeParam(req.params.propertyId));
    if (isNaN(propertyId)) return Errors.badRequest(res, "Invalid property ID");

    if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { propertyId }))) return Errors.notFound(res, "Property");

    const { generateFullReport } = await import("./services/dueDiligenceReportGenerator");
    const result = await generateFullReport(propertyId, org.id);

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename=dd-report-${propertyId}.pdf`);
    res.send(result.pdf);
  } catch (err) {
    Errors.internal(res, err);
  }
});

// =====================
// PUBLIC DD PREVIEW (lead magnet) — no auth, rate limited
// =====================

const previewRateLimits = new BoundedMap<string, { count: number; date: string }>(10_000);

router.post("/public/dd-preview", async (req: Request, res: Response) => {
  try {
    const { apn, state, email } = req.body;
    if (!apn || !state) return Errors.badRequest(res, "apn and state are required");

    // Rate limit: 3/day per IP, 10/day per email
    const ip = req.ip || "unknown";
    const today = clock.now().toISOString().slice(0, 10);
    const ipKey = `ip:${ip}`;
    const ipEntry = previewRateLimits.get(ipKey);

    if (ipEntry && ipEntry.date === today && ipEntry.count >= 3) {
      return sendError(res, 429, "TOO_MANY_REQUESTS", "Preview limit reached. Sign up for unlimited reports.");
    }

    if (!ipEntry || ipEntry.date !== today) {
      previewRateLimits.set(ipKey, { count: 1, date: today });
    } else {
      ipEntry.count++;
    }

    if (email) {
      const emailKey = `email:${email}`;
      const emailEntry = previewRateLimits.get(emailKey);
      if (emailEntry && emailEntry.date === today && emailEntry.count >= 10) {
        return sendError(res, 429, "TOO_MANY_REQUESTS", "Email preview limit reached.");
      }
      if (!emailEntry || emailEntry.date !== today) {
        previewRateLimits.set(emailKey, { count: 1, date: today });
      } else {
        emailEntry.count++;
      }
    }

    const { generatePreviewReport } = await import("./services/dueDiligenceReportGenerator");
    const pdf = await generatePreviewReport(apn, state);

    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename=dd-preview-${apn}.pdf`);
    res.send(pdf);
  } catch (err) {
    Errors.internal(res, err);
  }
});

export default router;
