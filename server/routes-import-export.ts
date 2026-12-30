import type { Express } from "express";
import { BRAND_EMAIL } from "@shared/brand";
import { requireRole } from "./middleware/roleGuard";
import { storage, db } from "./storage";
import { z } from "zod";
import { eq, and, desc, sql } from "drizzle-orm";
import { leads } from "@shared/schema";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import {
  parseCSV, CsvInputError, previewImport, importLeads, importProperties, importDeals,
  importNotesFromCSV, NOTE_COLUMN_MAP,
  exportLeadsToCSV, exportPropertiesToCSV, exportDealsToCSV, exportNotesToCSV,
  getLeadsData, getPropertiesData, getDealsData, getNotesData,
  createBackupZip, getExpectedColumns, IMPORT_EXPORT_CONTRACT, type ExportFilters,
} from "./services/importExport";
import { CSV_INPUT_REFUSAL_COPY } from "./services/csvInputRefusal";
import { ACQUIRED_NOTES_EXPORT, exportAcquiredNotesToCSV, readAcquiredNotesForExport } from "./services/notes/acquiredNotesExport";
import {
  createImportJob,
  createExportJob,
  getImportJob,
  getExportJob,
  listImportJobs,
  listExportJobs,
  readExportArchive,
  MAX_IMPORT_ROWS,
  ImportTooLargeError,
} from "./services/migrationJobs";
import { undoDocumentImport } from "./services/importedDocuments";
import { importOverPlanLimit } from "./services/importPlanLimit";
import { refusePlanLimit } from "./middleware/usageLimitGate";
import { logger } from "./utils/logger";
import { tcpaConsentFigures } from "./storage/tcpaConsentFigures";
import { createUploadMiddleware, validateFileMiddleware } from "./middleware/fileUploadSecurity";
import { auditFromRequest, AuditActions } from "./utils/auditLog";
import { Errors, sendError } from "./utils/errors";
// Bulk export is an exfiltration boundary, not a convenience.
import { requirePermission } from "./utils/permissions";
import rateLimit from "express-rate-limit";
import { getClientIp, clientIpOrNull } from "./utils/clientIp";
import { CSV_IMPORT_MAX_ROWS_PER_FILE, BULK_EXPORT_DAILY_CAP } from "@shared/product-limits";
import { clock } from "./utils/clock";
import { assignedLeadScopeForRequest, leadViewerForRequest } from "./utils/assignedLeadScope";
import type { AuthenticatedRequest } from "./types/request";
import { visiblePage } from "./services/noticeLeadScope";
import { auditVisibleTo } from "./services/recordsForViewer";
import { routeParam } from "./utils/routeParams";
import type { ConsentSource } from "./services/consentEvents";
import { decodeCsvText } from "@shared/csv/decodeCsvText";

// Phase 4 Week 15-16 (Magdalena §1): the synchronous /api/import/:entityType
// handler still rejects CSVs above this limit so legacy clients see a clear
// 400 instead of timing out. New job-backed flows (POST /api/import/leads etc)
// accept up to MAX_IMPORT_ROWS (50,000).
// One definition, shared with Pax's product facts (shared/product-limits.ts).
const MAX_CSV_IMPORT_ROWS = CSV_IMPORT_MAX_ROWS_PER_FILE;

const upload = createUploadMiddleware({ maxSizeMB: 5, allowedTypes: ["text"] });
const validateCSV = validateFileMiddleware(["text"]);

// Job-backed uploads accept larger payloads (50K rows ≈ 50 MB upper bound for
// CSV). ZIP uploads for /api/import/documents go up to 100 MB.
const uploadJobCsv = createUploadMiddleware({ maxSizeMB: 50, allowedTypes: ["text"] });
const uploadJobZip = createUploadMiddleware({ maxSizeMB: 100, allowedTypes: ["zip"] });

// Safety cap so we never queue an obviously-broken CSV. Mirrors the worker's
// own check; placed here so we 400 before stashing the payload to disk.
const HARD_BYTE_CAP = 75 * 1024 * 1024;

// Bulk-export cap for the generic /api/export/* family. The per-entity
// paths (/api/leads/export, …) are already capped in server/index.ts, but
// /api/export/backup, /api/export/:entityType, and /api/export/everything
// were not — the exact burst pattern account takeovers exhibit (RS-7).
// Runs AFTER getOrCreateOrg so the key is the real org, not "unknown-org".
// Job-status polling (/api/export/jobs*) is deliberately NOT limited.
const bulkExportLimiter = rateLimit({
  windowMs: 24 * 60 * 60 * 1000,
  max: BULK_EXPORT_DAILY_CAP,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) => {
    const orgId = req.organization?.id ?? "unknown-org";
    const userId = req.user?.id ?? getClientIp(req);
    return `bulk-export:${orgId}:${userId}`;
  },
  message: { message: `Bulk-export rate limit exceeded. The daily cap is ${BULK_EXPORT_DAILY_CAP} per person. Email ${BRAND_EMAIL.support} for one-off lifts.` },
});

/**
 * Consent sources that record the LEAD's own express opt-in, or an operator's
 * per-lead attestation of one ("manual", "manual_restoration" — the lead
 * detail's Grant / Restore buttons). Anything list-level is absent on purpose.
 */
