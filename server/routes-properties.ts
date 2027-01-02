import type { Express } from "express";
import { storage, db } from "./storage";
import { z } from "zod";
import { insertPropertySchema, landStatusSchema, notes, properties, rentalLeases } from "@shared/schema";
import { and, eq, inArray, ne } from "drizzle-orm";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { checkUsageLimit } from "./services/usageLimits";
import { refusePlanLimit } from "./middleware/usageLimitGate";
import { usageMeteringService, creditService } from "./services/credits";
import { parseCSV, importProperties, exportPropertiesToCSV, getExpectedColumns, type ExportFilters } from "./services/importExport";
import { CsvInputError, CSV_INPUT_REFUSAL_COPY } from "./services/csvInputRefusal";
import { propertyEnrichmentService } from "./services/propertyEnrichment";
import { recordParcelObservations } from "./services/data-cache/observation-log";
import { Errors, sendErrorWithFields } from "./utils/errors";
// A declared permission that nothing enforces is not a permission.
import { requirePermission } from "./utils/permissions";
import { logger } from "./utils/logger";
import { createUploadMiddleware, validateFileMiddleware } from "./middleware/fileUploadSecurity";
import { listPropertiesContract } from "@shared/contracts";
import { validateResponse } from "./utils/contractResponse";
import { compsGuard } from "./middleware/expensiveEndpointGuard";
// Wave B "Wire the engine": property automations never ran because nothing
// emitted property.created / property.status_changed. Both emitters are
// fire-and-forget and no-op unless the pipeline status genuinely changed.
import { emitPropertyCreated, emitPropertyStatusChanged } from "./services/propertyEvents";
import { CSV_IMPORT_MAX_ROWS_PER_FILE } from "@shared/product-limits";
import { clock } from "./utils/clock";
import { saleResultFor } from "./services/saleResult";
import { routeParam } from "./utils/routeParams";
import { liveNote } from "./storage/liveNotes";
import { samePin } from "@shared/property/samePin";
import { leadViewerForRequest } from "./utils/assignedLeadScope";
import { mayOpenRecord } from "./services/recordsForViewer";
import { decodeCsvText } from "@shared/csv/decodeCsvText";
import { DEALS_GOING_CHANGED, type DealsGoing } from "@shared/property/dealsGoing";
import { DealsGoingChanged, dealsGoingWith } from "./storage/deleteDeals";
import { refusedOr } from "./utils/refusedOr";

// Write schemas for POST / PUT / bulk-update. `land_status` is a free-text
// column, so drizzle-zod's insert schema accepts ANY string for it; the
// automation gate (utils/landStatus.ts) then reads an unrecognised value as
// "not fee", and people read it as nothing. Every route write narrows it to
// the real statuses here, and the repository refuses the rest
// (assertWritableLandStatus) for writers that do not come through a route.
// insertPropertySchema already omits organizationId, so no further omit needed.
const propertyWriteSchema = insertPropertySchema.extend({ landStatus: landStatusSchema.optional() });
// deletedAt/deletedBy belong to the delete/restore paths, not a generic edit.
const updatePropertySchema = propertyWriteSchema.partial().omit({ deletedAt: true, deletedBy: true });

// Zod schema for comps search
const compsSearchSchema = z.object({
  lat: z.number({ message: "lat is required" }),
  lng: z.number({ message: "lng is required" }),
  radius: z.number().min(0.1).max(50).optional(),
  subjectAcreage: z.number().min(0).optional(),
  filters: z.object({
    minAcreage: z.number().optional(),
    maxAcreage: z.number().optional(),
    propertyType: z.string().optional(),
    minSaleDate: z.string().optional(),
    maxSaleDate: z.string().optional(),
    maxResults: z.number().int().positive().optional(),
  }).optional(),
});

// Zod schema for parcel lookup
const parcelLookupSchema = z.object({
  apn: z.string().optional(),
  lat: z.number().optional(),
  lng: z.number().optional(),
  state: z.string().optional(),
  county: z.string().optional(),
}).refine(
  (data) => data.apn || (data.lat !== undefined && data.lng !== undefined),
  { message: "Provide either APN or coordinates (lat/lng)" }
);

// Task #202: Zod schemas for bulk operations
const bulkIdsSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1, "ids must be a non-empty array"),
});
const goingCount = z.coerce.number().int().min(0).default(0);
/** What the window showed before the delete. A request that says nothing was shown nothing. */
const dealsGoingSchema: z.ZodType<DealsGoing, unknown> = z.object({ deals: goingCount, closed: goingCount, documentsOut: goingCount, rehabs: goingCount });
const bulkDeleteSchema = bulkIdsSchema.extend({ shown: dealsGoingSchema.default({ deals: 0, closed: 0, documentsOut: 0, rehabs: 0 }) });
const bulkUpdateSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1, "ids must be a non-empty array"),
  updates: updatePropertySchema,
});

// Helper function to calculate distance in miles between two coordinates
function calculateDistanceMiles(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 3959;
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLng = (lng2 - lng1) * Math.PI / 180;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLng / 2) * Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

// One definition, shared with Pax's product facts (shared/product-limits.ts).
const MAX_CSV_IMPORT_ROWS = CSV_IMPORT_MAX_ROWS_PER_FILE;

// ── HYB-DEF-1 — a parcel that secures a live serviced note is not deletable ──
//
// The serviced-note status model (shared/schema.ts `notes.status` comment;
// the identical enum in routes-finance.ts's note-update schema and in
// ai/tools.ts) is: pending | active | paid_off | defaulted | foreclosed.
// Of those, `paid_off` and `foreclosed` are terminal — the loan is finished.
// `sold` is named as a finished state alongside them by the borrower-portal
// payment path (portalPaymentPosting.ts: "finished (`paid_off`,
// `foreclosed`, `sold`)"), so it is terminal here too. Every other status —
// pending, active, defaulted, and the legacy late/delinquent values the
// payment paths still accept as live — is a note still being serviced
// against this parcel.
export const TERMINAL_SERVICED_NOTE_STATUSES: ReadonlySet<string> = new Set([
  "paid_off",
  "foreclosed",
  "sold",
]);

/** The subset of `rows` (notes pointing at one property) that still encumber it. */
export function liveSecuringNotes<T extends { status: string }>(rows: readonly T[]): T[] {
  return rows.filter((n) => !TERMINAL_SERVICED_NOTE_STATUSES.has(n.status));
}

/**
 * Why a property may not be deleted, or null when it may be.
 *
 * `notes.property_id` is ON DELETE SET NULL and the property delete is a
 * soft delete, so deleting a securing parcel would not error — it would
 * quietly take the collateral record out from under a note that is still
 * being serviced, and the land book and the notes book would disagree
 * about what stands behind the loan. Refuse instead, and name the notes
 * so the operator knows exactly what is in the way. Mirrors the rental
 * unit guard (`unitDeletionRefusal`, routes-rentals.ts): a pure refusal
 * predicate, a 400 via Errors.badRequest, and a structured `code` in
 * details.
 *
 * Pure so the refusal itself is testable without a database.
 */
