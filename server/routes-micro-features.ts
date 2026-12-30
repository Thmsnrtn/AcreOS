/**
 * Section 1: Daily Workflow Micro-Features
 * - Quick capture lead from field (OCR)
 * - Neighbor outreach
 * - Closing cost estimates
 * - Activity timeline
 * - Unified search
 * - Priority action
 */

import { DIRECT_MAIL_TEMPLATES } from "@shared/outreach/templates";
import { isOutreachLanguage } from "@shared/outreach/outreachLanguage";
import type { Express } from "express";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { storage } from "./storage";
import type { InsertLead } from "@shared/schema";
import { Errors, sendError } from "./utils/errors";
import { logger } from "./utils/logger";
import { estimateClosingCosts } from "./services/closingCostEstimator";
import { isPropertyClass, PROPERTY_CLASSES } from "@shared/regulatory/transferTax";
import { routeParam } from "./utils/routeParams";
import { mapboxToken } from "./utils/mapboxToken";
import { leadViewerForRequest, newLeadAssignee } from "./utils/assignedLeadScope";
import { visiblePage } from "./services/noticeLeadScope";
import { activityVisibleTo } from "./services/activityForViewer";

export function registerMicroFeatureRoutes(app: Express): void {

  // ─── Quick Capture Lead from Field (1c) ───────────────────────────
  app.post("/api/leads/quick-capture", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { image } = req.body;

      if (!image || typeof image !== "string") {
        return Errors.badRequest(res, "Base64 image required");
      }

      // OCR via documentIntelligence
      let extractedText = "";
      // True only once the image is actually stored (DEFECT-0164 audit): the
      // response said imageAttached: true even when the store threw.
      let imageAttached = false;
      let photoRead = true;
      try {
        const { documentIntelligenceService } = await import("./services/documentIntelligence");
        const dataUrl = image.startsWith("data:") ? image : `data:image/jpeg;base64,${image}`;
        // Use extractText directly with a temp doc record
        const doc = await documentIntelligenceService.uploadDocument(org.id, {
          // TODO(tsc): DocumentType has no "other"/generic member; a field
          // photo is a catch-all. Using "contract" (most generic parser) until
          // documentIntelligence.ts DocumentType gains an "other" variant.
          documentType: "contract",
          documentName: "Quick Capture — Field Photo",
          fileUrl: dataUrl,
        });
        imageAttached = true;
        // The doc was just created above with fileUrl: dataUrl, and extractText
        // now reads the URL off the row — so this passes the org instead of
        // re-supplying a value the service already has.
        extractedText = await documentIntelligenceService.extractText(doc.id, org.id);
      } catch (err) {
        photoRead = false;
        logger.error("Quick capture OCR failed", err instanceof Error ? err : undefined);
      }

      // Extract contact info from OCR text
      const extracted = extractContactInfo(extractedText);

      if (!extracted.phone && !extracted.name && !extracted.address) {
        return res.json({
          lead: null,
          extracted,
          imageAttached,
          message: photoRead
            ? "No readable contact info found"
            : "We couldn't read this photo, so no lead was added. Try again, or type the details in.",
        });
      }

      // Create lead with whatever we captured
      const nameParts = (extracted.name || "Unknown").split(" ");
      // storage.createLead's declared signature omits organizationId; the repo
      // impl requires it. Build a typed intermediate so org reaches the write.
      const leadInput: InsertLead & { organizationId: number } = {
        organizationId: org.id,
        firstName: nameParts[0] || "Unknown",
        lastName: nameParts.slice(1).join(" ") || "",
        phone: extracted.phone || undefined,
        address: extracted.address || undefined,
        source: "field_capture",
        assignedTo: await newLeadAssignee(req),
        status: "new",
        type: "seller",
        notes: `Captured from field photo. OCR text: ${extractedText.substring(0, 500)}`,
      };
      const lead = await storage.createLead(leadInput);

      res.json({
        lead: { id: lead.id, firstName: lead.firstName, phone: lead.phone },
        extracted,
        imageAttached,
      });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // GET /api/properties/:id/neighbors (Neighbor Outreach, 1d) was deleted
  // 2026-12-16 (DEFECT-0171; founder ruling 7768525063).
  // It could only answer an empty list: it called a `lookupNearbyParcels`
  // that services/parcel never exported, so its property-table fallback
  // (a capped read) never ran, and its client component was mounted nowhere.

  // ─── Closing Cost Estimate (1e) ───────────────────────────────────
  app.get("/api/closing-costs/estimate", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { state, county, salePrice, annualTax, propertyClass } = req.query;
      if (propertyClass !== undefined && propertyClass !== "" && !isPropertyClass(propertyClass)) {
        return Errors.badRequest(res, `propertyClass must be one of: ${PROPERTY_CLASSES.join(", ")}`);
      }

      if (!state || !county || !salePrice) {
        return Errors.badRequest(res, "state, county, and salePrice are required");
      }

      const price = Number(salePrice);
      if (!isFinite(price) || price <= 0) {
        return Errors.badRequest(res, "salePrice must be a positive number");
      }

      const tax = annualTax ? Number(annualTax) : undefined;
      const estimate = estimateClosingCosts(
        String(state),
        String(county),
        price,
        tax && isFinite(tax) ? tax : undefined,
        undefined,
        isPropertyClass(propertyClass) ? propertyClass : undefined,
      );

      res.json(estimate);
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // ─── Activity Timeline (2e) ───────────────────────────────────────
  app.get("/api/activity/:entityType/:entityId", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const entityType = routeParam(req.params.entityType);
      const entityId = routeParam(req.params.entityId);

      const validTypes = ["lead", "deal", "property", "note"];
      if (!validTypes.includes(entityType)) {
        return Errors.badRequest(res, `entityType must be one of: ${validTypes.join(", ")}`);
      }

      const id = Number(entityId);
      if (!isFinite(id)) return Errors.badRequest(res, "entityId must be a number");

      // Pull from activity log
      const { db } = await import("./storage");
      const { activityLog } = await import("@shared/schema");
      const { eq, and, desc } = await import("drizzle-orm");

      // Someone who sees only their assigned leads gets the entries they may see,
      // and none on a record that is not theirs, as on one that does not exist.
      const viewer = await leadViewerForRequest(req);
      const events = await visiblePage(
        viewer,
        { limit: 100 },
        (limit, offset) => db
          .select()
          .from(activityLog)
          .where(
            and(
              eq(activityLog.organizationId, org.id),
              eq(activityLog.entityType, entityType),
              eq(activityLog.entityId, id)
            )
          )
          .orderBy(desc(activityLog.createdAt), desc(activityLog.id))
          .limit(limit)
          .offset(offset),
        (rows) => activityVisibleTo(org.id, viewer, rows),
      );

      res.json({ events });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // ─── Unified Search (2a) ──────────────────────────────────────────
  //
  // GET /api/search WAS registered here and is DELETED (2026-08-27). It was
  // unreachable: routes.ts registers the same path earlier (routes.ts:943,
  // the fullTextSearch handler) and Express matches in registration order, so
  // this GROUPED-shape handler ({results: Record<type, SearchResult[]>}) never
  // served a request. The command palette was written against THIS dead shape
  // and crashed on any search with hits until 2026-08-27, when it was
  // repointed at the live flat contract. Do not re-add a second /api/search;
  // the live contract is {results: SearchResult[], query, total}.

  // ─── Field / Driving-for-Dollars endpoints ─────────────────────────
  // STR-023/024/025: land investors using AcreOS in the field need to
  // (a) find parcels near a GPS pin, (b) convert GPS → address, and
  // (c) search their property list by address or APN. Without these
  // the mobile driving-for-dollars loop is broken.

  // STR-024: GET /api/geocode/reverse?lat&lng  (proxies Mapbox)
  app.get("/api/geocode/reverse", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const lat = Number(req.query.lat);
      const lng = Number(req.query.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return Errors.badRequest(res, "lat and lng are required numeric query params");
      }
      // One rule for which token names count (server/utils/mapboxToken.ts),
      // shared with the setup wizard's check and every readiness surface.
      const token = mapboxToken.resolve()?.value;
      if (!token) {
        return sendError(
          res,
          503,
          "SERVICE_UNAVAILABLE",
          "Reverse geocoding isn't available yet — the map provider isn't configured. Address lookup will work once it's set up.",
        );
      }
      const url = `https://api.mapbox.com/geocoding/v5/mapbox.places/${lng},${lat}.json?access_token=${encodeURIComponent(token)}&types=address,place,postcode,region,country`;
      const resp = await fetch(url);
      if (!resp.ok) {
        logger.warn("[geocode/reverse] mapbox non-ok", { metadata: { status: resp.status } });
        return sendError(res, 502, "UPSTREAM_ERROR", "The geocoding service is temporarily unavailable. Try again in a moment.");
      }
      const data = (await resp.json()) as any;
      const place = data?.features?.[0];
      res.json({
        address: place?.place_name ?? null,
        components: (data?.features ?? []).map((f: any) => ({
          id: f.id,
          type: f.place_type?.[0],
          text: f.text,
          placeName: f.place_name,
        })),
      });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // GET /api/parcels/search (STR-025) and GET /api/counties (STR-013) were
  // deleted 2026-12-16 (DEFECT-0171; founder ruling
  // 7768525063). Neither had a client caller, and both read the capped
  // property list, so past 5000 properties search missed the oldest and the
  // county counts were wrong.

  // ─── STR-014: /api/direct-mail/templates ───────────────────────────
  // Minimal stock template library so the mail-campaign journey can pick
  // a template instead of hitting a 404 at step 4.
  // W5b: the library lives in shared/outreach/templates.ts, in English and
  // Spanish, so the ethical-outreach test reads the same copy this serves.
  // `?language=es` is the CUSTOMER's choice of campaign language — nothing
  // about the audience picks it.
  app.get("/api/direct-mail/templates", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const language = isOutreachLanguage(req.query.language) ? req.query.language : "en";
    res.json({ language, templates: DIRECT_MAIL_TEMPLATES[language] });
  });

  // ─── STR-017: /api/fema/flood-zone ─────────────────────────────────
  // Proxies FEMA's National Flood Hazard Layer (public ArcGIS service).
  // Cached on the client by query params, so a naive pass-through is fine.
  app.get("/api/fema/flood-zone", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const lat = Number(req.query.lat);
      const lng = Number(req.query.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return Errors.badRequest(res, "lat and lng are required numeric query params");
      }
      // FEMA NFHL REST layer 28 = flood hazard zones
      const url = `https://hazards.fema.gov/gis/nfhl/rest/services/public/NFHL/MapServer/28/query?geometry=${lng},${lat}&geometryType=esriGeometryPoint&inSR=4326&spatialRel=esriSpatialRelIntersects&outFields=FLD_ZONE,ZONE_SUBTY,SFHA_TF&returnGeometry=false&f=json`;
      let data: any = null;
      try {
        const resp = await fetch(url);
        if (resp.ok) data = await resp.json();
      } catch (err) {
        logger.warn("[fema] upstream fetch failed", err instanceof Error ? err : undefined);
      }
      const feature = data?.features?.[0]?.attributes;
      res.json({
        lat,
        lng,
        floodZone: feature?.FLD_ZONE ?? null,
        zoneSubtype: feature?.ZONE_SUBTY ?? null,
        specialFloodHazardArea: feature?.SFHA_TF === "T",
        source: feature ? "FEMA NFHL" : "unavailable",
      });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // GET /api/due-diligence (STR-018, the parent listing) was deleted
  // 2026-12-16 (DEFECT-0171; founder ruling 7768525063).
  // No client called it (the hook reads /api/due-diligence/:propertyId), it
  // read the capped property list, and it reported itemCount: 0 for every
  // property whatever its real items were.

  // /api/getting-started/checklist (STR-022) was deleted 2026-09-28
  // (DEFECT-0137 follow-up). It had no client caller, counted the seeded
  // sample book as the customer's own leads and properties, and hardcoded
  // three of its five items to done:false — a checklist that could never be
  // completed. The canonical one is GET /api/onboarding/checklist-status.

}

// ─── Helpers ──────────────────────────────────────────────────────────

function extractContactInfo(text: string): { phone?: string; name?: string; address?: string } {
  if (!text) return {};

  // Phone: match US phone patterns
  const phoneMatch = text.match(/\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}/);
  const phone = phoneMatch ? phoneMatch[0].replace(/[^\d]/g, "").replace(/^(\d{3})(\d{3})(\d{4})$/, "($1) $2-$3") : undefined;

  // Name: look for "Call [Name]" or "Contact [Name]" or lines that look like names
  const nameMatch = text.match(/(?:call|contact|owner|agent|listing)\s*:?\s*([A-Z][a-z]+ [A-Z][a-z]+)/i);
  const name = nameMatch ? nameMatch[1] : undefined;

  // Address: look for street number + street name patterns
  const addrMatch = text.match(/\d{1,5}\s+[A-Za-z]+(?:\s+[A-Za-z]+){0,3}\s+(?:St|Ave|Blvd|Dr|Rd|Ln|Way|Ct|Pl|Hwy|Road|Street|Avenue|Drive|Lane|Court)/i);
  const address = addrMatch ? addrMatch[0] : undefined;

  return { phone, name, address };
}