const LEAD_CONSENT_EXPRESS_SOURCES: ReadonlySet<string> = new Set([
  "website",
  "phone_ivr",
  "written",
  "verbal",
  "sms_double_optin",
  "manual",
  "manual_restoration",
  "admin_manual",
]);
const consentPatchSchema = z.object({
  tcpaConsent: z.boolean(),
  consentSource: z.string().trim().min(1).max(64).optional(),
  optOutReason: z.string().max(500).optional(),
});

export function registerImportExportRoutes(app: Express): void {
  const api = app;

  // IMPORT / EXPORT
  // ============================================

  // notes/columns MUST register above /api/import/:entityType/columns: that
  // param route whitelists leads|properties|deals and 400s everything else
  // with no next(), so while this literal sat below it (line ~367) it never
  // served a request (lint:route-shadowing). Moved above 2026-08-27.
  // Notes import (standard CSV) — supports user-provided field mapping
  api.get("/api/import/notes/columns", isAuthenticated, (_req, res) => {
    res.json({
      columns: [
        "borrowerFirstName", "borrowerLastName", "borrowerName", "borrowerEmail", "borrowerPhone",
        "originalPrincipal", "currentBalance", "interestRate", "termMonths",
        "monthlyPayment", "paymentDayOfMonth", "serviceFee", "lateFeeAmount",
        "gracePeriodDays", "status", "propertyAddress", "internalNotes",
      ],
      columnHints: NOTE_COLUMN_MAP,
      // Acquired notes are not imported here: GET /api/export/acquired-notes writes
      // these headers, and the note-tape import (preview + commit) reads them back.
      acquiredNotesExportHeaders: ACQUIRED_NOTES_EXPORT.headers,
    });
  });

  api.get("/api/import/:entityType/columns", isAuthenticated, async (req, res) => {
    try {
      const entityType = routeParam(req.params.entityType) as "leads" | "properties" | "deals";
      if (!["leads", "properties", "deals"].includes(entityType)) {
        return Errors.badRequest(res, "Invalid entity type. Must be leads, properties, or deals.");
      }
      const columns = getExpectedColumns(entityType);
      // The headers our own export writes for this entity: they re-import as-is.
      res.json({ columns, exportHeaders: IMPORT_EXPORT_CONTRACT.exportHeaders[entityType] });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  api.post("/api/import/:entityType/preview", isAuthenticated, getOrCreateOrg, requirePermission("canImportData"), uploadJobCsv.single("file"), validateCSV, async (req, res) => {
    try {
      const entityType = routeParam(req.params.entityType) as "leads" | "properties" | "deals";
      if (!["leads", "properties", "deals"].includes(entityType)) {
        return Errors.badRequest(res, "Invalid entity type. Must be leads, properties, or deals.");
      }

      if (!req.file) {
        return Errors.badRequest(res, "No file uploaded");
      }

      const csvString = decodeCsvText(req.file.buffer);
      const data = parseCSV(csvString);

      // The import's own ceiling: what the preview refuses, the import refuses.
      if (data.length > MAX_IMPORT_ROWS) {
        return sendError(res, 400, "BAD_REQUEST", `CSV file exceeds maximum of ${MAX_IMPORT_ROWS.toLocaleString()} rows. Got ${data.length.toLocaleString()}. Please split into smaller files.`);
      }

      const preview = previewImport(data, entityType);
      res.json(preview);
    } catch (error) {
      if (error instanceof CsvInputError) return Errors.badRequest(res, CSV_INPUT_REFUSAL_COPY[error.code], { reason: error.code });
      logger.error("Import preview error", error);
      Errors.internal(res, error);
    }
  });

  // notes — registered BEFORE /api/import/:entityType so the literal path wins (2026-07-11 route-order sweep).
  api.post("/api/import/notes", isAuthenticated, getOrCreateOrg, requirePermission("canImportData"), upload.single("file"), validateCSV, async (req, res) => {
    try {
      const org = req.organization;

      if (!req.file) {
        return Errors.badRequest(res, "No file uploaded");
      }

      const csvString = decodeCsvText(req.file.buffer);
      const data = parseCSV(csvString);

      if (data.length > MAX_CSV_IMPORT_ROWS) {
        return sendError(res, 400, "BAD_REQUEST", `CSV file exceeds maximum of ${MAX_CSV_IMPORT_ROWS} rows. Please split into smaller files.`);
      }

      // Optional user-provided field map (JSON-encoded in request body)
      let userFieldMap: Record<string, string> | undefined;
      if (req.body?.fieldMap) {
        try {
          userFieldMap = JSON.parse(req.body.fieldMap);
        } catch {
          // ignore malformed fieldMap
        }
      }

      // Intent fork. 'originated' targets the legacy notes table for
      // self-originated paper. ACQUIRED notes are imported through the
      // note-tape import (POST /api/note-tape/preview + /commit, V-Notes-1 N1),
      // which refuses a missing term instead of inventing one — the acquired
      // branch that used to live here wrote rate 0, term 360 and a derived
      // maturity when the tape did not state them, and called any unknown
      // status "performing". An omitted intent no longer defaults to it.
      const intent = req.body?.intent === "originated" ? "originated" : "acquired";
      if (intent === "acquired") {
        return Errors.badRequest(res, "Acquired notes are imported through the note-tape import (POST /api/note-tape/preview, then /api/note-tape/commit), which refuses missing terms instead of filling them in.");
      }

      const overLimit = await importOverPlanLimit(org.id, "notes", data.length);
      if (overLimit) return refusePlanLimit(res, overLimit, { requested: data.length });

      const result = await importNotesFromCSV(data, org.id, userFieldMap);

      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "import",
        entityType: "notes",
        entityId: 0,
        changes: {
          before: {},
          after: {
            intent,
            totalRows: data.length,
            imported: result.successCount,
            errors: result.errorCount,
          },
          fields: ["import"],
        },
        ipAddress: clientIpOrNull(req),
        userAgent: req.headers["user-agent"],
      }).catch(() => {}); // non-blocking

      res.json(result);
    } catch (error: any) {
      if (error instanceof CsvInputError) return Errors.badRequest(res, CSV_INPUT_REFUSAL_COPY[error.code], { reason: error.code });
      logger.error("[import/notes] Error", error);
      Errors.internal(res, error);
    }
  });

  // communications — registered BEFORE /api/import/:entityType so the literal path wins (2026-07-11 route-order sweep).
  // POST /api/import/communications — CSV with leadEmail,channel,body,sentAt,direction
  api.post(
    "/api/import/communications",
    isAuthenticated,
    getOrCreateOrg,
    requirePermission("canImportData"),
    uploadJobCsv.single("file"),

    validateCSV,
    async (req, res) => {
      try {
        const org = req.organization!;
        const user = req.user;
        const userId = user?.id || user?.id;
        if (!req.file) return Errors.badRequest(res, "No file uploaded");
        if (req.file.size > HARD_BYTE_CAP) {
          return Errors.badRequest(res, "File exceeds size cap");
        }
        const job = await createImportJob({
          organizationId: org.id,
          userId,
          kind: "communications",
          filename: req.file.originalname,
          payload: req.file.buffer,
        });
        res.status(202).json({
          jobId: job.id,
          status: job.status,
          totalRows: job.totalRows,
          kind: job.kind,
        });
      } catch (error: any) {
        // The row cap is a class, answered with this route's own copy. Any
        // other failure — a driver error included, whatever its text says —
        // is a fault, answered generically.
        if (error instanceof ImportTooLargeError) {
          return Errors.badRequest(res, `CSV file exceeds maximum of ${MAX_IMPORT_ROWS.toLocaleString()} rows. Please split into smaller files.`);
        }
        logger.error("[import/communications] error", error);
        Errors.internal(res, error);
      }
    }
  );

  // documents — registered BEFORE /api/import/:entityType so the literal path wins (2026-07-11 route-order sweep).
  // POST /api/import/documents — ZIP whose entries are matched to leads/properties by filename
  api.post(
    "/api/import/documents",
    isAuthenticated,
    getOrCreateOrg,
    requirePermission("canImportData"),
    uploadJobZip.single("file"),

    async (req, res) => {
      try {
        const org = req.organization!;
        const user = req.user;
        const userId = user?.id || user?.id;
        if (!req.file) return Errors.badRequest(res, "No ZIP uploaded");
        // ZIP magic check: PK\x03\x04
        const buf = req.file.buffer;
        if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) {
          return Errors.badRequest(res, "Uploaded file is not a ZIP archive");
        }
        const job = await createImportJob({
          organizationId: org.id,
          userId,
          kind: "documents",
          filename: req.file.originalname,
          payload: req.file.buffer,
        });
        res.status(202).json({
          jobId: job.id,
          status: job.status,
          kind: job.kind,
        });
      } catch (error) {
        logger.error("[import/documents] error", error);
        Errors.internal(res, error);
      }
    }
  );

  // Phase 4 Week 15-16 (Magdalena §1): this route now uses the larger-file
  // multer middleware (50 MB) and branches:
  //   - rows ≤ MAX_CSV_IMPORT_ROWS (500): run synchronously, return the
  //     classic `{ successCount, errorCount, … }` shape for back-compat.
  //   - rows > 500 and ≤ MAX_IMPORT_ROWS (50,000): queue an import_jobs row
  //     and return { jobId, status, totalRows } (HTTP 202).
  //   - rows > 50,000: 400 with a clear error.
  api.post("/api/import/:entityType", isAuthenticated, getOrCreateOrg, requirePermission("canImportData"), uploadJobCsv.single("file"), validateCSV, async (req, res, next) => {
    try {
      const org = req.organization;
      const entityType = routeParam(req.params.entityType) as "leads" | "properties" | "deals" | "notes" | "communications" | "documents";

      // notes / communications / documents have dedicated handlers further
      // down in this file. `next('route')` skips remaining handlers on this
      // route definition so the dedicated handlers can match instead.
      if (entityType === "notes" || entityType === "communications" || entityType === "documents") {
        return next("route");
      }

      if (!["leads", "properties", "deals"].includes(entityType)) {
        return Errors.badRequest(res, "Invalid entity type. Must be leads, properties, deals, notes, communications, or documents.");
      }

      if (!req.file) {
        return Errors.badRequest(res, "No file uploaded");
      }

      const csvString = decodeCsvText(req.file.buffer);
      const data = parseCSV(csvString);

      if (data.length > MAX_IMPORT_ROWS) {
        return sendError(res, 400, "BAD_REQUEST", `CSV file exceeds maximum of ${MAX_IMPORT_ROWS.toLocaleString()} rows. Got ${data.length.toLocaleString()}. Please split into smaller files.`);
      }

      const overLimit = await importOverPlanLimit(org.id, entityType, data.length);
      if (overLimit) return refusePlanLimit(res, overLimit, { requested: data.length });

      // Large-file path: queue a job (Magdalena §1).
      if (data.length > MAX_CSV_IMPORT_ROWS) {
        const user = req.user;
        const userId = user?.id || user?.id;
        let fieldMap: Record<string, string> | undefined;
        if (req.body?.fieldMap) {
          try {
            fieldMap = JSON.parse(req.body.fieldMap);
          } catch {
            // ignore malformed
          }
        }
        const job = await createImportJob({
          organizationId: org.id,
          userId,
          kind: entityType,
          filename: req.file.originalname,
          payload: req.file.buffer,
          fieldMap,
        });
        return res.status(202).json({
          jobId: job.id,
          status: job.status,
          totalRows: job.totalRows,
          kind: job.kind,
        });
      }

      let result;
      if (entityType === "leads") {
        result = await importLeads(data, org.id);
      } else if (entityType === "properties") {
        result = await importProperties(data, org.id);
      } else {
        result = await importDeals(data, org.id);
      }

      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "import",
        entityType: entityType,
        entityId: 0,
        changes: { 
          before: {},
          after: {
            totalRows: data.length,
            imported: result.successCount,
            errors: result.errorCount,
          },
          fields: ["import"],
        },
        ipAddress: clientIpOrNull(req),
        userAgent: req.headers["user-agent"],
      });

      res.json(result);
    } catch (error: any) {
      if (error instanceof CsvInputError) return Errors.badRequest(res, CSV_INPUT_REFUSAL_COPY[error.code], { reason: error.code });
      logger.error("Import error", error);
      Errors.internal(res, error);
    }
  });

  // acquired-notes — registered BEFORE /api/export/:entityType so the literal path wins.
  // The acquired book (acquired_notes: the paper an investor BOUGHT, imported
  // through the note tape) has its own export: GET /api/export/notes reads the
  // originated `notes` table and its CSV is a different shape, so the two books
  // are not mixed in one file. The CSV is the note-tape's own column set — feed
  // it back through POST /api/note-tape/preview + /commit to re-import it.
  api.get("/api/export/acquired-notes", isAuthenticated, getOrCreateOrg, requirePermission("canExportData"), bulkExportLimiter, async (req, res) => {
    try {
      const org = req.organization;
      const format = (req.query.format as string) || "csv";
      if (!["csv", "json"].includes(format)) {
        return Errors.badRequest(res, "Invalid format. Must be csv or json.");
      }
      await auditFromRequest(req, {
        action: AuditActions.DATA_EXPORT,
        target: { type: "export", id: org.id },
        metadata: { entityType: "acquired-notes", format },
      });
      const date = clock.now().toISOString().split("T")[0];
      if (format === "json") {
        const data = await readAcquiredNotesForExport(org.id);
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Content-Disposition", `attachment; filename="acquired-notes_export_${date}.json"`);
        return res.send(JSON.stringify(data, null, 2));
      }
      const csv = await exportAcquiredNotesToCSV(org.id);
      res.setHeader("Content-Type", "text/csv");
      res.setHeader("Content-Disposition", `attachment; filename="acquired-notes_export_${date}.csv"`);
      res.send(csv);
    } catch (error) {
      logger.error("[export/acquired-notes] error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // backup — registered BEFORE /api/export/:entityType so the literal path wins (2026-07-11 route-order sweep).
  /**
   * @deprecated Use POST /api/export/everything which returns a real ZIP
   * with the full entity set + attachments. This endpoint returns a JSON
   * envelope ("backup_*.json") which is harder for other CRMs to consume.
   * Sunset: 2026-07-02. Tobiah §1 (Phase 4 Week 15-16).
   */
  api.get("/api/export/backup", isAuthenticated, getOrCreateOrg, requirePermission("canExportData"), bulkExportLimiter, async (req, res) => {
    try {
      const org = req.organization;
      const backup = await createBackupZip(org.id);
      res.setHeader("X-Deprecation", "true");
      res.setHeader("X-Deprecation-Replacement", "POST /api/export/everything");
      res.setHeader("X-Deprecation-Sunset", "2026-07-02");

      const jsonResponse = {
        metadata: {
          organizationId: org.id,
          organizationName: org.name,
          exportedAt: clock.now().toISOString(),
        },
        files: backup.files.map((f) => ({
          name: f.name,
          content: f.content,
        })),
      };

      res.setHeader("Content-Type", "application/json");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="backup_${org.slug}_${clock.now().toISOString().split("T")[0]}.json"`
      );
      res.send(JSON.stringify(jsonResponse, null, 2));
    } catch (error) {
      logger.error("Backup error", error);
      Errors.internal(res, error);
    }
  });

  // jobs — registered BEFORE /api/export/:entityType so the literal path wins (2026-07-11 route-order sweep).
  api.get("/api/export/jobs", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization!;
      const limit = Math.min(50, parseInt((req.query.limit as string) || "25", 10));
      const jobs = await listExportJobs(org.id, limit);
      res.json({ jobs });
    } catch (error) {
      logger.error("[export/jobs list] error", error);
      Errors.internal(res, error);
    }
  });

  /**
   * @deprecated Use POST /api/export/everything instead. The legacy per-entity
   * exports remain in service through 2026-07-02 (60-day window) and ship with
   * X-Deprecation headers (see applyExportDeprecationHeaders below). New
   * clients should call POST /api/export/everything which returns a single
   * ZIP containing all entities + attachments + schema.json + README.md.
   *
   * Tobiah §1 (Phase 4 Week 15-16).
   */
  api.get("/api/export/:entityType", isAuthenticated, getOrCreateOrg, requirePermission("canExportData"), bulkExportLimiter, async (req, res) => {
    try {
      const org = req.organization;
      const entityType = routeParam(req.params.entityType) as "leads" | "properties" | "deals" | "notes";
      const format = (req.query.format as string) || "csv";

      // Tobiah §1 deprecation: tag every legacy response so clients migrate.
      res.setHeader("X-Deprecation", "true");
      res.setHeader("X-Deprecation-Replacement", "POST /api/export/everything");
      res.setHeader("X-Deprecation-Sunset", "2026-07-02");

      if (!["leads", "properties", "deals", "notes"].includes(entityType)) {
        return Errors.badRequest(res, "Invalid entity type. Must be leads, properties, deals, or notes.");
      }

      if (!["csv", "json"].includes(format)) {
        return Errors.badRequest(res, "Invalid format. Must be csv or json.");
      }

      const filters: ExportFilters = {
        status: req.query.status as string | undefined,
        type: req.query.type as string | undefined,
        startDate: req.query.startDate as string | undefined,
        endDate: req.query.endDate as string | undefined,
      };

      const date = clock.now().toISOString().split("T")[0];

      // Phase 3 Week 11 — every customer-initiated data export must be
      // recorded in audit_events for compliance posture (GDPR Art. 30).
      await auditFromRequest(req, {
        action: AuditActions.DATA_EXPORT,
        target: { type: "export", id: org.id },
        metadata: { entityType, format, filters },
      });

      if (format === "json") {
        let data: any[];
        if (entityType === "leads") {
          data = await getLeadsData(org.id, filters);
        } else if (entityType === "properties") {
          data = await getPropertiesData(org.id, filters);
        } else if (entityType === "deals") {
          data = await getDealsData(org.id, filters);
        } else {
          data = await getNotesData(org.id, filters);
        }

        const filename = `${entityType}_export_${date}.json`;
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.send(JSON.stringify(data, null, 2));
      } else {
        let csv: string;
        let filename: string;

        if (entityType === "leads") {
          csv = await exportLeadsToCSV(org.id, filters);
          filename = `leads_export_${date}.csv`;
        } else if (entityType === "properties") {
          csv = await exportPropertiesToCSV(org.id, filters);
          filename = `properties_export_${date}.csv`;
        } else if (entityType === "deals") {
          csv = await exportDealsToCSV(org.id, filters);
          filename = `deals_export_${date}.csv`;
        } else {
          csv = await exportNotesToCSV(org.id, filters);
          filename = `notes_export_${date}.csv`;
        }

        res.setHeader("Content-Type", "text/csv");
        res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
        res.send(csv);
      }
    } catch (error) {
      logger.error("Export error", error);
      Errors.internal(res, error);
    }
  });


  // ============================================
  // COMPLIANCE (20.1, 20.2, 20.3)
  // ============================================

  // Audit Log (20.1)
  api.get("/api/audit-log", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const orgId = req.organization!.id;
      
      const filters: {
        action?: string;
        entityType?: string;
        entityId?: number;
        userId?: string;
        startDate?: Date;
        endDate?: Date;
        limit?: number;
        offset?: number;
      } = {};
      
      if (req.query.action) filters.action = req.query.action as string;
      if (req.query.entityType) filters.entityType = req.query.entityType as string;
      if (req.query.entityId) filters.entityId = parseInt(req.query.entityId as string);
      if (req.query.userId) filters.userId = req.query.userId as string;
      if (req.query.startDate) filters.startDate = new Date(req.query.startDate as string);
      if (req.query.endDate) filters.endDate = new Date(req.query.endDate as string);
      if (req.query.limit) filters.limit = Math.min(100, parseInt(req.query.limit as string));
      if (req.query.offset) filters.offset = parseInt(req.query.offset as string);
      
      // Someone limited to their assigned leads gets their page of the entries
      // they may see. A total over the rest would count what they may not.
      const viewer = await leadViewerForRequest(req);
      if (viewer.scope) {
        const { limit, offset, ...wanted } = filters;
        const size = limit || 100;
        const mine = await visiblePage(
          viewer,
          { limit: size + 1, offset: offset || 0 },
          (take, skip) => storage.getAuditLogs(orgId, { ...wanted, limit: take, offset: skip }),
          (entries) => auditVisibleTo(orgId, viewer, entries),
        );
        return res.json({ logs: mine.slice(0, size), count: null, hasMore: mine.length > size });
      }

      const [logs, count] = await Promise.all([
        storage.getAuditLogs(orgId, filters),
        storage.getAuditLogCount(orgId, filters)
      ]);
      
      res.json({ logs, count });
    } catch (error) {
      logger.error("Audit log error", error);
      Errors.internal(res, error);
    }
  });

  // TCPA Compliance (20.2)
  api.get("/api/compliance/tcpa/no-consent", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const orgId = req.organization!.id;
      const leads = await storage.getLeadsWithoutConsent(orgId, await assignedLeadScopeForRequest(req));
      res.json(leads);
    } catch (error) {
      logger.error("TCPA no-consent error", error);
      Errors.internal(res, error);
    }
  });

  api.get("/api/compliance/tcpa/opted-out", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const orgId = req.organization!.id;
      const leads = await storage.getLeadsOptedOut(orgId, await assignedLeadScopeForRequest(req));
      res.json(leads);
    } catch (error) {
      logger.error("TCPA opted-out error", error);
      Errors.internal(res, error);
    }
  });

  // The single-lead consent path. Granting consent here is an operator's
  // per-lead attestation, so the source must name how THIS lead expressly
  // consented. A list-level source ("imported", "list_vendor", a purchased
  // list) is not express consent and is refused: no import or vendor flag may
  // make a lead contactable (see LEAD_CONSENT_EXPRESS_SOURCES).
  api.patch("/api/leads/:id/consent", isAuthenticated, getOrCreateOrg, requirePermission("canEditLeads"), async (req, res) => {
    try {
      const orgId = req.organization!.id;
      const userId = req.user.id;
      const leadId = parseInt(routeParam(req.params.id), 10);
      if (!Number.isFinite(leadId)) return Errors.badRequest(res, "Invalid lead ID");
      const parsed = consentPatchSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return Errors.badRequest(res, "Invalid consent update", parsed.error.issues.map((e) => ({ field: e.path.join("."), message: e.message })));
      }
      const { tcpaConsent, optOutReason } = parsed.data;
      const consentSource = tcpaConsent ? (parsed.data.consentSource ?? "manual") : parsed.data.consentSource;
      if (tcpaConsent && !LEAD_CONSENT_EXPRESS_SOURCES.has(consentSource as string)) {
        return Errors.badRequest(
          res,
          `"${consentSource}" is not express consent from this lead. Consent can be granted only from the lead's own opt-in (${Array.from(LEAD_CONSENT_EXPRESS_SOURCES).join(", ")}); a list, vendor or import flag never grants it.`,
        );
      }

      const existingLead = await storage.getLead(orgId, leadId);
      if (!existingLead) {
        return Errors.notFound(res, "Lead");
      }

      const updated = await storage.updateLeadConsent(leadId, {
        tcpaConsent,
        consentSource,
        optOutReason
      }, orgId);

      // Evidence chain: every grant through this path is a per-lead row in
      // lead_consent_events naming who attested it — one row per granted
      // channel. `tcpaConsent` is consent to be texted or called, so the
      // grant is sms + phone, never email or direct mail.
      if (tcpaConsent) {
        const { recordConsentGranted, TCPA_CONSENT_CHANNELS } = await import("./services/consentEvents");
        await recordConsentGranted({
          organizationId: orgId,
          leadId,
          channels: TCPA_CONSENT_CHANNELS,
          // The SAME source the lead row was stamped with (consentStamp.ts):
          // an operator's attestation is `admin_manual` whatever method it
          // names (sends audit SND-3). The named method is kept below as
          // evidence of what the operator said, never as the source.
          source: ((updated as { consentSource?: string | null }).consentSource ?? "admin_manual") as ConsentSource,
          ipAddress: clientIpOrNull(req),
          userAgent: (req.headers["user-agent"] as string) || null,
          recordedBy: userId ? String(userId) : null,
          metadata: { route: "PATCH /api/leads/:id/consent", attestedMethod: consentSource ?? null },
        });
      }
      
      // Log consent change in audit log
      await storage.createAuditLogEntry({
        organizationId: orgId,
        userId,
        action: tcpaConsent ? "consent_granted" : "consent_revoked",
        entityType: "lead",
        entityId: leadId,
        changes: {
          before: { tcpaConsent: existingLead.tcpaConsent },
          after: { tcpaConsent },
          fields: ["tcpaConsent"]
        },
        ipAddress: clientIpOrNull(req),
        userAgent: req.headers["user-agent"],
      });
      
      res.json(updated);
    } catch (error) {
      logger.error("Update consent error", error);
      Errors.internal(res, error);
    }
  });

  // Data Retention (20.3)
  api.get("/api/compliance/retention-policies", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization!;
      const policies = org.settings?.retentionPolicies || {
        leads: { enabled: false, retentionDays: 365 },
        closedDeals: { enabled: false, retentionDays: 2555 }, // 7 years for tax purposes
        auditLogs: { enabled: false, retentionDays: 2555 },
        communications: { enabled: false, retentionDays: 365 }
      };
      res.json(policies);
    } catch (error) {
      logger.error("Get retention policies error", error);
      Errors.internal(res, error);
    }
  });

  // Owner/admin only, as the purge it configures (audit of 9ed61f4).
  api.patch("/api/compliance/retention-policies", isAuthenticated, getOrCreateOrg, requireRole(["owner", "admin"]), async (req, res) => {
    try {
      const orgId = req.organization!.id;
      const userId = req.user.id;
      const org = req.organization!;
      const newPolicies = req.body;
      
      const updatedSettings = {
        ...org.settings,
        retentionPolicies: newPolicies
      };
      
      const updated = await storage.updateOrganization(orgId, { settings: updatedSettings });
      
      // Log policy change in audit log
      await storage.createAuditLogEntry({
        organizationId: orgId,
        userId,
        action: "update",
        entityType: "settings",
        entityId: orgId,
        changes: {
          before: { retentionPolicies: org.settings?.retentionPolicies },
          after: { retentionPolicies: newPolicies },
          fields: ["retentionPolicies"]
        },
        ipAddress: clientIpOrNull(req),
        userAgent: req.headers["user-agent"],
      });
      
      res.json(updated.settings?.retentionPolicies);
    } catch (error) {
      logger.error("Update retention policies error", error);
      Errors.internal(res, error);
    }
  });

  // Owner/admin only (audit of 7cc7345): it hard-deletes leads and closed
  // deals and seal-purges the audit log, and any member could call it.
  api.post("/api/compliance/purge-data", isAuthenticated, getOrCreateOrg, requireRole(["owner", "admin"]), async (req, res) => {
    try {
      const orgId = req.organization!.id;
      const userId = req.user.id;
      const { dataType, beforeDate } = req.body;
      
      if (!dataType || !beforeDate) {
        return Errors.badRequest(res, "dataType and beforeDate are required");
      }
      
      const date = new Date(beforeDate);
      let purgedCount = 0;
      
      switch (dataType) {
        case "leads":
          purgedCount = await storage.purgeOldLeads(orgId, date);
          break;
        case "closedDeals":
          purgedCount = await storage.purgeOldDeals(orgId, date, "closed");
          break;
        case "auditLogs":
          purgedCount = await storage.purgeOldAuditLogs(orgId, date);
          break;
        case "communications":
          purgedCount = await storage.purgeOldCommunications(orgId, date);
          break;
        default:
          return Errors.badRequest(res, "Invalid dataType");
      }
      
      // Log purge action in audit log
      await storage.createAuditLogEntry({
        organizationId: orgId,
        userId,
        action: "data_purge",
        entityType: dataType,
        entityId: null,
        changes: null,
        metadata: {
          beforeDate: beforeDate,
          purgedCount
        },
        ipAddress: clientIpOrNull(req),
        userAgent: req.headers["user-agent"],
      });
      
      res.json({ purgedCount, dataType, beforeDate });
    } catch (error) {
      logger.error("Purge data error", error);
      Errors.internal(res, error);
    }
  });

  // TCPA stats endpoint
  api.get("/api/compliance/tcpa/stats", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const orgId = req.organization!.id;
      
      // One aggregate over the org's live leads (DEFECT-0171): the total and
      // its parts are counted over the same population, with no cap.
      res.json(await tcpaConsentFigures(orgId, await assignedLeadScopeForRequest(req)));
    } catch (error) {
      logger.error("TCPA stats error", error);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // PHASE 4 WEEK 15-16 — MIGRATION IN/OUT PARITY
  // ============================================
  // Magdalena §1: 50K-row CSV import + history-preserving columns +
  // communications history + document ZIP import. Job-backed.
  //
  // Tobiah §1: single-archive /api/export/everything. Replaces the four
  // legacy parallel export systems. Older /api/export/:entityType endpoints
  // remain in service with a 60-day deprecation window (X-Deprecation header).

  // POST /api/import/leads / /properties / /deals / /notes are handled by the
  // legacy `/api/import/:entityType` route above which now branches between
  // synchronous (≤500 rows) and job-backed (>500 rows) execution. See the
  // route at line ~94 for details.



  // Import history follows the assigned-leads rule: a person limited to their
  // assigned leads sees the imports they started.
  const importsStartedBy = async (req: AuthenticatedRequest) => {
    const viewer = await leadViewerForRequest(req);
    return viewer.scope ? viewer.userId : undefined;
  };
  // GET /api/import/jobs — list recent jobs for current org
  api.get("/api/import/jobs", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization!;
      const limit = Math.min(50, parseInt((req.query.limit as string) || "25", 10));
      const jobs = await listImportJobs(org.id, limit, await importsStartedBy(req));
      res.json({ jobs });
    } catch (error) {
      logger.error("[import/jobs list] error", error);
      Errors.internal(res, error);
    }
  });

  // GET /api/import/jobs/:id — single-job status for UI polling
  api.get("/api/import/jobs/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization!;
      const id = parseInt(routeParam(req.params.id), 10);
      if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid job ID");
      const job = await getImportJob(org.id, id, await importsStartedBy(req));
      if (!job) return Errors.notFound(res, "Job");
      res.json(job);
    } catch (error) {
      logger.error("[import/jobs get] error", error);
      Errors.internal(res, error);
    }
  });

  // POST /api/import/jobs/:id/undo — take a documents import's files back out.
  const UNDO_REFUSALS = {
    not_documents: "Only a documents import can be undone here. Undo a lead import from the Leads page.",
    still_running: "This import is still running. Wait for it to finish, then undo it.",
    already_undone: "This import was already undone.",
  } as const;
  api.post("/api/import/jobs/:id/undo", isAuthenticated, getOrCreateOrg, requirePermission("canImportData"), async (req, res) => {
    try {
      const org = req.organization!;
      const id = Number(routeParam(req.params.id));
      if (!Number.isSafeInteger(id) || id <= 0) return Errors.badRequest(res, "Invalid job ID");
      const outcome = await undoDocumentImport(org.id, id);
      if (!outcome.ok) {
        return outcome.reason === "not_found" ? Errors.notFound(res, "Import") : Errors.badRequest(res, UNDO_REFUSALS[outcome.reason], { reason: outcome.reason });
      }
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId: req.user?.id,
        action: "import_undone",
        entityType: "documents",
        entityId: id,
        changes: { before: {}, after: { removed: outcome.removed, keptOnHold: outcome.keptOnHold }, fields: ["import"] },
        ipAddress: clientIpOrNull(req),
        userAgent: req.headers["user-agent"],
      });
      res.json({ removed: outcome.removed, keptOnHold: outcome.keptOnHold });
    } catch (error) {
      logger.error("[import/jobs undo] error", error);
      Errors.internal(res, error);
    }
  });

  // POST /api/export/everything — single-archive export (Tobiah §1)
  const exportEverythingSchema = z.object({
    entityTypes: z.array(z.string()).optional(),
    dateRange: z
      .object({
        from: z.string().optional(),
        to: z.string().optional(),
      })
      .optional(),
    includeAttachments: z.boolean().optional(),
  });

  // canExportData like every other export route (DEFECT-0170 audit).
  api.post("/api/export/everything", isAuthenticated, getOrCreateOrg, requirePermission("canExportData"), bulkExportLimiter, async (req, res) => {
    try {
      const org = req.organization!;
      const user = req.user;
      const userId = user?.id || user?.id;
      const parsed = exportEverythingSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        return sendError(res, 422, "VALIDATION_FAILED", "Invalid export params", parsed.error.flatten());
      }
      const job = await createExportJob({
        organizationId: org.id,
        userId,
        params: parsed.data,
      });
      await auditFromRequest(req, {
        action: AuditActions.DATA_EXPORT,
        target: { type: "export", id: job.id },
        metadata: { params: parsed.data },
      });
      res.status(202).json({ jobId: job.id, status: job.status });
    } catch (error) {
      logger.error("[export/everything] error", error);
      Errors.internal(res, error);
    }
  });


  api.get("/api/export/jobs/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization!;
      const id = parseInt(routeParam(req.params.id), 10);
      if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid job ID");
      const job = await getExportJob(org.id, id);
      if (!job) return Errors.notFound(res, "Job");
      res.json(job);
    } catch (error) {
      logger.error("[export/jobs get] error", error);
      Errors.internal(res, error);
    }
  });

  // GET /api/export/jobs/:id/download — stream the completed ZIP
  api.get(
    "/api/export/jobs/:id/download",
    isAuthenticated,
    getOrCreateOrg,
    // Found by the source-derived coverage test, not by hand: this route is
    // registered across several lines, so the single-line grep that located the
    // other eight walked straight past it. It DOWNLOADS a completed export —
    // the file itself — so it is the last step of an exfiltration, not a status
    // read.
    requirePermission("canExportData"),
    async (req, res) => {
      try {
        const org = req.organization!;
        const id = parseInt(routeParam(req.params.id), 10);
        if (!Number.isFinite(id)) return Errors.badRequest(res, "Invalid job ID");
        const job = await getExportJob(org.id, id);
        if (!job) return Errors.notFound(res, "Job");
        if (job.status !== "completed") {
          return sendError(res, 409, "CONFLICT", `Job is ${job.status}; download is only available when completed`);
        }
        const buf = await readExportArchive(id, org.id);
        if (!buf) return sendError(res, 410, "GONE", "Archive expired or unavailable");
        const date = clock.now().toISOString().split("T")[0];
        res.setHeader("Content-Type", "application/zip");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="rangemeridian-export-${date}-job${id}.zip"`
        );
        res.send(buf);
      } catch (error) {
        logger.error("[export/jobs download] error", error);
        Errors.internal(res, error);
      }
    }
  );

}

// ─── Legacy export deprecation ──────────────────────────────────────────────
// Tobiah §1: the per-entity GET /api/export/:entityType endpoints registered
// at the top of this file are superseded by /api/export/everything. We keep
// them functional through {DEPRECATION_END_DATE} but tag every response with
// an X-Deprecation header so clients migrate. When the Wave-6 route-redirects
// helper lands, swap this header for a 308 redirect to the new endpoint.
const DEPRECATION_END_DATE = "2026-07-02"; // 60 days from 2026-05-03
export function applyExportDeprecationHeaders(app: Express): void {
  app.use("/api/export/:entityType", (req, res, next) => {
    // Skip the new job-backed surfaces — they don't take a single :entityType
    // param value that overlaps with the legacy ones (e.g. /jobs).
    const t = routeParam(req.params.entityType);
    if (t === "everything" || t === "jobs") return next();
    res.setHeader("X-Deprecation", "true");
    res.setHeader("X-Deprecation-Replacement", "POST /api/export/everything");
    res.setHeader("X-Deprecation-Sunset", DEPRECATION_END_DATE);
    next();
  });
}