export function propertyDeletionRefusal(
  securingNotes: ReadonlyArray<{ id: number; status: string }>,
): string | null {
  const live = liveSecuringNotes(securingNotes);
  if (live.length === 0) return null;
  const named = live.map((n) => `note ${n.id} (${n.status})`).join(", ");
  return (
    `This property still secures ${live.length === 1 ? "a live serviced note" : `${live.length} live serviced notes`}: ${named}. ` +
    `Deleting it would remove the collateral record from under ${live.length === 1 ? "a note that is" : "notes that are"} still being serviced. ` +
    `Pay off, foreclose, or sell the note first — the property can be deleted once no live note is secured by it.`
  );
}

/** A lease that is running, on a property that is still on the books. */
interface RunningLease {
  leaseId: string;
  status: string;
  propertyId: number;
  address: string | null;
  apn: string | null;
}

/**
 * The leases that keep these properties from being deleted: the ones the rent
 * cycle charges. Ids of properties already deleted are ignored, as the delete
 * itself ignores them.
 */
async function runningLeasesOn(orgId: number, propertyIds: number[]): Promise<RunningLease[]> {
  return db.select({
    leaseId: rentalLeases.id,
    status: rentalLeases.status,
    propertyId: rentalLeases.propertyId,
    address: properties.address,
    apn: properties.apn,
  })
    .from(rentalLeases)
    .innerJoin(properties, and(eq(properties.id, rentalLeases.propertyId), eq(properties.organizationId, orgId)))
    .where(and(
      eq(rentalLeases.organizationId, orgId),
      inArray(rentalLeases.propertyId, propertyIds),
      inArray(rentalLeases.status, ["active", "pending_signature"]),
      ne(properties.status, "deleted"),
    ));
}

/**
 * Why a rental property may not be deleted, or null when it may be. The delete
 * is a soft delete that never touched the leases, so rent kept being charged,
 * and called late, for a building the operator had removed. Same idiom as
 * propertyDeletionRefusal above. `name` is for the bulk delete, where "this
 * property" would not say which. Pure.
 */
function propertyLeaseDeletionRefusal(
  leases: ReadonlyArray<{ status: string }>,
  name = "This property",
): string | null {
  if (leases.length === 0) return null;
  const waiting = leases.filter((l) => l.status === "pending_signature").length;
  const running = leases.length - waiting;
  const counts = [
    running > 0 ? `${running} active lease${running === 1 ? "" : "s"}` : null,
    waiting > 0 ? `${waiting} lease${waiting === 1 ? "" : "s"} waiting for signature` : null,
  ].filter(Boolean).join(" and ");
  return (
    `${name} still has ${counts}. Rent is charged for as long as a lease is running. ` +
    `End ${leases.length === 1 ? "it" : "each one"} on the Leases page first, then delete the property.`
  );
}

const upload = createUploadMiddleware({ maxSizeMB: 5, allowedTypes: ["text"] });
const validateCSV = validateFileMiddleware(["text"]);

// A comma-separated list of up to 100 positive int4 ids (DEFECT-0168).
const idList = z
  .string()
  .max(1200)
  .regex(/^\d+(,\d+)*$/)
  .transform((v) => [...new Set(v.split(",").map(Number))])
  .refine((v) => v.length <= 100, "at most 100 ids")
  .refine((v) => v.every((n) => n > 0 && n <= 2147483647), "ids out of range");

// Zod schema for pagination query params
const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  sortBy: z.string().default("createdAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
  // Server-side search and lookup (DEFECT-0168). Every property picker read
  // page 1 of 100 and filtered it in the browser, so the 101st-newest
  // property could not be chosen, and every "find the deal's property" read
  // came back missing. `q` searches APN / county / state / address / city /
  // zip; `ids` fetches up to 100 named properties; `excludeStatus` drops one
  // status (a seller-finance note picks from unsold land).
  q: z.string().max(100).optional(),
  ids: idList.optional(),
  // The properties whose seller is one of these leads (offers' campaign
  // preview values each selected lead by its property).
  sellerIds: idList.optional(),
  excludeStatus: z.string().max(40).optional(),
});

export function registerPropertyRoutes(app: Express): void {
  const api = app;

  // ── Rosy River B9 — Property report PDF ─────────────────────────────────
  // Registered BEFORE /api/properties/:id so the .pdf suffix doesn't get
  // swallowed by the generic detail handler.
  api.get(
    "/api/properties/:id/report.pdf",
    isAuthenticated,
    getOrCreateOrg,
    async (req, res) => {
      try {
        const org = req.organization;
        const propertyId = parseInt(routeParam(req.params.id), 10);
        if (!Number.isFinite(propertyId)) {
          return Errors.badRequest(res, "Invalid property id");
        }
        if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { propertyId }))) return Errors.notFound(res, "Property");
        const { generatePropertyReport } = await import("./services/propertyReportPdf");
        const doc = await generatePropertyReport({
          propertyId,
          organizationId: org.id,
        });
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader(
          "Content-Disposition",
          `inline; filename="property-${propertyId}.pdf"`,
        );
        doc.pipe(res);
        doc.end();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg === "Property not found") {
          return Errors.notFound(res, "Property");
        }
        return Errors.internal(res, err);
      }
    },
  );

  // PROPERTIES (INVENTORY)
  // ============================================

  api.get("/api/properties", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;

    const pagination = paginationQuerySchema.safeParse(req.query);
    if (!pagination.success) {
      return Errors.badRequest(res, "Invalid pagination parameters", pagination.error.issues);
    }
    const { page, pageSize, sortBy, sortOrder, q, ids, sellerIds, excludeStatus } = pagination.data;

    const result = await storage.getPropertiesPaginated(
      org.id,
      { page, pageSize, sortBy, sortOrder },
      { q, ids, sellerIds, excludeStatus },
    );

    // T3-3E Phase 3 — contract response validation. dev/test throws on drift,
    // prod warns + sends unchanged. Same envelope shape as before.
    res.json(
      validateResponse(
        listPropertiesContract.responseSchema,
        {
          data: result.data,
          total: result.total,
          page: result.page,
          pageSize: result.pageSize,
          totalPages: result.totalPages,
        },
        "GET /api/properties",
      ),
    );
  });
  
  // STR-023: GET /api/properties/by-location — registered BEFORE /:id so
  // Express resolves the verb-style path to this handler rather than
  // treating "by-location" as an :id and NaN-querying the DB.
  api.get("/api/properties/by-location", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const lat = Number(req.query.lat);
      const lng = Number(req.query.lng);
      const radius = Number(req.query.radius) || 5;
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return Errors.badRequest(res, "lat and lng are required numeric query params");
      }
      if (Math.abs(lat) > 90 || Math.abs(lng) > 180) {
        return Errors.badRequest(res, "lat must be in [-90, 90] and lng in [-180, 180]");
      }
      const clampedRadius = Math.min(Math.max(radius, 0.1), 50);
      const { findNearbyProperties } = await import("./services/propertyIntelligenceEnhancements");
      const nearby = await findNearbyProperties(org.id, lat, lng, clampedRadius);
      const withDistance = nearby.map((p: any) => {
        const pLat = p.latitude ? Number(p.latitude) : null;
        const pLng = p.longitude ? Number(p.longitude) : null;
        const R = 3959; // miles
        let distanceMiles: number | null = null;
        if (pLat !== null && pLng !== null) {
          const dLat = ((pLat - lat) * Math.PI) / 180;
          const dLng = ((pLng - lng) * Math.PI) / 180;
          const a =
            Math.sin(dLat / 2) ** 2 +
            Math.cos((lat * Math.PI) / 180) * Math.cos((pLat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
          distanceMiles = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        }
        return { ...p, distanceMiles: distanceMiles !== null ? Number(distanceMiles.toFixed(2)) : null };
      });
      withDistance.sort((a, b) => (a.distanceMiles ?? Infinity) - (b.distanceMiles ?? Infinity));
      res.json({ properties: withDistance, count: withDistance.length, radius: clampedRadius, lat, lng });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // ── Land Snapshot — the canonical decision-grade LandProfile ────────────
  // Cache-first: serves the persisted free-enrichment bundle assembled into a
  // LandProfile. On a cold parcel (never enriched) it runs the fast
  // coordinate-only pre-warm live, then assembles. Registered BEFORE /:id so
  // "land-profile" isn't swallowed as an :id.
  api.get(
    "/api/properties/:id/land-profile",
    isAuthenticated,
    getOrCreateOrg,
    async (req, res) => {
      try {
        const org = req.organization;
        const id = Number(routeParam(req.params.id));
        if (!Number.isFinite(id) || id <= 0) {
          return Errors.notFound(res, "Property");
        }
        const property = await storage.getProperty(org.id, id);
        if (!property) return Errors.notFound(res, "Property");

        const { assembleLandProfile } = await import("./services/landProfile");
        const lat = property.latitude ? parseFloat(String(property.latitude)) : NaN;
        const lng = property.longitude ? parseFloat(String(property.longitude)) : NaN;

        // 1) Cache-first: use the persisted enrichment bundle if present.
        const cached = property.enrichmentData as
          | (import("./services/propertyEnrichment").EnrichmentResult & {
              lastEnrichedAt?: string;
            })
          | null
          | undefined;
        if (cached && (cached.provenance || cached.parcel || cached.hazards)) {
          return res.json(assembleLandProfile(property, cached, true));
        }

        // 2) Cold parcel: run the fast coordinate-only pre-warm live, then
        //    assemble. Falls back to an honest all-gaps profile if no coords.
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          const result = await propertyEnrichmentService.prewarmLandProfile(lat, lng, {
            organizationId: org.id,
            propertyId: id,
            state: property.state || undefined,
            county: property.county || undefined,
            apn: property.apn || undefined,
          });
          return res.json(assembleLandProfile(property, result, false));
        }

        // 3) No coordinates — assemble an honest, all-gaps profile.
        return res.json(assembleLandProfile(property, null, false));
      } catch (err) {
        return Errors.internal(res, err);
      }
    },
  );

  // export — registered BEFORE /api/properties/:id so the literal path wins (2026-07-11 route-order sweep).
  api.get("/api/properties/export", isAuthenticated, getOrCreateOrg, requirePermission("canExportData"), async (req, res) => {
    const org = req.organization;
    const csv = await exportPropertiesToCSV(org.id);
    const date = clock.now().toISOString().split("T")[0];
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename="properties-${date}.csv"`);
    res.send(csv);
  });

  api.get("/api/properties/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const id = Number(routeParam(req.params.id));
    // STR-023 defense-in-depth: reject non-numeric :id even if a sibling
    // verb-style path isn't registered above.
    if (!Number.isFinite(id) || id <= 0) {
      return Errors.notFound(res, "Property");
    }
    const property = await storage.getProperty(org.id, id);
    if (!property) return Errors.notFound(res, "Property");
    res.json(property);
  });

  // What the sale made, after the rehab, holding and closing costs recorded for it. `null` until it has sold.
  api.get("/api/properties/:id/sale-result", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const id = Number(routeParam(req.params.id));
    if (!Number.isInteger(id) || id <= 0) return Errors.notFound(res, "Property");
    try {
      const property = await storage.getProperty(org.id, id);
      if (!property) return Errors.notFound(res, "Property");
      res.json({ sale: await saleResultFor(org.id, property, property.soldPrice) });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.post("/api/properties", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      
      const usageCheck = await checkUsageLimit(org.id, "properties");
      if (!usageCheck.allowed) {
        return refusePlanLimit(res, usageCheck);
      }
      
      const numericFields = ["sizeAcres", "assessedValue", "marketValue", "purchasePrice", "listPrice", "soldPrice"];
      const sanitizedBody = { ...req.body };
      // F-D27: callers sometimes send `acreage` (matches lead form + everyday English)
      // while the property schema persists `sizeAcres`. Alias before validation so a
      // typed body of `{ acreage: 5 }` doesn't fail with "sizeAcres required".
      if (sanitizedBody.acreage !== undefined && sanitizedBody.sizeAcres === undefined) {
        sanitizedBody.sizeAcres = sanitizedBody.acreage;
        delete sanitizedBody.acreage;
      }
      for (const field of numericFields) {
        if (sanitizedBody[field] === "" || sanitizedBody[field] === null || sanitizedBody[field] === undefined) {
          delete sanitizedBody[field];
        } else if (typeof sanitizedBody[field] === "string") {
          const parsed = parseFloat(sanitizedBody[field]);
          if (!isNaN(parsed)) {
            sanitizedBody[field] = String(parsed);
          }
        }
      }

      // insertPropertySchema omits organizationId, so re-attach it for the
      // createProperty(InsertProperty & { organizationId }) contract.
      const input = propertyWriteSchema.parse({ ...sanitizedBody, organizationId: org.id });
      const property = await storage.createProperty({ ...input, organizationId: org.id });

      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "create",
        entityType: "property",
        entityId: property.id,
        changes: { after: input, fields: Object.keys(input) },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });

      // Wave B — property.created workflow trigger. Fire-and-forget: an
      // automation failure must never fail the property write.
      emitPropertyCreated(org.id, property);

      // Phase 3 Week 14 — Activation telemetry. Idempotent FIRST-occurrence.
      try {
        const { recordActivationEventAsync } = await import("./services/activation");
        recordActivationEventAsync({
          orgId: org.id,
          userId,
          eventName: "first_property_added",
          eventValue: { propertyId: property.id },
        });
      } catch { /* non-fatal */ }

      // Cache-first pre-warm: fire-and-forget the fast coordinate-only
      // land-profile enrich (flood/soil/elevation/etc. need only lat/lng) so the
      // first parcel-detail "Land Snapshot" view is warm (<800ms) instead of
      // cold-fetching ~8 federal endpoints live. The full ~21-category enrich
      // still runs on demand via /api/properties/:id/enrich.
      if (property.latitude && property.longitude) {
        const lat = parseFloat(String(property.latitude));
        const lng = parseFloat(String(property.longitude));
        if (Number.isFinite(lat) && Number.isFinite(lng)) {
          propertyEnrichmentService
            .prewarmLandProfile(lat, lng, {
              organizationId: org.id,
              propertyId: property.id,
              state: property.state || undefined,
              county: property.county || undefined,
              apn: property.apn || undefined,
            })
            .catch((err: Error) => {
              logger.error(`[Prewarm] Background pre-warm failed for property ${property.id}: ${err.message}`);
            });
        }
      }

      res.status(201).json(property);
    } catch (err: any) {
      if (err instanceof z.ZodError || err?.errors) {
        return Errors.badRequest(res, "Validation failed", (err.issues || []).map((e: any) => ({ field: e.path?.join?.('.') || '', message: e.message || String(e) })));
      }
      return Errors.internal(res, err);
    }
  });

  api.put("/api/properties/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = Number(routeParam(req.params.id));
      const existingProperty = await storage.getProperty(org.id, propertyId);
      if (!existingProperty) return Errors.notFound(res, "Property");

      const numericFields = ["sizeAcres", "assessedValue", "marketValue", "purchasePrice", "listPrice", "soldPrice"];
      const sanitizedBody = { ...req.body };
      for (const field of numericFields) {
        if (sanitizedBody[field] === "" || sanitizedBody[field] === null) {
          sanitizedBody[field] = null;
        } else if (sanitizedBody[field] !== undefined && typeof sanitizedBody[field] === "string") {
          const parsed = parseFloat(sanitizedBody[field]);
          if (!isNaN(parsed)) {
            sanitizedBody[field] = String(parsed);
          }
        }
      }
      
      const validated = updatePropertySchema.parse(sanitizedBody);
      // A field not sent is left alone; so is each key of `dueDiligenceData` not
      // sent (`updateProperty` merges that column in the database).
      const property = await storage.updateProperty(propertyId, validated, org.id);

      // Wave B — property.status_changed. `existingProperty` is the real
      // pre-image; a no-op update (or an edit that never touched `status`)
      // emits nothing.
      emitPropertyStatusChanged(org.id, existingProperty, property);

      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "update",
        entityType: "property",
        entityId: propertyId,
        changes: { before: existingProperty, after: property, fields: Object.keys(validated) },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });

      // Tier 2A (elevation blueprint 2026-06-10): a customer correcting parcel
      // facts is itself a sighting — record the EDITED fields as observations
      // (source customer_edit, org-scoped) so corrections join the
      // longitudinal series instead of vanishing into the mutable row.
      // Fire-and-forget; never blocks the response. Only fields the customer
      // actually sent are recorded (recordParcelObservations skips empties).
      if (property.apn && property.state && property.county) {
        void recordParcelObservations({
          apn: property.apn,
          state: String(property.state).toUpperCase(),
          county: property.county,
          source: "customer_edit",
          organizationId: org.id,
          facts: {
            assessed_value: validated.assessedValue ?? undefined,
            market_value: validated.marketValue ?? undefined,
            acres: validated.sizeAcres ?? undefined,
            zoning: validated.zoning ?? undefined,
            road_access: validated.roadAccess ?? undefined,
          },
        });
      }

      // Auto-enrich when coordinates are newly set or the pin moved. The same
      // pin written differently ("35.10") is not looked up again.
      const coordChanged =
        (validated.latitude !== undefined || validated.longitude !== undefined) &&
        property.latitude && property.longitude && !samePin(existingProperty, property);
      if (coordChanged) {
        const lat = parseFloat(String(property.latitude));
        const lng = parseFloat(String(property.longitude));
        if (!isNaN(lat) && !isNaN(lng)) {
          // The readings about the old point went with it; this puts the new ones on file.
          propertyEnrichmentService.enrichProperty(org.id, propertyId, true).catch(err =>
            logger.warn(`[AutoEnrich] Background enrichment failed for property ${propertyId}`, err instanceof Error ? err : undefined)
          );
        }
      }

      res.json(property);
    } catch (err: any) {
      if (err instanceof z.ZodError || err?.errors) {
        return Errors.badRequest(res, "Validation failed", (err.issues || []).map((e: any) => ({ field: e.path?.join?.('.') || '', message: e.message || String(e) })));
      }
      return Errors.internal(res, err);
    }
  });

  // The Research Notes box. It saves the whole text a person has in front of
  // them, and Pax or a teammate can add to the same notes while they type, so
  // it also says which text it started from.
  const researchNotesSchema = z.object({ text: z.string().max(100_000), basedOn: z.string().max(100_000) });
  api.put("/api/properties/:id/research-notes", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const parsed = researchNotesSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      const { saveResearchNotes } = await import("./storage/paxNotes");
      const saved = await saveResearchNotes(org.id, Number(routeParam(req.params.id)), parsed.data);
      if (!saved) return Errors.notFound(res, "Property");
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId: req.user?.id,
        action: "update",
        entityType: "property",
        entityId: saved.after.id,
        changes: { before: saved.before, after: saved.after, fields: ["dueDiligenceData"] },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });
      res.json(saved.after);
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ──────────────────────────────────────────────────────────────────────────
  // PATCH /api/properties/:id/land-status (Aniyah §2)
  //
  // Manual land-status verification surface. After human due diligence
  // (review of BIA records, county assessor flags, tribal jurisdiction,
  // restricted-fee patents), the user sets the parcel's landStatus so
  // automation can either run (fee) or stay blocked (any trust variant).
  //
  // Audit log captures before/after — this is a regulated decision and we
  // need a clear chain of custody.
  // ──────────────────────────────────────────────────────────────────────────
  const landStatusUpdateSchema = z.object({
    landStatus: landStatusSchema,
    verificationNotes: z.string().max(2000).optional(),
  });

  api.patch("/api/properties/:id/land-status", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = Number(routeParam(req.params.id));

      if (isNaN(propertyId)) {
        return Errors.badRequest(res, "Invalid property ID");
      }

      const parsed = landStatusUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.badRequest(
          res,
          "Validation failed",
          parsed.error.issues.map((e) => ({ field: e.path.join("."), message: e.message })),
        );
      }

      const existing = await storage.getProperty(org.id, propertyId);
      if (!existing) {
        return Errors.notFound(res, "Property");
      }

      const updated = await storage.updateProperty(
        propertyId,
        { landStatus: parsed.data.landStatus },
        org.id,
      );

      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "update",
        entityType: "property",
        entityId: propertyId,
        changes: {
          before: { landStatus: existing.landStatus },
          after: {
            landStatus: parsed.data.landStatus,
            verificationNotes: parsed.data.verificationNotes,
            regulatoryBasis: ["25 USC §177", "25 CFR §152"],
          },
          fields: ["landStatus"],
        },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });

      logger.info(
        `[LandStatus] Property ${propertyId} set to ${parsed.data.landStatus} by user ${userId} (org ${org.id})`,
      );

      res.json({
        id: updated.id,
        landStatus: updated.landStatus,
      });
    } catch (err) {
      logger.error("Land status update error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  // What goes with these properties, for the window that asks before deleting one or several.
  api.post("/api/properties/delete-preview", isAuthenticated, getOrCreateOrg, requirePermission("canDeleteProperties"), async (req, res) => {
    try {
      const parsed = bulkIdsSchema.safeParse(req.body);
      if (!parsed.success) return Errors.badRequest(res, parsed.error.issues[0].message);
      res.json(await dealsGoingWith(req.organization.id, parsed.data.ids));
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  api.delete("/api/properties/:id", isAuthenticated, getOrCreateOrg, requirePermission("canDeleteProperties"), async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = Number(routeParam(req.params.id));
      
      if (isNaN(propertyId)) {
        return Errors.badRequest(res, "Invalid property ID");
      }
      const shown = dealsGoingSchema.safeParse(req.query);
      if (!shown.success) return Errors.validationFailed(res, shown.error.issues);
      
      const existingProperty = await storage.getProperty(org.id, propertyId);

      if (!existingProperty) {
        return Errors.notFound(res, "Property");
      }

      // HYB-DEF-1: a parcel securing a live serviced note is not deletable.
      // Count first, refuse in the guarded-delete idiom (see
      // propertyDeletionRefusal above) — never soft-delete the collateral
      // out from under the notes book silently.
      const securingNotes = await db.select({ id: notes.id, status: notes.status })
        .from(notes)
        .where(and(eq(notes.organizationId, org.id), eq(notes.propertyId, propertyId), liveNote()));
      const refusal = propertyDeletionRefusal(securingNotes);
      if (refusal) {
        return Errors.badRequest(res, refusal, {
          code: "PROPERTY_SECURES_LIVE_NOTE",
          propertyId,
          securingNotes: liveSecuringNotes(securingNotes),
        });
      }

      const runningLeases = await runningLeasesOn(org.id, [propertyId]);
      const leaseRefusal = propertyLeaseDeletionRefusal(runningLeases);
      if (leaseRefusal) {
        return Errors.badRequest(res, leaseRefusal, {
          code: "PROPERTY_HAS_RUNNING_LEASES",
          propertyId,
          runningLeases: runningLeases.map(({ leaseId, status }) => ({ id: leaseId, status })),
        });
      }

      const refused = await refusedOr(DealsGoingChanged, storage.deleteProperty(propertyId, org.id, { shown: shown.data }));
      if (refused instanceof DealsGoingChanged) {
        return Errors.conflict(res, refused.message, { code: DEALS_GOING_CHANGED, now: refused.now });
      }
      
      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "delete",
        entityType: "property",
        entityId: propertyId,
        changes: { before: existingProperty, fields: ["deleted"] },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });
      
      res.status(204).send();
    } catch (error) {
      logger.error("Delete property error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });
  
  api.post("/api/properties/bulk-delete", isAuthenticated, getOrCreateOrg, requirePermission("canDeleteProperties"), async (req, res) => {
    try {
      const org = req.organization;
      const parsed = bulkDeleteSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.badRequest(res, parsed.error.issues[0].message);
      }
      const { ids, shown } = parsed.data;

      // HYB-DEF-1: the bulk path soft-deletes the same rows, so the same
      // guard applies — refuse the batch naming the first encumbered
      // property's live notes rather than deleting around them silently.
      const bulkSecuring = await db.select({ id: notes.id, status: notes.status, propertyId: notes.propertyId })
        .from(notes)
        .where(and(eq(notes.organizationId, org.id), inArray(notes.propertyId, ids), liveNote()));
      for (const pid of ids) {
        const forProperty = bulkSecuring.filter((n) => n.propertyId === pid);
        const refusal = propertyDeletionRefusal(forProperty);
        if (refusal) {
          return Errors.badRequest(res, refusal, {
            code: "PROPERTY_SECURES_LIVE_NOTE",
            propertyId: pid,
            securingNotes: liveSecuringNotes(forProperty),
          });
        }
      }

      const bulkLeases = await runningLeasesOn(org.id, ids);
      for (const pid of ids) {
        const forProperty = bulkLeases.filter((l) => l.propertyId === pid);
        const { address, apn } = forProperty[0] ?? {};
        const refusal = propertyLeaseDeletionRefusal(forProperty, address?.trim() || (apn ? `The property with APN ${apn}` : undefined));
        if (refusal) {
          return Errors.badRequest(res, refusal, {
            code: "PROPERTY_HAS_RUNNING_LEASES",
            propertyId: pid,
            runningLeases: forProperty.map(({ leaseId, status }) => ({ id: leaseId, status })),
          });
        }
      }

      const deletedCount = await refusedOr(DealsGoingChanged, storage.bulkDeleteProperties(org.id, ids, shown));
      if (deletedCount instanceof DealsGoingChanged) {
        return Errors.conflict(res, deletedCount.message, { code: DEALS_GOING_CHANGED, now: deletedCount.now });
      }
      
      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "bulk_delete",
        entityType: "property",
        entityId: 0,
        // What was asked vs what was deleted: other tenants' and already-
        // deleted ids are ignored (DEFECT-0183).
        changes: { after: { requestedIds: ids, count: deletedCount } },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });
      
      res.json({ deletedCount });
    } catch (error) {
      logger.error("Bulk delete properties error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });
  
  api.post("/api/properties/bulk-update", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const parsed = bulkUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.badRequest(res, parsed.error.issues[0].message);
      }
      const { ids, updates } = parsed.data;

      // Wave B — a bulk status move is N real transitions, one per property.
      // Only pay for the pre-image read when `status` is part of the update;
      // unchanged rows emit nothing. A pre-image read failure degrades to
      // "no events" and never fails the bulk write.
      const bulkStatus = typeof updates.status === "string" ? updates.status : null;
      let beforeProperties: Array<Awaited<ReturnType<typeof storage.getProperty>>> = [];
      if (bulkStatus) {
        try {
          beforeProperties = await Promise.all(ids.map((id) => storage.getProperty(org.id, id)));
        } catch (err) {
          logger.warn("Bulk property status pre-image read skipped (non-fatal)", {
            metadata: { orgId: org.id, error: err instanceof Error ? err.message : String(err) },
          });
        }
      }

      const updatedCount = await storage.bulkUpdateProperties(org.id, ids, updates);

      for (const before of beforeProperties) {
        if (!before) continue;
        emitPropertyStatusChanged(org.id, before, { ...before, status: bulkStatus });
      }

      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "bulk_update",
        entityType: "property",
        entityId: 0,
        changes: { after: { ids, updates, count: updatedCount } },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });
      
      res.json({ updatedCount });
    } catch (error) {
      logger.error("Bulk update properties error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });
  
  
  api.post("/api/properties/import", isAuthenticated, getOrCreateOrg, requirePermission("canImportData"), upload.single("file"), validateCSV, async (req, res) => {
    try {
      const org = req.organization;
      const file = req.file;
      
      if (!file) {
        return Errors.badRequest(res, "No file uploaded");
      }

      const csvString = decodeCsvText(file.buffer);
      const csvData = parseCSV(csvString);

      if (csvData.length === 0) {
        return Errors.badRequest(res, "CSV file is empty or has no data rows");
      }

      // Check row count limit
      if (csvData.length > MAX_CSV_IMPORT_ROWS) {
        return Errors.badRequest(res, `CSV file exceeds maximum of ${MAX_CSV_IMPORT_ROWS} rows. Your file has ${csvData.length} rows. Please split into smaller files.`, {
          rowCount: csvData.length,
          maxRows: MAX_CSV_IMPORT_ROWS,
        });
      }
      
      // Pre-check usage limits before importing
      const usageCheck = await checkUsageLimit(org.id, "properties");
      if (usageCheck.limit !== null) {
        const wouldExceed = usageCheck.current + csvData.length > usageCheck.limit;
        if (wouldExceed) {
          return refusePlanLimit(res, usageCheck, { requested: csvData.length });
        }
      }
      
      const result = await importProperties(csvData, org.id);
      res.json(result);
    } catch (err) {
      // A file that is not a CSV is the caller's to fix: a 400 with fixed copy.
      // Anything else (a database fault inside importProperties) is a 500 whose
      // text stays in the log. It used to be a 400 echoing the driver error.
      if (err instanceof CsvInputError) {
        return Errors.badRequest(res, CSV_INPUT_REFUSAL_COPY[err.code], { reason: err.code });
      }
      logger.error("Property import error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  api.post("/api/properties/import/preview", isAuthenticated, getOrCreateOrg, requirePermission("canImportData"), upload.single("file"), validateCSV, async (req, res) => {
    try {
      const file = req.file;
      
      if (!file) {
        return Errors.badRequest(res, "No file uploaded");
      }

      const csvString = decodeCsvText(file.buffer);
      const csvData = parseCSV(csvString);

      if (csvData.length === 0) {
        return Errors.badRequest(res, "CSV file is empty or has no data rows");
      }

      const headers = Object.keys(csvData[0]);
      const preview = csvData.slice(0, 5);
      const expectedColumns = getExpectedColumns("properties");
      
      res.json({
        totalRows: csvData.length,
        headers,
        preview,
        expectedColumns,
      });
    } catch (err) {
      if (err instanceof CsvInputError) {
        return Errors.badRequest(res, CSV_INPUT_REFUSAL_COPY[err.code], { reason: err.code });
      }
      logger.error("Property import preview error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  // ============================================
  // COMPS ANALYSIS (Comparable Properties)
  // ============================================
  
  api.get("/api/properties/:id/comps", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const property = await storage.getProperty(org.id, Number(routeParam(req.params.id)));
      
      if (!property) {
        return Errors.notFound(res, "Property");
      }

      const lat = property.parcelCentroid?.lat || (property.latitude ? parseFloat(String(property.latitude)) : null);
      const lng = property.parcelCentroid?.lng || (property.longitude ? parseFloat(String(property.longitude)) : null);

      if (!lat || !lng) {
        return Errors.badRequest(res, "Property coordinates not available. Please fetch parcel data first.", { error: "missing_coordinates" });
      }

      // Residential fork (wave V3, founder ruling #11): residential orgs
      // route through the residentialComps seam (ATTOM), whose affordability
      // + BYOK story lives in the provider registry (comps_lookup debit /
      // BYOK pool bypass). The legacy Regrid credit pre-check below would
      // wrongly 402 a BYOK-ATTOM org and the comps_query usage record would
      // double-bill on top of the registry debit — both are skipped for
      // residential orgs.
      const { getOrgBusinessType } = await import("./services/residentialComps");
      const { isResidentialBusinessType } = await import("@shared/models/persona-mapping");
      const isResidentialOrg = isResidentialBusinessType(await getOrgBusinessType(org.id));

      // Check if org has their own Regrid credentials (BYOK) - if so, skip credit check
      // P9-2a: resolved through the vault-first resolver (byok vault, then the
      // legacy organizationIntegrations fallback) — the same read the query
      // itself uses (comps.ts), so the gate and the use cannot disagree. The
      // previous probe read ONLY the legacy store, so an org whose Regrid key
      // lived only in the vault was charged ten cents a query for lookups
      // their own key covered. Both stores missing resolves to null and the
      // credit check proceeds, exactly as before; the resolver never falls
      // back to the platform/env key.
      const { resolveProviderCredential } = await import("./services/providers/resolveProviderCredential");
      const usingOrgRegridCredentials = !!(await resolveProviderCredential(org.id, {
        channel: "regrid",
        legacyProvider: "regrid",
        legacyField: "apiKey",
      }));

      if (!usingOrgRegridCredentials && !isResidentialOrg) {
        // Credit pre-check for comps query (10 cents per query) - only when using platform credentials
        const compsCost = await usageMeteringService.calculateCost("comps_query", 1);
        const hasCredits = await creditService.hasEnoughCredits(org.id, compsCost);
        if (!hasCredits) {
          const balance = await creditService.getBalance(org.id);
          return sendErrorWithFields(res, 402, "Insufficient credits", `A comps query costs $${(compsCost / 100).toFixed(2)} and your credit balance is $${(balance / 100).toFixed(2)}. Add credits to run it.`, {
            required: compsCost / 100,
            balance: balance / 100,
          });
        }
      } else {
        logger.info(`[CompsEndpoint] Skipping credit pre-check for org ${org.id} - ${isResidentialOrg ? 'residential org (registry meters comps_lookup)' : 'using org Regrid credentials'}`);
      }

      const { getPropertyComps, compsQueryIsBillable, COMPS_MAX_RADIUS_MILES } = await import("./services/comps");
      const radiusMiles = Math.min(parseFloat(req.query.radius as string) || COMPS_MAX_RADIUS_MILES, COMPS_MAX_RADIUS_MILES);
      const filters: import("./services/comps").CompsFilters = {};
      
      if (req.query.minAcreage) filters.minAcreage = parseFloat(req.query.minAcreage as string);
      if (req.query.maxAcreage) filters.maxAcreage = parseFloat(req.query.maxAcreage as string);
      if (req.query.propertyType) filters.propertyType = req.query.propertyType as string;
      if (req.query.minSaleDate) filters.minSaleDate = req.query.minSaleDate as string;
      if (req.query.maxSaleDate) filters.maxSaleDate = req.query.maxSaleDate as string;
      if (req.query.maxResults) filters.maxResults = parseInt(req.query.maxResults as string);
      
      const subjectAcreage = property.sizeAcres ? parseFloat(String(property.sizeAcres)) : 0;
      
      // Build property attributes for desirability scoring
      const propertyAttributes = {
        roadAccess: property.roadAccess,
        utilities: property.utilities,
        terrain: property.terrain,
        zoning: property.zoning,
        sizeAcres: subjectAcreage,
        city: property.city,
      };
      
      const result = await getPropertyComps(lat, lng, subjectAcreage, radiusMiles, filters, propertyAttributes, org.id);

      // Charge only a successful platform-key land lookup (compsQueryIsBillable):
      // never a failed lookup, never a BYOK lookup, never the residential seam
      // (the provider registry meters comps_lookup for that itself).
      if (compsQueryIsBillable(result)) {
        await usageMeteringService.recordUsage(org.id, "comps_query", 1, {
          propertyId: property.id,
          lat,
          lng,
          radiusMiles,
        });
      } else {
        logger.info(`[CompsEndpoint] Skipping credit usage for org ${org.id} - ${!result.success ? 'lookup failed' : result.cached ? 'answered from our own copy' : result.residential ? 'residential seam (registry meters comps_lookup)' : 'using org Regrid credentials'}`);
      }
      
      res.json({
        ...result,
        subjectProperty: {
          id: property.id,
          apn: property.apn,
          address: property.address,
          acreage: subjectAcreage,
          coordinates: { lat, lng },
        },
      });
    } catch (err) {
      logger.error("Comps lookup error", err instanceof Error ? err : undefined);
      Errors.internal(res, err instanceof Error ? err : new Error("Failed to fetch comparable properties"));
    }
  });
  
  api.post("/api/comps/search", isAuthenticated, getOrCreateOrg, compsGuard, async (req, res) => {
    try {
      const org = req.organization;
      const parsed = compsSearchSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { lat, lng, radius, subjectAcreage, filters } = parsed.data;
      
      // Residential fork (wave V3) — same skip semantics as the
      // /api/properties/:id/comps endpoint above: the registry meters
      // residential (ATTOM) lookups; the Regrid pre-check/usage rows are
      // land-path billing only.
      const { getOrgBusinessType } = await import("./services/residentialComps");
      const { isResidentialBusinessType } = await import("@shared/models/persona-mapping");
      const isResidentialOrg = isResidentialBusinessType(await getOrgBusinessType(org.id));

      // Check if org has their own Regrid credentials (BYOK) - if so, skip credit check
      // P9-2a: resolved through the vault-first resolver (byok vault, then the
      // legacy organizationIntegrations fallback) — the same read the query
      // itself uses (comps.ts), so the gate and the use cannot disagree. The
      // previous probe read ONLY the legacy store, so an org whose Regrid key
      // lived only in the vault was charged ten cents a query for lookups
      // their own key covered. Both stores missing resolves to null and the
      // credit check proceeds, exactly as before; the resolver never falls
      // back to the platform/env key.
      const { resolveProviderCredential } = await import("./services/providers/resolveProviderCredential");
      const usingOrgRegridCredentials = !!(await resolveProviderCredential(org.id, {
        channel: "regrid",
        legacyProvider: "regrid",
        legacyField: "apiKey",
      }));

      if (!usingOrgRegridCredentials && !isResidentialOrg) {
        // Credit pre-check for comps query (10 cents per query) - only when using platform credentials
        const compsCost = await usageMeteringService.calculateCost("comps_query", 1);
        const hasCredits = await creditService.hasEnoughCredits(org.id, compsCost);
        if (!hasCredits) {
          const balance = await creditService.getBalance(org.id);
          return sendErrorWithFields(res, 402, "Insufficient credits", `A comps query costs $${(compsCost / 100).toFixed(2)} and your credit balance is $${(balance / 100).toFixed(2)}. Add credits to run it.`, {
            required: compsCost / 100,
            balance: balance / 100,
          });
        }
      } else {
        logger.info(`[CompsSearch] Skipping credit pre-check for org ${org.id} - ${isResidentialOrg ? 'residential org (registry meters comps_lookup)' : 'using org Regrid credentials'}`);
      }

      const { getPropertyComps, compsQueryIsBillable, COMPS_MAX_RADIUS_MILES } = await import("./services/comps");
      const radiusMiles = Math.min(radius || COMPS_MAX_RADIUS_MILES, COMPS_MAX_RADIUS_MILES);
      const acreage = subjectAcreage || 0;

      const result = await getPropertyComps(lat, lng, acreage, radiusMiles, filters || {}, undefined, org.id);

      // Same rule as /api/properties/:id/comps above (compsQueryIsBillable).
      if (compsQueryIsBillable(result)) {
        await usageMeteringService.recordUsage(org.id, "comps_query", 1, {
          lat,
          lng,
          radiusMiles,
        });
      } else {
        logger.info(`[CompsSearch] Skipping credit usage for org ${org.id} - ${!result.success ? 'lookup failed' : result.cached ? 'answered from our own copy' : result.residential ? 'residential seam (registry meters comps_lookup)' : 'using org Regrid credentials'}`);
      }
      
      res.json(result);
    } catch (err) {
      logger.error("Comps search error", err instanceof Error ? err : undefined);
      Errors.internal(res, err instanceof Error ? err : new Error("Failed to search comparable properties"));
    }
  });
  
  // ============================================
  // PARCEL LOOKUP (Regrid Integration)
  // ============================================
  
  api.post("/api/parcels/lookup", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { lookupParcelByAPN, lookupParcelByCoordinates } = await import("./services/parcel");

      const parsed = parcelLookupSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { apn, lat, lng, state, county } = parsed.data;
      
      let result;
      if (apn) {
        // Build state/county path if provided
        let path: string | undefined;
        if (state && county) {
          path = `/us/${state.toLowerCase()}/${county.toLowerCase().replace(/\s+/g, "-")}`;
        }
        const org = req.organization;
        result = await lookupParcelByAPN(apn, path, org?.id, { surface: "parcel_lookup" });
      } else if (lat != null && lng != null) {
        result = await lookupParcelByCoordinates(lat, lng, { organizationId: req.organization?.id, surface: "parcel_lookup" });
      } else {
        return Errors.badRequest(res, "Provide either an apn or lat/lng coordinates");
      }

      if (!result.found) {
        // P1-7 / A-2: a refusal the coverage machinery can act on carries its
        // reason + the "request this county" affordance in `details`, so this
        // surface returns the affordance at the moment of refusal instead of
        // a bare not-found. Misses without an affordance (a terminal
        // not-found) return exactly what they returned before.
        if (result.demand) {
          return Errors.notFound(res, "Parcel", {
            details: { refusalReason: result.refusalReason, demand: result.demand },
          });
        }
        return Errors.notFound(res, "Parcel");
      }

      res.json(result.parcel);
    } catch (err) {
      logger.error("Parcel lookup error", err instanceof Error ? err : undefined);
      Errors.internal(res, err instanceof Error ? err : new Error("Failed to lookup parcel data"));
    }
  });
  
  // Get nearby parcels for map visualization
  api.get("/api/parcels/nearby", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { getNearbyParcelsFromCountyGIS } = await import("./services/parcel");
      
      const lat = parseFloat(req.query.lat as string);
      const lng = parseFloat(req.query.lng as string);
      const state = req.query.state as string;
      const county = req.query.county as string;
      const radius = parseFloat(req.query.radius as string) || 0.5;
      
      if (isNaN(lat) || isNaN(lng)) {
        return Errors.badRequest(res, "Valid lat/lng coordinates required");
      }
      
      if (!state || !county) {
        return Errors.badRequest(res, "State and county required");
      }
      
      const result = await getNearbyParcelsFromCountyGIS(lat, lng, state, county, radius);
      res.json(result);
    } catch (err) {
      logger.error("Nearby parcels error", err instanceof Error ? err : undefined);
      Errors.internal(res, err instanceof Error ? err : new Error("Failed to fetch nearby parcels"));
    }
  });

  // Get nearby parcels for a specific property by ID
  api.get("/api/properties/:id/nearby", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const property = await storage.getProperty(org.id, Number(routeParam(req.params.id)));
      
      if (!property) {
        return Errors.notFound(res, "Property");
      }

      const lat = property.parcelCentroid?.lat || (property.latitude ? parseFloat(String(property.latitude)) : null);
      const lng = property.parcelCentroid?.lng || (property.longitude ? parseFloat(String(property.longitude)) : null);

      if (!lat || !lng) {
        return Errors.badRequest(res, "Property coordinates not available. Please fetch parcel data first.", { error: "missing_coordinates" });
      }

      if (!property.state || !property.county) {
        return Errors.badRequest(res, "Property state and county required for nearby parcel lookup.", { error: "missing_location" });
      }
      
      const radiusMiles = parseFloat(req.query.radius as string) || 1;
      
      const { getNearbyParcelsFromCountyGIS } = await import("./services/parcel");
      const result = await getNearbyParcelsFromCountyGIS(lat, lng, property.state, property.county, radiusMiles);
      
      // Filter out the subject property from results and add additional info
      const filteredParcels = result.parcels
        .filter(p => p.apn !== property.apn)
        .map(p => ({
          ...p,
          distance: calculateDistanceMiles(lat, lng, p.centroid.lat, p.centroid.lng),
        }))
        .sort((a, b) => a.distance - b.distance);
      
      res.json({
        ...result,
        parcels: filteredParcels,
        subjectProperty: {
          id: property.id,
          apn: property.apn,
          coordinates: { lat, lng },
        },
      });
    } catch (err) {
      logger.error("Nearby parcels by property error", err instanceof Error ? err : undefined);
      Errors.internal(res, err instanceof Error ? err : new Error("Failed to fetch nearby parcels"));
    }
  });

  // Update property with parcel data
  api.post("/api/properties/:id/fetch-parcel", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { lookupParcelByAPN } = await import("./services/parcel");
      const org = req.organization;
      
      const property = await storage.getProperty(org.id, Number(routeParam(req.params.id)));
      if (!property) {
        return Errors.notFound(res, "Property");
      }

      // Build state/county path
      let path: string | undefined;
      if (property.state && property.county) {
        path = `/us/${property.state.toLowerCase()}/${property.county.toLowerCase().replace(/\s+/g, "-")}`;
      }
      
      const result = await lookupParcelByAPN(property.apn, path, org.id);
      
      if (!result.found || !result.parcel) {
        return Errors.notFound(res, "Parcel");
      }
      
      // Update property with parcel data
      const updated = await storage.updateProperty(property.id, {
        parcelBoundary: result.parcel.boundary,
        parcelCentroid: result.parcel.centroid,
        parcelData: result.parcel.data,
        latitude: String(result.parcel.centroid.lat),
        longitude: String(result.parcel.centroid.lng),
      }, org.id);

      res.json(updated);
    } catch (err) {
      logger.error("Fetch parcel error", err instanceof Error ? err : undefined);
      Errors.internal(res, err instanceof Error ? err : new Error("Failed to fetch parcel data"));
    }
  });

  // Bulk fetch parcel data for properties missing boundaries
  api.post("/api/properties/fetch-all-parcels", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { lookupParcelByAPN } = await import("./services/parcel");
      const { backfillParcelBoundaries } = await import("./services/parcelBoundaryBackfill");
      // DEFECT-0171: the selection reads the whole property book, and the
      // answer says how many still need a location after this run. The lookup
      // is called here, not handed over as a bare value, so the purpose-ledger
      // census still sees this route read parcel snapshots (its DEBT entry).
      // A click continues the pass the previous click stopped in (`afterId`,
      // the `continueAfterId` that answer carried); absent, it starts at the top.
      const rawAfter = (req.body as { afterId?: unknown } | undefined)?.afterId;
      if (rawAfter != null && !(typeof rawAfter === "number" && Number.isInteger(rawAfter) && rawAfter > 0)) {
        return Errors.badRequest(res, "afterId must be a positive whole number");
      }
      res.json(
        await backfillParcelBoundaries(req.organization.id, (apn, path, orgId) => lookupParcelByAPN(apn, path, orgId), {
          afterId: typeof rawAfter === "number" ? rawAfter : null,
        }),
      );
    } catch (err) {
      logger.error("Bulk fetch parcel error", err instanceof Error ? err : undefined);
      Errors.internal(res, err instanceof Error ? err : new Error("Failed to bulk fetch parcel data"));
    }
  });

  // ──────────────────────────────────────────────────────────────────────────
  // POST /api/properties/:id/detect-land-status (P0-18 Phase B — LAR overlay)
  //
  // Runs the parcel's lat/lng through the BIA Land Area Representations
  // overlay. When the dataset is loaded and the point falls inside a LAR
  // polygon, returns { status: 'tribal_trust' | ..., confidence: 1, ... }.
  // When the dataset isn't loaded, returns 'unknown' with source =
  // 'no_overlay_loaded' so the operator's manual-verification flow stays
  // authoritative.
  //
  // Doesn't auto-WRITE the detected status — surfaces the result so the
  // existing PATCH /land-status endpoint can take it as input. Audit log
  // captures every detection for chain-of-custody.
  // ──────────────────────────────────────────────────────────────────────────
  api.post("/api/properties/:id/detect-land-status", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = Number(routeParam(req.params.id));
      if (isNaN(propertyId)) return Errors.badRequest(res, "Invalid property ID");

      const property = await storage.getProperty(org.id, propertyId);
      if (!property) return Errors.notFound(res, "Property");

      const lat = property.latitude != null ? parseFloat(property.latitude as any) : NaN;
      const lng = property.longitude != null ? parseFloat(property.longitude as any) : NaN;
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
        return Errors.badRequest(res, "Property has no lat/lng — geocode it first");
      }

      const { detectLandStatusFromCoords } = await import("./services/landStatusLAR");
      const result = detectLandStatusFromCoords(lat, lng);

      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "detect_land_status",
        entityType: "property",
        entityId: propertyId,
        changes: {
          after: {
            coords: { lat, lng },
            result,
            regulatoryBasis: ["25 USC §177", "25 CFR §152"],
          },
        },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });

      logger.info(`[LAR] Property ${propertyId} detected: ${result.status} (${result.source}, confidence ${result.confidence})`);
      res.json(result);
    } catch (err) {
      logger.error("Land-status detection error", err instanceof Error ? err : undefined);
      Errors.internal(res, err instanceof Error ? err : new Error("Land-status detection failed"));
    }
  });

}
