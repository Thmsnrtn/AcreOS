import type { Express, Response } from "express";
import { refusePaxCredits } from "./utils/firstRunRefusals";
import { paxTurnScope } from "./services/paxTurnContext";
import { countPaxMessage, type PaxMessage } from "./services/paxMessageCount";
import { paxTurnFunding, reservePaxTurn, settlePaxTurn, type PaxTurnCharge } from "./services/paxTurnFunding";
import { aiLimiter } from "./middleware/rateLimit";
import { stampOwnerSuppression } from "./services/trust/ownerSuppression";
import { readPropertiesBySellerIds } from "./storage/wholeBookReads";
import { getOrganization, getUserId, type AuthenticatedRequest } from "./types/request";
import { storage, db } from "./storage";
import { z } from "zod";
import { eq, sql, and, desc, lt, inArray, or } from "drizzle-orm";
import { insertLeadSchema, leads, properties, deals } from "@shared/schema";
import { LEAD_STATUSES, isLeadStatus, validateLeadTransition } from "@shared/lifecycle/pipeline-status";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { idempotencyMiddleware } from "./middleware/idempotency";
import { madeAt } from "./utils/keptSave";
import { checkUsageLimit } from "./services/usageLimits";
import { usageLimitGate, refusePlanLimit, aiByokThresholdGate } from "./middleware/usageLimitGate";
import { requireScope } from "./middleware/roleScope";
import { leadNurturerService } from "./services/leadNurturer";
import { leadScoringService } from "./services/leadScoring";
import { skipTracingService, type SkipTraceResult } from "./services/skipTracingService";
import { attachPermissionContext, type UserPermissionContext } from "./utils/permissions";
import { refuseUnpermittedAssignment } from "./utils/leadAssignmentGate";
import { alertingService } from "./services/alerting";
import { propertyEnrichmentService } from "./services/propertyEnrichment";
import { requirePermission } from "./utils/permissions";
import { parseCSV, importLeads, exportLeadsToCSV, getExpectedColumns, importRowError, type ExportFilters } from "./services/importExport";
import { CsvInputError, CSV_INPUT_REFUSAL_COPY } from "./services/csvInputRefusal";
import { logger } from "./utils/logger";
import { DEFAULT_GRANT_SOURCE } from "./services/consentStamp";
import type { ConsentSource } from "./services/consentEvents";
import { Errors } from "./utils/errors";
import { releaseSkipTraceResults } from "./services/purposeLedger";
import { fundSkipTraceLookups, type SkipTraceFunding } from "./services/skipTraceFunding";
import { poolRefusalDetails, refundPoolDebit } from "./services/creditPool";
import { omitSecretColumns } from "./utils/secretColumns";
// ONE owner for the assigned-leads rule. It was hand-copied into five places
// and missing from four write paths — see server/utils/assignedLeadGate.ts.
import {
  assertAssignedLeadWritable,
  refuseBulkLeadWrite,
} from "./utils/assignedLeadGate";
import { isAssignableLeadMember } from "./utils/orgScope";
import { createLeadContract } from "@shared/contracts";
import { enrollNewLead } from "./services/sequenceEnrollment";
import { fillBlankLeadFields, type ListedLead } from "./services/leads/fillBlanks";
// Wave B "Wire the engine" — lead.* workflow events. Fire-and-forget: these
// helpers never throw, so an automation failure can never fail a lead write.
import { emitLeadCreated, emitLeadUpdated, safeEmitLeadEvent } from "./services/leadEvents";
import { validateResponse } from "./utils/contractResponse";
import { createUploadMiddleware, validateFileMiddleware } from "./middleware/fileUploadSecurity";
import { apnMatchForm, createParcelDedupeIndex, existingLeadBlocksImport, IMPORT_BLOCK_COLUMNS } from "./services/leads/parcelDedupe";
import { splitOwnerName, ownerNameFromSingleColumn } from "@shared/parcel/ownerName";
import { CSV_IMPORT_MAX_ROWS_PER_FILE } from "@shared/product-limits";
import {
  CSV_IMPORT_MAX_ROWS_PER_REQUEST,
  composePropertyAddress,
  mapCsvRow,
  parseDncFlag,
  restoreZip,
} from "@shared/leads/csvImportMapping";
import { leadParcelFactsFromRow } from "@shared/leads/parcelFacts";
import { parcelStateOfLead, propertyStateNote, stateAtEndOfAddress, stateCodeOf } from "@shared/leads/parcelState";
import { clock } from "./utils/clock";
import { effectiveTierFor } from "./services/effectiveTier";
import { assignedLeadScopeForRequest, leadViewerForRequest, newLeadAssignee } from "./utils/assignedLeadScope";
import { activityVisibleTo } from "./services/activityForViewer";
import { callOutcomeIsResponse, pauseSequencesOnResponse } from "./services/leadResponse";
import { teamMemberIdOf } from "./services/teamMemberId";
import { routeParam } from "./utils/routeParams";
import { decodeCsvText } from "@shared/csv/decodeCsvText";

// Partial update schema for PUT endpoints. The soft-delete fields are server-
// owned: a lead is deleted and restored only through the dedicated paths
// (DELETE /api/leads/:id, PATCH /api/leads/:id/restore, and the repository's
// deleteLead / bulkDeleteLeads / restoreLeads), never by an edit, so a client-supplied `deletedAt`/`deletedBy` is dropped here (zod
// strips keys a schema does not declare). insertLeadSchema already omits id,
// organizationId and the timestamps. Pinned by
// tests/unit/leadCreateServerFields.test.ts.
const updateLeadSchema = insertLeadSchema.omit({ deletedAt: true, deletedBy: true }).partial();

// Task #Phase5: Zod schemas for bulk operations (mirrors bulkIdsSchema in routes-properties.ts)
const bulkLeadIdsSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1, "ids must be a non-empty array"),
});
const bulkLeadUpdateSchema = z.object({
  ids: z.array(z.number().int().positive()).min(1, "ids must be a non-empty array"),
  updates: updateLeadSchema,
});

/**
 * Why a bulk lead update may not touch consent, or null when it may.
 */
function bulkConsentRefusal(updates: Record<string, unknown>): string | null {
  if (updates.tcpaConsent === true) {
    return "TCPA consent cannot be granted in bulk. Record consent per lead, with its evidence, from the lead's consent panel.";
  }
  if (updates.consentSource != null && updates.consentSource !== "") {
    return `A consent source ("${String(updates.consentSource)}") cannot be applied in bulk — a purchased or vendor list is not express written consent.`;
  }
  if (updates.consentDate != null) {
    return "A consent date cannot be applied in bulk. Record consent per lead.";
  }
  if (updates.doNotContact === false || updates.optOutDate === null || updates.optOutReason === null) {
    return "An opt-out cannot be lifted in bulk. A lead who opted out re-subscribes themselves (START / UNSTOP) or is updated one at a time.";
  }
  return null;
}

// Zod schemas for lead operations
const checkDuplicatesSchema = z.object({
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  email: z.string().email().optional().or(z.literal("")),
  phone: z.string().optional(),
  address: z.string().optional(),
}).refine(
  (data) => data.firstName || data.lastName || data.email || data.phone || data.address,
  { message: "At least one search field is required" }
);

// One definition, shared with Pax's product facts (shared/product-limits.ts).
const MAX_CSV_IMPORT_ROWS = CSV_IMPORT_MAX_ROWS_PER_FILE;

/** The dedupe page lists the largest clusters, at most this many; its totals count all of them. */
const DUPLICATE_CLUSTER_LIST_CAP = 100;

/**
 * Truth-immutable (Quinn): map a real skip-trace provider result into the
 * stored `skip_traces.results` shape. This NEVER mints `verified: true` —
 * the providers return a confidence score, not a source-asserted
 * verification, so every contact is recorded as unverified. Exported so the
 * no-fabrication invariant is unit-testable in isolation.
 */
export function mapSkipTraceResults(trace: SkipTraceResult): {
  results: {
    phones: { number: string; type: string; verified: boolean }[];
    emails: { email: string; verified: boolean }[];
    relatives: { name: string }[];
    addresses?: { address: string; type: string; current: boolean }[];
    ageRange?: string;
  };
  hasAny: boolean;
} {
  const phones = trace.contacts
    .filter((c) => c.type === "phone")
    .map((c) => ({ number: c.value, type: c.lineType ?? "unknown", verified: false }));
  const emails = trace.contacts
    .filter((c) => c.type === "email")
    .map((c) => ({ email: c.value, verified: false }));
  const relatives = trace.contacts
    .filter((c) => c.type === "relative")
    .map((c) => ({ name: c.value }));

  const hasAny =
    phones.length > 0 || emails.length > 0 || relatives.length > 0 || !!trace.owner;

  return {
    hasAny,
    results: {
      phones,
      emails,
      relatives,
      ...(trace.owner?.address
        ? { addresses: [{ address: trace.owner.address, type: "current", current: true }] }
        : {}),
      ...(trace.owner?.age != null ? { ageRange: String(trace.owner.age) } : {}),
    },
  };
}

const upload = createUploadMiddleware({ maxSizeMB: 5, allowedTypes: ["text"] });
const validateCSV = validateFileMiddleware(["text"]);

// Zod schema for pagination query params
const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  sortBy: z.string().default("createdAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
  // Server-side search. Matches across name, email, phone, address,
  // city, state, zip via ILIKE. Empty string ignored. Capped at 100
  // chars to keep planner cost bounded (and to make obvious abuse
  // visible at request validation time).
  q: z.string().max(100).optional(),
});

export function registerLeadRoutes(app: Express): void {
  const api = app;

  // LEADS (CRM)
  // ============================================

  api.get("/api/leads", isAuthenticated, getOrCreateOrg, attachPermissionContext(), async (req, res) => {
    const org = req.organization;
    const context = req.permissionContext as UserPermissionContext | undefined;
    const stage = req.query.stage as string | undefined;
    const assignedToFilter = req.query.assignedTo as string | undefined;

    // Parse pagination params
    const pagination = paginationQuerySchema.safeParse(req.query);
    if (!pagination.success) {
      return Errors.badRequest(res, "Invalid pagination parameters", pagination.error.issues);
    }
    const { page, pageSize, sortBy, sortOrder, q } = pagination.data;

    // Build SQL-level assignedTo filter to avoid full-table scan
    let sqlAssignedTo: number | null | undefined;
    if (context?.permissions.viewOnlyAssignedLeads) {
      sqlAssignedTo = context.teamMemberId ?? null;
    } else if (assignedToFilter) {
      const assignedToId = Number(assignedToFilter);
      if (!isNaN(assignedToId)) {
        sqlAssignedTo = assignedToId;
      } else if (assignedToFilter === "unassigned") {
        sqlAssignedTo = null;
      }
    }

    const trimmedQ = q?.trim() || undefined;
    const filters: { assignedTo?: number | null; q?: string } | undefined =
      sqlAssignedTo !== undefined || trimmedQ
        ? { ...(sqlAssignedTo !== undefined ? { assignedTo: sqlAssignedTo } : {}), ...(trimmedQ ? { q: trimmedQ } : {}) }
        : undefined;

    // W5.3: stage filtering + pagination now run in SQL (the score formula
    // is mirrored in leadRepo.computedScoreSql). The old path loaded the
    // ENTIRE org's leads into memory and scored them in JS on every
    // request — O(org size) per page view.
    if (stage && ["hot", "warm", "cold", "dead"].includes(stage)) {
      const result = await storage.getLeadsByComputedStage(
        org.id,
        stage as "hot" | "warm" | "cold" | "dead",
        { page, pageSize },
        filters,
      );
      const data = result.data.map(lead => {
        const { score, factors } = leadNurturerService.calculateLeadScore(lead);
        const computedStage = leadNurturerService.segmentLead(score);
        return { ...omitSecretColumns(leads, lead), score, scoreFactors: factors, nurturingStage: computedStage };
      });
      return res.json({ data, total: result.total, page, pageSize, totalPages: result.totalPages });
    }

    // Server-side pagination with SQL LIMIT/OFFSET
    const result = await storage.getLeadsPaginated(org.id, { page, pageSize, sortBy, sortOrder }, filters);

    const leadsWithScores = result.data.map(lead => {
      const { score, factors } = leadNurturerService.calculateLeadScore(lead);
      const computedStage = leadNurturerService.segmentLead(score);
      return { ...omitSecretColumns(leads, lead), score, scoreFactors: factors, nurturingStage: computedStage };
    });

    res.json({
      data: leadsWithScores,
      total: result.total,
      page: result.page,
      pageSize: result.pageSize,
      totalPages: result.totalPages,
    });
  });
  
  // Paginated leads endpoint for infinite scroll
  api.get("/api/leads/paginated", isAuthenticated, getOrCreateOrg, attachPermissionContext(), async (req, res) => {
    const org = req.organization;
    const context = req.permissionContext as UserPermissionContext | undefined;
    const stage = req.query.stage as string | undefined;
    const assignedToFilter = req.query.assignedTo as string | undefined;
    const limit = Math.min(Number(req.query.limit) || 25, 100);
    const cursor = req.query.cursor as string | undefined;

    // Build SQL-level assignedTo filter to avoid full-table scan
    let sqlAssignedTo: number | null | undefined;
    if (context?.permissions.viewOnlyAssignedLeads) {
      sqlAssignedTo = context.teamMemberId ?? null;
    } else if (assignedToFilter) {
      const assignedToId = Number(assignedToFilter);
      if (!isNaN(assignedToId)) {
        sqlAssignedTo = assignedToId;
      } else if (assignedToFilter === "unassigned") {
        sqlAssignedTo = null;
      }
    }

    // W5.3: cursor pagination + stage filter now run in SQL — the old path
    // loaded EVERY lead in the org into memory on every scroll tick.
    const stageFilter = stage && ["hot", "warm", "cold", "dead"].includes(stage)
      ? (stage as "hot" | "warm" | "cold" | "dead")
      : undefined;
    const cursorId = cursor ? Number(cursor) : undefined;
    const result = await storage.getLeadsCursor(
      org.id,
      { limit, cursor: Number.isFinite(cursorId) ? cursorId : undefined, stage: stageFilter },
      sqlAssignedTo !== undefined ? { assignedTo: sqlAssignedTo } : undefined,
    );

    const paginatedLeads = result.data.map(lead => {
      const { score, factors } = leadNurturerService.calculateLeadScore(lead);
      const computedStage = leadNurturerService.segmentLead(score);
      return {
        ...lead,
        score,
        scoreFactors: factors,
        nurturingStage: computedStage,
      };
    });

    const total = result.total;
    const hasMore = result.hasMore;
    const nextCursor = hasMore ? String(paginatedLeads[paginatedLeads.length - 1]?.id) : null;
    
    res.json({
      data: paginatedLeads,
      nextCursor,
      hasMore,
      total,
    });
  });

  // Focus List: Top 10 leads not contacted in last 24 hours
  api.get("/api/leads/focus", isAuthenticated, getOrCreateOrg, attachPermissionContext(), async (req, res) => {
    const org = req.organization;
    const context = req.permissionContext as UserPermissionContext | undefined;
    // The focus list is a lead list like GET /api/leads: an assigned-only
    // caller's focus is drawn from their own leads only. Every lead the list
    // could show is scored, not just the newest 5000 (DEFECT-0171).
    const twentyFourHoursAgo = new Date(clock.nowMs() - 24 * 60 * 60 * 1000);
    const { focusLeadCandidates } = await import("./storage/focusLeadCandidates");
    const allLeads = await focusLeadCandidates(org.id, {
      ...(context?.permissions.viewOnlyAssignedLeads ? { assignedTo: context.teamMemberId } : {}),
      notContactedSince: twentyFourHoursAgo,
    });
    
    // Score all leads and filter those not contacted in 24h
    const leadsWithScores = allLeads
      .map(lead => {
        const { score, factors } = leadNurturerService.calculateLeadScore(lead);
        const stage = leadNurturerService.segmentLead(score);
        return {
          ...lead,
          score,
          scoreFactors: factors,
          nurturingStage: stage,
        };
      })
      .filter(lead => {
        // Exclude dead leads
        if (lead.nurturingStage === "dead") return false;
        // Include if never contacted or not contacted in last 24h
        if (!lead.lastContactedAt) return true;
        return new Date(lead.lastContactedAt) < twentyFourHoursAgo;
      })
      .sort((a, b) => (b.score || 0) - (a.score || 0))
      .slice(0, 10);
    
    res.json(leadsWithScores);
  });

  // Lead Nurturing Endpoints - Must be before /api/leads/:id to avoid route conflict
  api.get("/api/leads/insights", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const insights = await leadNurturerService.getLeadInsights(org.id, await assignedLeadScopeForRequest(req));
    res.json(insights);
  });

  // The Leads page's quality distribution (tier mix, total, overdue for
  // follow-up) over every live lead the list could page through, not the
  // rows of the page on screen. Same narrowing as GET /api/leads: an
  // assigned-only caller counts only their own leads.
  api.get("/api/leads/quality-distribution", isAuthenticated, getOrCreateOrg, attachPermissionContext(), async (req: AuthenticatedRequest, res: Response) => {
    try {
      const org = getOrganization(req);
      const context = req.permissionContext as UserPermissionContext | undefined;
      const { leadQualityDistribution } = await import("./storage/leadQualityFigures");
      const figures = await leadQualityDistribution(
        org.id,
        context?.permissions.viewOnlyAssignedLeads ? { assignedTo: context.teamMemberId ?? null } : undefined,
      );
      res.json(figures);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.get("/api/leads/aging", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const agingLeads = await alertingService.getAgingLeads(org.id, await assignedLeadScopeForRequest(req));
    res.json(agingLeads);
  });

  // duplicate-clusters — registered BEFORE /api/leads/:id so the literal
  // path wins; the :id matcher was capturing "duplicate-clusters" and
  // 400ing the dedupe page (2026-07-11 full-app sweep).
  // Batch dedupe scan — find every cluster of likely-duplicate leads
  // across the org. Result sorted by cluster size so operators work
  // highest-leverage merges first. Used by /leads/dedupe UI.
  api.get("/api/leads/duplicate-clusters", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const org = getOrganization(req);
      const { findDuplicateClusters } = await import("./services/leadDedupeScanner");
      const all = await findDuplicateClusters(org.id, await assignedLeadScopeForRequest(req));
      // The response carries the largest clusters; the totals count every
      // cluster, so the page never states the length of its page as the
      // book's (DEFECT-0171).
      res.json({
        clusters: all.slice(0, DUPLICATE_CLUSTER_LIST_CAP),
        totalClusters: all.length,
        totalDuplicates: all.reduce((sum, c) => sum + (c.leads.length - 1), 0),
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // export — registered BEFORE /api/leads/:id so the literal path wins (2026-07-11 route-order sweep).
  api.get("/api/leads/export", isAuthenticated, getOrCreateOrg, requirePermission("canExportData"), async (req, res) => {
    const org = req.organization;
    const csv = await exportLeadsToCSV(org.id);
    const date = clock.now().toISOString().split("T")[0];
    res.setHeader("Content-Type", "text/csv");
    res.setHeader("Content-Disposition", `attachment; filename="leads-${date}.csv"`);
    res.send(csv);
  });

  api.get("/api/leads/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const leadId = Number(routeParam(req.params.id));
    if (isNaN(leadId)) return Errors.badRequest(res, "Invalid lead ID");
    const lead = await storage.getLead(org.id, leadId);
    if (!lead) return Errors.notFound(res, "Lead");
    // Lead responses omit tax identity (ciphertext TIN and its type); the
    // 1099/1098 paths read them server-side.
    res.json(omitSecretColumns(leads, lead));
  });
  

  // Check for duplicate leads before creating
  api.post("/api/leads/check-duplicates", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const parsed = checkDuplicatesSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { firstName, lastName, email, phone, address } = parsed.data;

      const leadScope = await assignedLeadScopeForRequest(req);
      const duplicates = (await storage.findDuplicateLeads(org.id, {
        firstName,
        lastName,
        email,
        phone,
        address,
      })).filter((d) => !leadScope || d.assignedTo === leadScope.assignedTo);
      
      res.json({
        hasDuplicates: duplicates.length > 0,
        duplicates: duplicates.map(d => ({
          id: d.id,
          firstName: d.firstName,
          lastName: d.lastName,
          email: d.email,
          phone: d.phone,
          mailingAddress: d.address,
          status: d.status,
          createdAt: d.createdAt,
        })),
      });
    } catch (err) {
      logger.error("Check duplicates error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  // POST /api/leads/merge was DEFINED HERE and is DELETED (2026-08-27): the
  // inline copy in routes.ts registers first and has served every request. Its
  // zod validation (positive ints, primaryId !== duplicateId) was ported into
  // the live handler rather than lost. Do not re-add it here.

  // Idempotency-Key honoured (2026-10-07): a client that retries a create
  // after a timeout gets the first response replayed instead of a second lead.
  // After getOrCreateOrg (the key is scoped by org) and after the scope check
  // (a replay is only served to a caller allowed to create); before the usage
  // gate, so a retry of a create that succeeded is replayed rather than
  // refused for the very lead it created.
  api.post("/api/leads", isAuthenticated, getOrCreateOrg, attachPermissionContext(), requireScope("deal_write"), idempotencyMiddleware, usageLimitGate("leads"), async (req, res) => {
    try {
      const org = req.organization;
      
      const usageCheck = await checkUsageLimit(org.id, "leads");
      if (!usageCheck.allowed) {
        return refusePlanLimit(res, usageCheck);
      }
      
      // T3-3E Phase 3 — contract request validation. `leadCreateRequestSchema`
      // is `insertLeadSchema.passthrough()` followed by a strip of every
      // server-owned field, so this is the canonical insert parse PLUS the
      // transport-only extras the handler reads later (latitude/longitude for
      // enrichment, consentText/pageUrl for the TCPA evidence chain), and
      // never an id, tenant key, timestamp or soft-delete field.
      // organizationId is attached from the authed org, not the wire body.
      // On failure → 422 via Errors.validationFailed.
      const parsedBody = createLeadContract.requestSchema.safeParse(req.body);
      if (!parsedBody.success) {
        return Errors.validationFailed(res, parsedBody.error.issues);
      }
      const input = parsedBody.data as typeof parsedBody.data & {
        organizationId?: number;
        assignedTo?: number | null;
        state?: string | null;
      };

      // Lens 48 — assignedTo must name an active TEAM MEMBER of this org
      // (`leads.assigned_to` stores team_members.id — see isAssignableLeadMember).
      if (!(await isAssignableLeadMember(input.assignedTo, org.id))) {
        return Errors.badRequest(res, "assignedTo must be the id of an active team member of this organization");
      }

      // A caller who NAMED an assignee is making an assignment decision; one
      // who did not is about to have the org's own rules decide, below, which
      // needs no permission. So the gate sits here, above the auto-assign.
      if (refuseUnpermittedAssignment(req as AuthenticatedRequest, res, req.body)) return;

      // Phase 5 §5 (team readiness) — auto-assign via lead_assignment_rules
      // when caller did not specify assignedTo. Errors are swallowed inside
      // assignLead() so a misconfigured rule cannot break lead intake.
      if (input.assignedTo == null) {
        try {
          const { assignLead } = await import("./services/leadAssigner");
          const autoAssignee = await assignLead(org.id, {
            state: input.state ?? null,
            county: (input as any).county ?? null,
          });
          if (autoAssignee != null) {
            (input as any).assignedTo = autoAssignee;
          }
        } catch { /* non-fatal */ }
        input.assignedTo ??= await newLeadAssignee(req);
      }

      // insertLeadSchema strips organizationId; the repo write requires it.
      const lead = await storage.createLead({ ...input, organizationId: org.id });

      // Wave B — the "New Lead Received" trigger finally fires. Emitted from
      // the persisted row (never the request body) so workflow conditions
      // match on what was actually stored.
      emitLeadCreated(org.id, lead);
      await enrollNewLead(lead);

      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "create",
        entityType: "lead",
        entityId: lead.id,
        changes: { after: input, fields: Object.keys(input) },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });

      // ── TCPA / CAN-SPAM evidence chain ─────────────────────────────────
      // If the lead was created with tcpaConsent=true, capture the
      // disclosure that was shown + the checkbox state + the IP/UA. Without
      // this row we have nothing to put in front of a jury when plaintiff
      // demands "prove they consented." The legal-language source-of-truth
      // for `consentText` lives in client/src/lib/consentDisclosure.ts;
      // route handlers pass it through verbatim from req.body.
      const inputAny = input as any;
      // The PERSISTED row decides: a grant naming a list-level source is
      // stamped as no grant at all (consentStamp.ts), and an evidence row for
      // consent the lead does not have would be a fabricated grant.
      if (inputAny.tcpaConsent === true && lead.tcpaConsent === true) {
        try {
          const { recordConsentGranted, TCPA_CONSENT_CHANNELS } = await import("./services/consentEvents");
          // The SAME source the lead row was stamped with (consentStamp.ts),
          // read back from the persisted row — the event used to default to
          // "website" while the row defaulted to "admin_manual", so one grant
          // carried two different sources.
          //
          // One row per granted channel (founder decision 2026-10-29). The
          // create payload's only consent evidence is `tcpaConsent`, which is
          // consent to be texted or called — so the grant is sms + phone.
          // This used to write ONE row claiming all four channels, putting
          // email and direct-mail grants on record that were never captured.
          await recordConsentGranted({
            organizationId: org.id,
            leadId: lead.id,
            channels: TCPA_CONSENT_CHANNELS,
            source: (lead.consentSource ?? DEFAULT_GRANT_SOURCE) as ConsentSource,
            consentText: (req.body.consentText ?? req.body.consent_text ?? null) as string | null,
            checkboxChecked:
              typeof req.body.consentCheckboxChecked === "boolean"
                ? req.body.consentCheckboxChecked
                : true, // default: tcpaConsent=true implies checkbox was checked
            ipAddress: req.ip || (req.socket?.remoteAddress ?? null),
            userAgent: (req.headers["user-agent"] as string) || null,
            pageUrl: (req.body.pageUrl ?? req.headers.referer ?? null) as string | null,
            recordedBy: userId ? String(userId) : "api",
            metadata: { route: "POST /api/leads" },
          });
        } catch {
          /* non-fatal — leads.tcpaConsent already set, audit row missing */
        }
      }

      // Phase 3 Week 14 — Activation telemetry. Idempotent FIRST-occurrence.
      try {
        const { recordActivationEventAsync } = await import("./services/activation");
        recordActivationEventAsync({
          orgId: org.id,
          userId,
          eventName: "first_lead_added",
          eventValue: { leadId: lead.id },
        });
      } catch { /* non-fatal */ }

      // Beatrice (CRO) — ADVISORY OFAC/sanctions screening of the counterparty
      // name. Fire-and-forget: NEVER blocks lead creation and NEVER throws. A
      // `potential_match` is recorded in sanctions_screenings and becomes a
      // founder-visible flag for MANUAL review — it is an advisory screen, not
      // a legal determination, and does not stop this action.
      try {
        const { screenCounterpartyAsync } = await import("./services/compliance/ofacScreening");
        const counterpartyName = [lead.firstName, lead.lastName]
          .filter(Boolean)
          .join(" ")
          .trim();
        if (counterpartyName) {
          screenCounterpartyAsync({
            organizationId: org.id,
            subjectType: "lead",
            subjectId: String(lead.id),
            name: counterpartyName,
          });
        }
      } catch { /* non-fatal — advisory only */ }

      // Magnus §1 — capture lead features at creation time. Outcome is paired
      // when (a) the lead's property closes a deal (converted) or (b) the
      // lead is dismissed via DELETE /api/leads/:id. Skip-trace and property
      // attributes that exist now are the load-bearing features.
      try {
        const { recordSnapshotAsync } = await import("./services/mlSnapshots");
        const inputAny = input as any;
        recordSnapshotAsync({
          snapshotType: "lead_conversion",
          subjectType: "lead",
          subjectId: String(lead.id),
          orgId: org.id,
          decisionAt: clock.now(),
          features: {
            source: inputAny.source ?? null,
            campaignId: inputAny.campaignId ?? null,
            ownerName: inputAny.ownerName ?? null,
            propertyState: inputAny.state ?? null,
            propertyCounty: inputAny.county ?? null,
            acres: inputAny.acres ?? null,
            assessedValue: inputAny.assessedValue ?? null,
            taxDelinquent: inputAny.taxDelinquent ?? null,
            taxDelinquentAmount: inputAny.taxDelinquentAmount ?? null,
            yearsOwned: inputAny.yearsOwned ?? null,
            ownerState: inputAny.ownerState ?? null,
            outOfStateOwner: inputAny.outOfStateOwner ?? null,
            skipTraced: inputAny.phone || inputAny.email ? true : false,
          },
          labels: {},
        });
      } catch { /* non-fatal */ }

      const { latitude, longitude } = req.body;
      if (latitude && longitude) {
        Promise.resolve().then(async () => {
          try {
            await propertyEnrichmentService.enrichLead(
              org.id,
              lead.id,
              { latitude: parseFloat(latitude), longitude: parseFloat(longitude) }
            );
            logger.info("Lead enrichment completed", { leadId: lead.id, organizationId: org.id });
          } catch (err) {
            logger.error("Lead enrichment failed", { leadId: lead.id, error: (err as Error).message });
          }
        });
      }

      // Cycle 13: fire lead.created webhook asynchronously. Never blocks
      // the response; failures are logged inside the dispatcher.
      void (async () => {
        try {
          const { webhookLeadCreated } = await import("./services/webhookDispatcher");
          await webhookLeadCreated(org.id, lead);
        } catch (err) {
          logger.warn("lead.created webhook dispatch failed", {
            leadId: lead.id,
            error: (err as Error).message,
          });
        }
      })();

      // Phase 5 §5 Part D (team readiness) — fire big_lead_arrived event
      // when score >= 80. Non-blocking; failures are swallowed inside the
      // dispatcher.
      const leadScore = (lead as any).score ?? null;
      if (leadScore != null && leadScore >= 80) {
        void (async () => {
          try {
            const { dispatchTeamEvent } = await import("./services/teamWebhookDispatcher");
            await dispatchTeamEvent(org.id, "big_lead_arrived", {
              title: "High-score lead arrived",
              body: `Lead #${lead.id} (${(lead as any).firstName ?? ""} ${(lead as any).lastName ?? ""}) scored ${leadScore}.`,
              context: {
                leadId: lead.id,
                score: leadScore,
                source: (lead as any).source ?? null,
                state: (lead as any).state ?? null,
              },
            });
          } catch { /* non-fatal */ }
        })();
      }

      // T3-3E Phase 3 — contract response validation. dev/test throws on a
      // drift between this handler and the contract; prod warns + sends the
      // payload unchanged. Does NOT alter the response shape.
      res
        .status(201)
        .json(
          validateResponse(
            createLeadContract.responseSchema,
            omitSecretColumns(leads, lead),
            "POST /api/leads",
          ),
        );
    } catch (err) {
      if (err instanceof z.ZodError) {
        return Errors.badRequest(res, "Validation failed", err.issues.map(e => ({ field: e.path.join('.'), message: e.message })));
      }
      throw err;
    }
  });

  api.put("/api/leads/:id", isAuthenticated, getOrCreateOrg, attachPermissionContext(), async (req, res) => {
    try {
      const org = req.organization;
      const leadId = Number(routeParam(req.params.id));

      const existingLead = await storage.getLead(org.id, leadId);
      if (!existingLead) return Errors.notFound(res, "Lead");

      // `canAssignLeads` is declared for owner/admin and denied to member, va
      // and viewer — and no route had ever checked it. Gated by FIELD: this
      // route also carries ordinary member edits (a phone number, a status),
      // and refusing those to close a narrow gap would be the blunt trade.
      if (refuseUnpermittedAssignment(req as AuthenticatedRequest, res, req.body)) return;

      // Lens 48 — `viewOnlyAssignedLeads` was enforced on GET /api/leads but
      // not on the PUT path. This was the first write to re-assert it, with a
      // hand-written copy of the check; that copy is now the SHARED gate, since
      // three more writes turned out to be missing it entirely and five copies
      // of a security rule is five chances to forget the sixth.
      if (assertAssignedLeadWritable(req as AuthenticatedRequest, res, existingLead as { assignedTo?: unknown })) return;

      const validated = updateLeadSchema.parse(req.body);

      // W3.4 — lead status is a real vocabulary with validated transitions
      // (shared/lifecycle/pipeline-status). Funnel metrics key off these
      // strings; a typo here used to silently vanish a lead from every
      // conversion query.
      if (validated.status && validated.status !== existingLead.status) {
        const transitionError = validateLeadTransition(existingLead.status, validated.status);
        if (transitionError) {
          return Errors.badRequest(res, transitionError);
        }
      }

      // Lens 48 — `assignedTo` must name an active TEAM MEMBER of this org
      // (`leads.assigned_to` stores team_members.id — see isAssignableLeadMember).
      if (!(await isAssignableLeadMember(validated.assignedTo, org.id))) {
        return Errors.badRequest(res, "assignedTo must be the id of an active team member of this organization");
      }

      const lead = await storage.updateLead(leadId, validated, org.id);

      // Wave B — `lead.status_changed` when the status really moved,
      // `lead.updated` for any other MATERIAL field, and NOTHING at all when
      // the PUT was a no-op (a no-op emit would wake every idle automation
      // on every save-without-changes).
      emitLeadUpdated(org.id, existingLead, lead, Object.keys(validated));

      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "update",
        entityType: "lead",
        entityId: leadId,
        changes: { before: existingLead, after: lead, fields: Object.keys(validated) },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });
      
      const { score, factors } = leadNurturerService.calculateLeadScore(lead!);
      const nurturingStage = leadNurturerService.segmentLead(score);
      
      await storage.updateLeadScore(leadId, score, factors, org.id);
      
      // latitude/longitude are not lead columns; read them from the raw body
      // (caller may supply coordinates for enrichment only).
      const latitude = req.body?.latitude;
      const longitude = req.body?.longitude;
      if (latitude && longitude) {
        Promise.resolve().then(async () => {
          try {
            await propertyEnrichmentService.enrichLead(
              org.id,
              leadId,
              { latitude: parseFloat(String(latitude)), longitude: parseFloat(String(longitude)) }
            );
            logger.info("Lead enrichment completed", { leadId, organizationId: org.id });
          } catch (err) {
            logger.error("Lead enrichment failed", { leadId, error: (err as Error).message });
          }
        });
      }
      
      res.json({
        ...omitSecretColumns(leads, lead!),
        score,
        scoreFactors: factors,
        nurturingStage,
      });
    } catch (err) {
      if (err instanceof z.ZodError) {
        return Errors.badRequest(res, "Validation failed", err.issues.map(e => ({ field: e.path.join('.'), message: e.message })));
      }
      throw err;
    }
  });
  
  api.delete("/api/leads/:id", isAuthenticated, getOrCreateOrg, requirePermission("canDeleteLeads"), attachPermissionContext(), async (req, res) => {
    const org = req.organization;
    const leadId = Number(routeParam(req.params.id));
    if (isNaN(leadId)) {
      return Errors.badRequest(res, "Invalid lead ID");
    }
    const existingLead = await storage.getLead(org.id, leadId);
    if (!existingLead) {
      return Errors.notFound(res, "Lead");
    }
    // `canDeleteLeads` says this person may delete leads; it does NOT say WHICH.
    // Without this a VA restricted to their own leads could delete any lead in
    // the org by guessing a numeric id.
    if (assertAssignedLeadWritable(req as AuthenticatedRequest, res, existingLead as { assignedTo?: unknown })) return;

    // Soft delete: set deletedAt instead of hard deleting
    const user = req.user;
    const userId = user?.id || user?.id;
    await db.update(leads).set({
      deletedAt: clock.now(),
      deletedBy: userId || null,
    }).where(and(eq(leads.id, leadId), eq(leads.organizationId, org.id)));

    await storage.createAuditLogEntry({
      organizationId: org.id,
      userId,
      action: "delete",
      entityType: "lead",
      entityId: leadId,
      changes: { before: existingLead, fields: ["soft_deleted"] },
      ipAddress: req.ip || req.socket?.remoteAddress,
      userAgent: req.headers["user-agent"],
    });

    res.status(204).send();
  });

  // Restore a soft-deleted lead
  api.patch("/api/leads/:id/restore", isAuthenticated, getOrCreateOrg, attachPermissionContext(), async (req, res) => {
    const org = req.organization;
    const leadId = Number(routeParam(req.params.id));
    if (isNaN(leadId)) {
      return Errors.badRequest(res, "Invalid lead ID");
    }

    // Find the lead even if soft-deleted
    const [lead] = await db.select().from(leads).where(
      and(eq(leads.id, leadId), eq(leads.organizationId, org.id))
    ).limit(1);
    if (!lead) {
      return Errors.notFound(res, "Lead");
    }
    // Restoring is a write like any other. It had NO permission gate at all.
    if (assertAssignedLeadWritable(req as AuthenticatedRequest, res, lead)) return;

    // A legacy row soft-deleted by status alone comes back as "new" (audit
    // of 9ed61f4); any other status is the lead's own and is kept.
    const [restored] = await db.update(leads).set({
      deletedAt: null,
      deletedBy: null,
      status: sql`case when ${leads.status} = 'deleted' then 'new' else ${leads.status} end`,
    }).where(and(eq(leads.id, leadId), eq(leads.organizationId, org.id))).returning();

    // Wave B — restoring a soft-deleted lead really does change its state,
    // so automations should see it. Restoring an ALREADY-active lead changed
    // nothing, so it emits nothing.
    if ((lead.deletedAt != null || lead.status === "deleted") && restored) {
      safeEmitLeadEvent(
        "lead.updated",
        org.id,
        leadId,
        { ...restored, changedFields: ["deletedAt"] },
        { ...lead },
      );
    }

    res.json({ message: "Lead restored", id: leadId });
  });
  
  // POST /api/leads/:id/enrich was DEFINED HERE and is DELETED (2026-08-27): it
  // was unreachable behind server/routes-lead-enrichment.ts:20 (mounted at
  // routes.ts:1497), which registers earlier.
  //
  // These are NOT the same operation, which is the interesting part. The live one
  // is CONTACT enrichment and takes no body; this one was PROPERTY enrichment and
  // required {latitude, longitude}. Two different features collided on one path
  // and the second silently lost. No client called it — client/src references only
  // /api/properties/:id/enrich, /api/properties/bulk-enrich and
  // /api/broker/enrich-property.
  //
  // If lead-level PROPERTY enrichment is wanted, give it its own path
  // (POST /api/leads/:id/enrich-property). Do not resurrect it on the colliding one.
  
  api.post("/api/leads/bulk-delete", isAuthenticated, getOrCreateOrg, requirePermission("canDeleteLeads"), attachPermissionContext(), async (req, res) => {
    try {
      const org = req.organization;
      const parsed = bulkLeadIdsSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.badRequest(res, parsed.error.issues[0].message);
      }
      const { ids } = parsed.data;
      // Refused outright rather than filtered to the caller's own leads: a bulk
      // call that quietly does less than it was asked reports success for work
      // it did not do. Same choice routes-bulk.ts already made.
      if (refuseBulkLeadWrite(req as AuthenticatedRequest, res, "Bulk lead deletes")) return;

      const user = req.user;
      const userId = user?.id;

      // Contract and audit shape ported 2026-08-27 from the routes.ts twin of
      // this route as it was retired (it registered first and had served every
      // request). Two pieces the client depends on: the soft-delete is a
      // SOFT delete, and safe-bulk-delete-dialog.tsx renders data.message in
      // the undo toast — a bare {deletedCount} left that toast reading
      // "undefined". The audit row names the leads, not just their count.
      const leadsToDelete = await storage.getLeadsByIds(org.id, ids);
      const deletedCount = await storage.bulkDeleteLeads(org.id, ids, userId);

      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "bulk_soft_delete",
        entityType: "lead",
        entityId: 0,
        changes: { after: { ids, count: deletedCount, recoverable: true, leadNames: leadsToDelete.map((l) => `${l.firstName} ${l.lastName}`) } } as any,
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });

      res.json({
        deletedCount,
        recoverable: true,
        message: `${deletedCount} lead(s) moved to trash. They can be restored from there.`,
      });
    } catch (error) {
      logger.error("Bulk delete leads error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });
  
  api.post("/api/leads/bulk-update", isAuthenticated, getOrCreateOrg, attachPermissionContext(), async (req, res) => {
    try {
      const org = req.organization;
      const parsed = bulkLeadUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.badRequest(res, parsed.error.issues[0].message);
      }
      const { ids, updates } = parsed.data;
      // Without this a restricted VA could push every lead in the org to
      // "deleted" status through an arbitrary id array.
      if (refuseBulkLeadWrite(req as AuthenticatedRequest, res)) return;

      // TCPA: consent is per-lead evidence, never a list attribute. A bulk
      // write may CLEAR consent (always safe) but may not grant it, stamp a
      // consent source or date onto a whole list (a purchased "list_vendor"
      // list is not prior express written consent), or lift an opt-out the
      // lead themselves recorded. Consent is granted one lead at a time through
      // PATCH /api/leads/:id/consent or lead creation, which capture the
      // evidence. Checked before any write, so a refusal changes nothing.
      const consentRefusal = bulkConsentRefusal(updates as Record<string, unknown>);
      if (consentRefusal) return Errors.badRequest(res, consentRefusal);

      // A bulk assignment is the same decision as a single one: it needs
      // `canAssignLeads`, and the assignee must be a team member of this org —
      // the same two checks as the single-lead PUT.
      if (refuseUnpermittedAssignment(req as AuthenticatedRequest, res, updates, "Bulk lead assignment")) return;
      if (!(await isAssignableLeadMember(updates.assignedTo, org.id))) {
        return Errors.badRequest(res, "assignedTo must be the id of an active team member of this organization");
      }

      // Wave B — snapshot the BEFORE rows once. They serve both the W3.4
      // transition gate below and the per-lead workflow-event diff after the
      // write, so this is one extra read for the whole batch, not per lead.
      const beforeLeads = await storage.getLeadsByIds(org.id, ids);

      // W3.4 — a bulk status write must be a valid status value AND a legal
      // transition for every targeted lead (same machine as the single-lead
      // PUT; this route used to accept any string).
      if (typeof (updates as Record<string, unknown>).status === "string") {
        const nextStatus = (updates as Record<string, string>).status;
        if (!isLeadStatus(nextStatus)) {
          return Errors.badRequest(
            res,
            `"${nextStatus}" is not a valid lead status (expected one of: ${LEAD_STATUSES.join(", ")})`,
          );
        }
        const blocked = beforeLeads
          .map((l) => ({ id: l.id, error: validateLeadTransition(l.status, nextStatus) }))
          .filter((b): b is { id: number; error: string } => b.error !== null);
        if (blocked.length > 0) {
          return Errors.badRequest(
            res,
            `${blocked.length} lead(s) cannot move to "${nextStatus}": ${blocked[0].error}`,
            { blocked },
          );
        }
      }

      const updatedCount = await storage.bulkUpdateLeads(org.id, ids, updates);

      // Wave B — one event per lead that ACTUALLY changed. Re-read the
      // persisted rows rather than reconstructing `{...before, ...updates}`
      // so the payload is real data. Leads the bulk write left untouched
      // emit nothing.
      if (updatedCount > 0 && beforeLeads.length > 0) {
        try {
          const attempted = Object.keys(updates);
          const afterLeads = await storage.getLeadsByIds(org.id, ids);
          const afterById = new Map(afterLeads.map((l) => [l.id, l]));
          for (const before of beforeLeads) {
            emitLeadUpdated(org.id, before, afterById.get(before.id), attempted);
          }
        } catch (emitErr) {
          logger.warn("Bulk lead workflow events skipped (non-fatal)", {
            organizationId: org.id,
            error: emitErr instanceof Error ? emitErr : String(emitErr),
          });
        }
      }

      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "bulk_update",
        entityType: "lead",
        entityId: 0,
        changes: { after: updates },
        metadata: { ids, count: updatedCount },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });
      
      res.json({ updatedCount });
    } catch (error) {
      logger.error("Bulk update leads error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });
  
  api.get("/api/leads/:id/activities", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const leadId = Number(routeParam(req.params.id));
    // Task #2: Verify lead belongs to org (IDOR prevention)
    const lead = await storage.getLead(org.id, leadId);
    if (!lead) return Errors.notFound(res, "Lead");
    const limit = Math.min(100, req.query.limit ? Number(req.query.limit) : 50);
    const activities = await storage.getLeadActivities(org.id, leadId, limit);
    res.json(activities);
  });

  // ── Click-to-call (W3.9) — on the org's OWN Twilio, gated, logged ──────
  // GET is the pre-dial verdict (spends nothing, writes nothing); POST re-runs
  // every gate, scrubs the number and places one bridge call that rings the
  // operator first. Both refuse honestly; see server/services/clickToCall.ts.
  api.get("/api/leads/:id/call", isAuthenticated, getOrCreateOrg, requirePermission("canEditLeads"), async (req, res) => {
    try {
      const areq = req as AuthenticatedRequest;
      const leadId = Number(routeParam(req.params.id));
      if (!Number.isInteger(leadId)) return Errors.badRequest(res, "Invalid lead id");
      const org = getOrganization(areq);
      const lead = await storage.getLead(org.id, leadId);
      if (!lead) return Errors.notFound(res, "Lead");
      if (assertAssignedLeadWritable(areq, res, lead)) return;
      const { evaluateCallGate } = await import("./services/clickToCall");
      res.json(await evaluateCallGate({ organizationId: org.id, leadId, userId: getUserId(areq) }));
    } catch (err) {
      return Errors.internal(res, err as Error);
    }
  });

  api.post("/api/leads/:id/call", isAuthenticated, getOrCreateOrg, requirePermission("canEditLeads"), idempotencyMiddleware, async (req, res) => {
    try {
      const areq = req as AuthenticatedRequest;
      const leadId = Number(routeParam(req.params.id));
      if (!Number.isInteger(leadId)) return Errors.badRequest(res, "Invalid lead id");
      const org = getOrganization(areq);
      const lead = await storage.getLead(org.id, leadId);
      if (!lead) return Errors.notFound(res, "Lead");
      if (assertAssignedLeadWritable(areq, res, lead)) return;
      const { placeLeadCall } = await import("./services/clickToCall");
      const result = await placeLeadCall({ organizationId: org.id, leadId, userId: getUserId(areq) });
      if (!result.placed) return Errors.unprocessable(res, result.reason, { code: result.code, simulated: result.simulated === true });
      res.json(result);
    } catch (err) {
      return Errors.internal(res, err as Error);
    }
  });

  // POST /api/leads/:id/contact-event — Hank fix.
  // Tap-to-call/text was a raw `tel:`/`sms:` href, so MorningBrief's
  // "Nd since contact" chip, the stale-lead signal, and the lead-score
  // sort were all fed by a `lastContactedAt` that never moved when the
  // user touched the dialer chip. This endpoint is fired BEFORE the
  // tel: link opens so the data layer sees the call happen even if the
  // user never returns to the app.
  const contactEventSchema = z.object({
    channel: z.enum(["phone", "sms"]),
    method: z.enum(["tap", "manual"]).default("tap"),
    outcome: z
      .enum(["hot", "warm", "cold", "no_answer", "wrong_number"])
      .optional(),
  });
  api.post(
    "/api/leads/:id/contact-event",
    isAuthenticated,
    getOrCreateOrg,
    idempotencyMiddleware,
    async (req, res) => {
      try {
        const org = (req as AuthenticatedRequest).organization;
        const userId = req.user?.id ?? null;
        const leadId = Number(routeParam(req.params.id));
        if (!Number.isFinite(leadId)) {
          return Errors.badRequest(res, "Invalid lead id");
        }
        const existing = await storage.getLead(org.id, leadId);
        if (!existing) return Errors.notFound(res, "Lead");
        const parsed = contactEventSchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return Errors.badRequest(
            res,
            "Validation failed",
            parsed.error.issues.map((e) => ({
              field: e.path.join("."),
              message: e.message,
            })),
          );
        }
        const { channel, method, outcome } = parsed.data;
        // A call logged without signal arrives later; it is dated when it was made.
        const at = madeAt(req);
        const lastContactedAt = existing.lastContactedAt && existing.lastContactedAt > at ? existing.lastContactedAt : at;
        const performedBy = await teamMemberIdOf(org.id, userId);

        // 1) Bump lastContactedAt on the lead row. We do this even for
        //    outcome-only follow-ups (so the post-call "wrong number"
        //    tap still confirms the data point we already wrote in the
        //    no-outcome path).
        const updated = await storage.updateLead(
          leadId,
          { lastContactedAt } as any,
          org.id,
        );

        // 2) Append a leadActivities row. Type is the channel-specific
        //    attempt; when an outcome is provided we widen the type so
        //    the timeline shows "phone_outcome: hot" etc.
        const activityType = outcome
          ? `${channel}_outcome`
          : `${channel}_attempt`;
        await storage.createLeadActivity({
          leadId,
          organizationId: org.id,
          type: activityType,
          description: outcome
            ? `Tap-to-${channel === "phone" ? "call" : "text"} outcome: ${outcome}`
            : `Tap-to-${channel === "phone" ? "call" : "text"}`,
          metadata: {
            channel,
            method,
            source: "tap-to-call",
            outcome: outcome ?? null,
            at: at.toISOString(),
          },
          performedBy,
          createdAt: at,
        } as any);

        // 3) Stop-on-reply (gap slice 1). A logged outcome where a human on
        //    the lead's side engaged (hot/warm/cold — see
        //    RESPONSE_CALL_OUTCOMES; no_answer / wrong_number are NOT a
        //    response) also writes a RESPONSE_SOURCES row and pauses the
        //    lead's active drip enrollments. The `${channel}_outcome` row
        //    above is kept as-is: it is the timeline entry for every outcome.
        if (callOutcomeIsResponse(outcome)) {
          await storage.createLeadActivity({
            leadId,
            organizationId: org.id,
            type: `${channel}_response`,
            description: `Lead responded by ${channel === "phone" ? "phone" : "text"} (logged outcome: ${outcome})`,
            metadata: { channel, method, source: "tap-to-call", outcome, at: at.toISOString() },
            performedBy,
            createdAt: at,
          });
          await pauseSequencesOnResponse(org.id, leadId);
        }

        logger.info("Lead contact event logged", {
          leadId,
          orgId: org.id,
          channel,
          method,
          outcome: outcome ?? null,
        });

        res.json({
          ok: true,
          leadId,
          lastContactedAt: updated.lastContactedAt,
          channel,
          method,
          outcome: outcome ?? null,
        });
      } catch (err) {
        logger.warn("Contact event log failed", {
          leadId: routeParam(req.params.id),
          error: (err as Error)?.message,
        });
        return Errors.internal(res, err as Error);
      }
    },
  );

  api.get("/api/leads/:id/properties", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const leadId = Number(routeParam(req.params.id));
      
      const lead = await storage.getLead(org.id, leadId);
      if (!lead) {
        return Errors.notFound(res, "Lead");
      }

      // Every property this lead sells, read whole (DEFECT-0171): filtering
      // the newest 5000 properties returned [] for an older seller.
      const linkedProperties = await readPropertiesBySellerIds(org.id, [leadId]);

      res.json(linkedProperties);
    } catch (error) {
      logger.error("Get lead properties error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // ── Lead → deal (behind the Deals door; reached from the lead detail) ──────
  // The by-id read gate (assignedLeadScopeGate, chained from getOrCreateOrg)
  // already answers 404 to an assigned-only caller for a lead not assigned to
  // them; the in-handler checks below are the write rule and the permission.

  /** Can this lead become a deal, and is there already an open one for its parcel? */
  api.get("/api/leads/:id/deal-state", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = getOrganization(req as AuthenticatedRequest);
      const leadId = Number(routeParam(req.params.id));
      if (!Number.isSafeInteger(leadId) || leadId <= 0) return Errors.badRequest(res, "Invalid lead ID");
      const lead = await storage.getLead(org.id, leadId);
      if (!lead || lead.deletedAt) return Errors.notFound(res, "Lead");
      const { readLeadDealState } = await import("./services/leads/convertLeadToDeal");
      const { readiness, existingDeal } = await readLeadDealState(org.id, lead, db);
      res.json({
        ready: readiness.ready,
        reason: readiness.ready ? null : readiness.reason,
        missing: !readiness.ready && readiness.reason === "missing" ? readiness.missing : [],
        existingDealId: existingDeal?.id ?? null,
      });
    } catch (err) {
      return Errors.internal(res, err as Error);
    }
  });

  /**
   * Make this lead a deal: create or reuse the property for the lead's parcel,
   * then create or reuse the open deal on it — one transaction, idempotent.
   */
  api.post(
    "/api/leads/:id/convert-to-deal",
    isAuthenticated,
    getOrCreateOrg,
    requirePermission("canCreateDeals"),
    async (req, res) => {
      try {
        const areq = req as AuthenticatedRequest;
        const org = getOrganization(areq);
        const leadId = Number(routeParam(req.params.id));
        if (!Number.isSafeInteger(leadId) || leadId <= 0) return Errors.badRequest(res, "Invalid lead ID");

        const lead = await storage.getLead(org.id, leadId);
        if (!lead || lead.deletedAt) return Errors.notFound(res, "Lead");
        // A VA (or any assigned-only member) converts only leads assigned to them.
        if (assertAssignedLeadWritable(areq, res, lead)) return;

        // Read before the transaction: it runs on the pool, and the transaction
        // below already holds a connection for its whole body.
        const propertyLimit = await checkUsageLimit(org.id, "properties");
        const { convertLeadToDeal } = await import("./services/leads/convertLeadToDeal");
        const { describeLeadDealMissing } = await import("@shared/leads/leadToDeal");
        const result = await convertLeadToDeal({
          orgId: org.id,
          leadId,
          userId: areq.user?.id,
          mayCreateProperty: areq.permissionContext?.permissions.canCreateProperties === true,
          propertyLimit,
          ipAddress: req.ip || req.socket?.remoteAddress,
          userAgent: req.headers["user-agent"],
        });

        switch (result.kind) {
          case "not_found":
            return Errors.notFound(res, "Lead");
          case "not_ready": {
            if (result.readiness.reason === "not_seller") {
              return Errors.badRequest(res, "Only a seller lead becomes an acquisition deal. Nothing was created.", {
                code: "LEAD_NOT_SELLER",
              });
            }
            const missing = result.readiness.missing;
            return Errors.badRequest(res, `${describeLeadDealMissing(missing)} Nothing was created.`, {
              code: "LEAD_PARCEL_INCOMPLETE",
              missing,
            });
          }
          case "property_forbidden":
            return Errors.forbidden(res, "Your role can create deals but not properties, and this parcel is not a property yet.");
          case "plan_limit":
            return refusePlanLimit(res, result.usage);
          case "ok":
            break;
        }

        const { deal, property, createdDeal, createdProperty } = result;
        // Committed — the only place these announcements may fire.
        // The same post-commit effects POST /api/properties and POST /api/deals run.
        if (createdProperty) {
          const { emitPropertyCreated } = await import("./services/propertyEvents");
          emitPropertyCreated(org.id, property);
          try {
            const { recordActivationEventAsync } = await import("./services/activation");
            recordActivationEventAsync({
              orgId: org.id,
              userId: areq.user?.id,
              eventName: "first_property_added",
              eventValue: { propertyId: property.id },
            });
          } catch { /* non-fatal */ }
        }
        if (createdDeal) {
          const { publishDealLifecycle } = await import("./services/dealLifecycleEvents");
          const { emitDealCreated } = await import("./services/dealEvents");
          const { triggerDealEnrichmentAsync } = await import("./services/dealEnrichmentTrigger");
          publishDealLifecycle(deal.organizationId, null, deal);
          emitDealCreated(org.id, deal);
          triggerDealEnrichmentAsync(org.id, deal.id, deal.propertyId);
        }
        logger.info("Lead converted to deal", {
          orgId: org.id,
          leadId,
          dealId: deal.id,
          propertyId: property.id,
          createdDeal,
          createdProperty,
        });
        // 200 either way: `createdDeal` / `createdProperty` say what this call did.
        res.json({ deal, property, createdDeal, createdProperty });
      } catch (err) {
        return Errors.internal(res, err as Error);
      }
    },
  );

  // Timeline endpoints for communication history
  api.get("/api/leads/:id/timeline", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const leadId = Number(routeParam(req.params.id));
    const eventTypes = req.query.eventTypes ? (req.query.eventTypes as string).split(",") : undefined;
    const includeDealChanges = req.query.includeDealChanges !== "false";

    const viewer = await leadViewerForRequest(req);
    const events = await activityVisibleTo(org.id, viewer, await storage.getActivityEvents(org.id, "lead", leadId, eventTypes));

    // Also fetch related deal stage changes and campaign touches for a richer timeline
    if (includeDealChanges) {
      try {
        // W6.2 bug fix: this used to query deal events with entityId=leadId —
        // deal events are keyed by DEAL id, so the merge silently returned
        // nothing since it shipped. The real bridge is lead → properties
        // (sellerId) → deals (propertyId).
        const sellerProps = await db
          .select({ id: properties.id })
          .from(properties)
          .where(and(eq(properties.organizationId, org.id), eq(properties.sellerId, leadId)));
        const dealRows = sellerProps.length > 0
          ? await db
              .select({ id: deals.id })
              .from(deals)
              .where(and(eq(deals.organizationId, org.id), inArray(deals.propertyId, sellerProps.map((p) => p.id))))
          : [];
        const existingIds = new Set(events.map((e: any) => e.id));
        for (const d of dealRows) {
          const dealEvents = await activityVisibleTo(org.id, viewer, await storage.getActivityEvents(org.id, "deal", d.id, undefined));
          for (const de of dealEvents) {
            if (!existingIds.has((de as any).id)) {
              existingIds.add((de as any).id);
              events.push(de);
            }
          }
        }
        // Sort merged list by date descending
        events.sort((a: any, b: any) => {
          const dateA = new Date(a.eventDate || a.createdAt).getTime();
          const dateB = new Date(b.eventDate || b.createdAt).getTime();
          return dateB - dateA;
        });
      } catch {
        // If deal events fail, still return the lead events
      }
    }

    res.json(events);
  });

  api.get("/api/properties/:id/timeline", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const propertyId = Number(routeParam(req.params.id));
    const eventTypes = req.query.eventTypes ? (req.query.eventTypes as string).split(",") : undefined;
    const events = await activityVisibleTo(org.id, await leadViewerForRequest(req), await storage.getActivityEvents(org.id, "property", propertyId, eventTypes));
    res.json(events);
  });

  api.get("/api/deals/:id/timeline", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const dealId = Number(routeParam(req.params.id));
    const eventTypes = req.query.eventTypes ? (req.query.eventTypes as string).split(",") : undefined;
    const events = await activityVisibleTo(org.id, await leadViewerForRequest(req), await storage.getActivityEvents(org.id, "deal", dealId, eventTypes));
    res.json(events);
  });

  api.post("/api/leads/:id/score", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const leadId = Number(routeParam(req.params.id));
    
    const lead = await storage.getLead(org.id, leadId);
    if (!lead) {
      return Errors.notFound(res, "Lead");
    }

    const scoredLead = await leadNurturerService.scoreLead(lead);
    res.json({
      lead: scoredLead,
      score: scoredLead.score,
      scoreFactors: scoredLead.scoreFactors,
      nurturingStage: scoredLead.nurturingStage,
    });
  });

  // ============================================
  // BETTY-STYLE LEAD SCORING
  // ============================================
  
  api.post("/api/leads/:id/betty-score", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const leadId = Number(routeParam(req.params.id));
    const triggerSource = req.body.triggerSource || "manual";
    
    try {
      const result = await leadScoringService.scoreLead(leadId, org.id, triggerSource);
      res.json({
        success: true,
        score: result.score,
        normalizedScore: result.normalizedScore,
        recommendation: result.recommendation,
        factors: result.factors,
        scoredAt: result.scoredAt,
      });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  api.post("/api/leads/batch-score", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const { leadIds, triggerSource = "batch" } = req.body;
    
    if (!Array.isArray(leadIds) || leadIds.length === 0) {
      return Errors.badRequest(res, "leadIds array is required");
    }

    if (leadIds.length > 100) {
      return Errors.badRequest(res, "Maximum 100 leads per batch");
    }
    
    try {
      const results = await leadScoringService.batchScoreLeads(leadIds, org.id, triggerSource);
      res.json({
        success: true,
        scored: results.length,
        results: results.map(r => ({
          leadId: r.leadId,
          score: r.score,
          recommendation: r.recommendation,
        })),
      });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  api.get("/api/leads/:id/score-history", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const leadId = Number(routeParam(req.params.id));
    const limit = Math.min(Number(req.query.limit) || 10, 50);
    
    try {
      const history = await leadScoringService.getScoreHistory(org.id, leadId, limit);
      res.json(history);
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  api.get("/api/scoring/profiles", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    
    try {
      const profile = await leadScoringService.getOrCreateDefaultProfile(org.id);
      res.json([profile]);
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  api.get("/api/scoring/stats", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    
    try {
      const stats = await leadScoringService.getScoringStats(org.id);
      res.json(stats);
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  api.post("/api/leads/:id/conversion", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const leadId = Number(routeParam(req.params.id));
    const { conversionType, campaignId, campaignType, touchNumber, dealValue, profitMargin } = req.body;
    
    if (!conversionType) {
      return Errors.badRequest(res, "conversionType is required");
    }
    
    try {
      await leadScoringService.recordConversion(leadId, org.id, conversionType, {
        campaignId,
        campaignType,
        touchNumber,
        dealValue,
        profitMargin,
      });
      res.json({ success: true });
    } catch (error) {
      Errors.internal(res, error);
    }
  });

  // Owner-requested AI follow-up: a Pax turn, gated, counted and charged
  // exactly like chat (founder decisions 2026-10-12/17) — the same rate limit,
  // message cap and allowance wall, the call recorded as origin "customer" so
  // it counts toward the allowance, and the credit lane charged atomically
  // before the AI call and refunded if nothing is delivered.
  api.post(
    "/api/leads/:id/nurture",
    isAuthenticated,
    getOrCreateOrg,
    aiLimiter,
    usageLimitGate("ai_requests"),
    aiByokThresholdGate({ creditsFundTurn: true }),
    paxTurnScope(),
    async (req: AuthenticatedRequest, res: Response) => {
      let paxCharge: PaxTurnCharge | null = null;
      let paxMessage: PaxMessage | null = null;
      try {
        const org = getOrganization(req);
        const leadId = Number(routeParam(req.params.id));

        const lead = await storage.getLead(org.id, leadId);
        if (!lead) {
          return Errors.notFound(res, "Lead");
        }

        const paxLane = await paxTurnFunding(org.id, { gate: res.locals.aiTurnGate });

        // Counted against the plan's monthly message cap, like a chat turn,
        // and taken back if no follow-up reaches the owner. After the funding
        // decision, which reads the same count.
        const counted = await countPaxMessage(org.id, { isFounder: req.isFounder });
        if (!counted.ok) return refusePlanLimit(res, counted.usage);
        paxMessage = counted.message;

        const reservation = await reservePaxTurn(org.id, paxLane, {
          description: "AI lead follow-up",
          markTurn: true,
        });
        if (!reservation.ok) {
          await paxMessage.settle("no credits for the turn");
          return refusePaxCredits(res, {
            ...reservation.refusal,
            subscriptionTier: effectiveTierFor(org),
            byokAvailable: res.locals.aiTurnGate?.byokAvailable as boolean | undefined,
          });
        }
        paxCharge = reservation.charge;

        const followUp = await leadNurturerService.generateFollowUp(lead, { origin: "customer" });
        if (!followUp?.message?.trim()) {
          await paxMessage.settle("no follow-up generated");
          await settlePaxTurn(paxCharge, { delivered: false, reason: "no follow-up generated" });
          paxCharge = null;
          return Errors.internal(res, new Error("Failed to generate follow-up message"));
        }

        await settlePaxTurn(paxCharge, { delivered: true, metadata: { feature: "lead_nurturing", leadId } });
        const charged = paxCharge.fundedBy === "balance" ? 1 : 0;
        paxCharge = null;

        await storage.createLeadActivity({
          organizationId: org.id,
          leadId,
          type: "ai_followup_generated",
          description: `AI generated follow-up: ${followUp.subject}`,
          metadata: {
            subject: followUp.subject,
            messagePreview: followUp.message.substring(0, 100),
          },
        });

        paxMessage.received(followUp.message);
        await paxMessage.settle("no follow-up generated");
        res.json({
          subject: followUp.subject,
          message: followUp.message,
          // What this follow-up actually took from purchased credits.
          creditsUsed: charged,
        });
      } catch (err) {
        await paxMessage?.settle("lead follow-up failed");
        if (paxCharge) await settlePaxTurn(paxCharge, { delivered: false, reason: "lead follow-up failed" });
        Errors.internal(res, err);
      }
    },
  );


  api.post("/api/leads/import", isAuthenticated, getOrCreateOrg, requirePermission("canImportData"), upload.single("file"), validateCSV, async (req, res) => {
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
        return Errors.badRequest(res, `CSV file exceeds maximum of ${MAX_CSV_IMPORT_ROWS} rows. Your file has ${csvData.length} rows. Please split into smaller files.`);
      }
      
      // Pre-check usage limits before importing
      const usageCheck = await checkUsageLimit(org.id, "leads");
      if (usageCheck.limit !== null) {
        const wouldExceed = usageCheck.current + csvData.length > usageCheck.limit;
        if (wouldExceed) {
          return refusePlanLimit(res, usageCheck, { requested: csvData.length });
        }
      }
      
      const result = await importLeads(csvData, org.id);
      res.json(result);
    } catch (err) {
      // A file that is not a CSV is the caller's to fix: a 400 with fixed copy.
      // Anything else (a database fault inside importLeads) is a 500 whose
      // text stays in the log. It used to be a 400 echoing the driver error.
      if (err instanceof CsvInputError) {
        return Errors.badRequest(res, CSV_INPUT_REFUSAL_COPY[err.code], { reason: err.code });
      }
      logger.error("Lead import error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  
  api.post("/api/leads/import/preview", isAuthenticated, getOrCreateOrg, requirePermission("canImportData"), upload.single("file"), validateCSV, async (req, res) => {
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
      const expectedColumns = getExpectedColumns("leads");
      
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
      logger.error("Lead import preview error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  // CSV importer with column auto-mapping + APN dedupe (Hank fix).
  // Accepts pre-mapped rows from the client (the parsed + user-confirmed
  // header → field mapping happens in CsvImportSheet). Runs the insert
  // in a transactional batch and reports per-row outcomes so the user
  // can see exactly which rows were skipped (existing APN) vs invalid.
  const csvImportRowSchema = z.object({
    firstName: z.string().min(1).optional(),
    lastName: z.string().min(1).optional(),
    ownerName: z.string().optional(),
    address: z.string().optional(),
    city: z.string().optional(),
    state: z.string().optional(),
    county: z.string().optional(),
    zip: z.string().optional(),
    phone: z.string().optional(),
    email: z.string().optional(),
    apn: z.string().optional(),
    // The parcel's situs address — NOT where mail goes. address/city/state/zip
    // above are the owner's MAILING address (what direct mail is sent to).
    propertyAddress: z.string().optional(),
    propertyCity: z.string().optional(),
    propertyState: z.string().optional(),
    propertyZip: z.string().optional(),
    // A list's DNC column ("Y", "true", "1", "Federal DNC"). Import may set
    // do-not-contact; nothing on this path can grant consent.
    doNotContact: z.string().optional(),
    // Parcel facts as the list wrote them ("12.5 ac", "$45,000", "Y"); read
    // by shared/leads/parcelFacts.ts, which refuses what it cannot read.
    acreage: z.string().optional(),
    assessedValue: z.string().optional(),
    estimatedValue: z.string().optional(),
    taxDelinquent: z.string().optional(),
    taxDelinquentAmount: z.string().optional(),
    taxDelinquentYears: z.string().optional(),
  });
  const csvImportBodySchema = z.object({
    rows: z.array(csvImportRowSchema).min(1).max(CSV_IMPORT_MAX_ROWS_PER_REQUEST),
    // W5b: the reversible-import batch this request belongs to (POST
    // /api/lead-imports/batches). Must be this org's and not undone.
    importBatchId: z.number().int().positive().optional(),
  });
  api.post(
    "/api/leads/csv-import",
    isAuthenticated,
    getOrCreateOrg,
    requirePermission("canImportData"),
    requireScope("deal_write"),
    usageLimitGate("leads"),
    async (req, res) => {
      try {
        const org = (req as AuthenticatedRequest).organization;
        const bodyRows = (req.body ?? {}).rows;
        if (Array.isArray(bodyRows) && bodyRows.length > CSV_IMPORT_MAX_ROWS_PER_REQUEST) {
          // Say the limit and the way through, not "Validation failed".
          return Errors.badRequest(
            res,
            `This request has ${bodyRows.length.toLocaleString()} rows; one import request takes at most ${CSV_IMPORT_MAX_ROWS_PER_REQUEST} rows. ` +
              `The Smart CSV import sheet sends larger files in ${CSV_IMPORT_MAX_ROWS_PER_REQUEST}-row batches automatically; ` +
              `for very large lists, the Data import page (/api/import/leads) runs the file as a background job. Nothing was imported.`,
            { maxRowsPerRequest: CSV_IMPORT_MAX_ROWS_PER_REQUEST, maxRows: CSV_IMPORT_MAX_ROWS_PER_REQUEST, rows: bodyRows.length },
          );
        }
        const parsed = csvImportBodySchema.safeParse(req.body ?? {});
        if (!parsed.success) {
          return Errors.badRequest(
            res,
            "Validation failed",
            parsed.error.issues.map((e) => ({
              field: e.path.join("."),
              message: e.message,
            })),
          );
        }
        const { rows, importBatchId } = parsed.data;
        if (importBatchId !== undefined) {
          const { getOpenImportBatch } = await import("./services/leads/importBatches");
          const batch = await getOpenImportBatch(org.id, importBatchId);
          if (!batch) return Errors.notFound(res, "Import batch");
        }
        // W5a suppression hook — loaded once for the request, every row tested.
        const { loadOutreachSuppression } = await import("./services/leads/importSuppressionHook");
        const isSuppressed = await loadOutreachSuppression(org.id);
        const createdLeadIds: number[] = [];
        let skippedSuppressed = 0;

        // 1) Collect APNs for dedupe lookup.
        const incomingApns = Array.from(
          new Set(
            rows
              .map((r) => (r.apn ?? "").trim())
              .filter((a) => a.length > 0),
          ),
        );

        // 2) Existing-lead lookup. Org-scoped — different orgs may
        //    legitimately have the same APN as a lead.
        //
        //    KEYED ON (state, apn), NOT ON THE APN ALONE. An APN is unique
        //    within a COUNTY; keyed on the number by itself, parcel 12345 in
        //    Texas and parcel 12345 in Oklahoma are one lead and the second
        //    import is silently skipped as an existing duplicate. The APN list
        //    is still what narrows the query — that is a pre-filter, not the
        //    identity.
        //
        //    AND NOW ON COUNTY (DEFECT-0140): the importer maps and writes a
        //    county, and the rule lives in services/leads/parcelDedupe.ts.
        const existingApns = createParcelDedupeIndex();
        if (incomingApns.length > 0) {
          const existing = await db
            .select({ apn: leads.apn, state: leads.state, county: leads.county, ...IMPORT_BLOCK_COLUMNS })
            .from(leads)
            .where(
              and(
                eq(leads.organizationId, org.id),
                // Matched in the same form the index compares in: an existing
                // "abc-1" is the same parcel as an incoming "ABC-1".
                inArray(sql`upper(regexp_replace(trim(${leads.apn}), '\\s+', ' ', 'g'))`, incomingApns.map(apnMatchForm)),
              ),
            );
          for (const r of existing) {
            if ((r.apn ?? "").trim().length > 0 && existingLeadBlocksImport(r)) existingApns.add(r.state, r.county, r.apn ?? "");
          }
        }

        // 3) Within-file APN dedupe — keep first occurrence.
        const seenApnInFile = createParcelDedupeIndex();

        const errors: Array<{ row: number; message: string }> = [];
        let imported = 0;
        let skippedExisting = 0;
        let skippedInvalid = 0;
        let skippedDuplicateInFile = 0;

        for (let i = 0; i < rows.length; i++) {
          const row = rows[i];
          const apn = (row.apn ?? "").trim();

          // When the CSV only has an "Owner Name" column (common on county
          // lists), the one shared rule splits it — an entity or a single word
          // has no first name, rather than one invented from its own words.
          let firstName = row.firstName?.trim() ?? "";
          let lastName = row.lastName?.trim() ?? "";
          //
          // A WHOLE-name column alone ("SMITH JOHN & MARY" on a county roll,
          // "John Smith" from a broker) cannot say its word order, so it is
          // kept whole as the owner's name and nothing is put in the first-name
          // slot: a greeting then uses the whole name, never the surname.
          if ((!firstName || !lastName) && row.ownerName?.trim()) {
            if (!firstName && !lastName) ({ firstName, lastName } = ownerNameFromSingleColumn(row.ownerName));
            else if (!lastName) lastName = splitOwnerName(row.ownerName).lastName;
          }

          if (!lastName) {
            skippedInvalid++;
            errors.push({
              row: i + 1,
              message: "Missing an owner name: needs lastName or ownerName.",
            });
            continue;
          }

          if (apn) {
            // Both sides of both comparisons go through the same key builder,
            // so a case or spacing difference cannot make one row two — and,
            // more importantly, the same APN in two STATES is no longer one.
            if (existingApns.has(row.state, row.county, apn)) {
              skippedExisting++;
              continue;
            }
            if (seenApnInFile.has(row.state, row.county, apn)) {
              skippedDuplicateInFile++;
              continue;
            }
            seenApnInFile.add(row.state, row.county, apn);
          }

          // Suppression (W5a hook): an owner who asked not to be contacted
          // is not re-created by importing a list that still carries them.
          const suppression = isSuppressed({
            phone: row.phone,
            email: row.email,
            address: row.address,
            zip: row.zip,
          });
          if (suppression.suppressed) {
            skippedSuppressed++;
            continue;
          }

          try {
            // `.returning()` (added Wave B) — we need the persisted row to
            // emit lead.created with a real entity id. Without it the
            // workflow event would have nothing to point at.
            // Platform-wide owner opt-out (W5a): a matching row is imported
            // (it is the org's list) but arrives do-not-contact.
            const { rows: [csvRow] } = await stampOwnerSuppression([{
              organizationId: org.id,
              type: "seller",
              firstName,
              lastName,
              email: row.email?.trim() || null,
              phone: row.phone?.trim() || null,
              // Mailing address — the block direct mail is addressed to.
              address: row.address?.trim() || null,
              city: row.city?.trim() || null,
              state: row.state?.trim() || null,
              county: row.county?.trim() || null,
              zip: row.zip?.trim() ? restoreZip(row.zip) : null,
              // The parcel's situs, kept apart from the mailing block.
              propertyAddress: composePropertyAddress({ ...row, propertyZip: row.propertyZip ? restoreZip(row.propertyZip) : row.propertyZip }),
              apn: apn || null,
              // Acreage, assessed vs estimated value, tax-delinquent status.
              ...leadParcelFactsFromRow(row),
              source: "csv_import",
              status: "new",
              // Only ever true from a list flag; never consent.
              ...(parseDncFlag(row.doNotContact) ? { doNotContact: true, optOutDate: clock.now(), optOutReason: "import_dnc_flag" } : {}),
            }] as Array<typeof leads.$inferInsert>);
            const [insertedLead] = await db.insert(leads).values(csvRow).returning();
            imported++;
            createdLeadIds.push(insertedLead.id);
            // One event per imported lead. See the volume note on
            // importLeads() in services/importExport.ts — the engine queues
            // these and drains them serially off the request path.
            emitLeadCreated(org.id, insertedLead);
          } catch (insertErr) {
            skippedInvalid++;
            // The driver's own text names the statement, the column list and
            // the parameters: it stays in the log. The row gets the field and
            // the fix, through the same mapping every other import path uses.
            logger.warn("CSV lead import row could not be saved", {
              organizationId: org.id,
              row: i + 1,
              error: insertErr instanceof Error ? insertErr.message : String(insertErr),
            });
            errors.push({
              row: i + 1,
              message: importRowError(insertErr),
            });
          }
        }

        if (importBatchId !== undefined) {
          const { recordImportIntoBatch } = await import("./services/leads/importBatches");
          await recordImportIntoBatch(org.id, importBatchId, {
            leadIds: createdLeadIds,
            imported,
            skipped: skippedExisting + skippedInvalid + skippedDuplicateInFile,
            suppressed: skippedSuppressed,
          });
        }

        logger.info("CSV import completed", {
          orgId: org.id,
          total: rows.length,
          imported,
          skippedExisting,
          skippedInvalid,
          skippedDuplicateInFile,
          skippedSuppressed,
        });

        res.json({
          imported,
          skippedExisting,
          skippedInvalid,
          skippedDuplicateInFile,
          skippedSuppressed,
          importBatchId: importBatchId ?? null,
          errors: errors.slice(0, 50), // cap to keep payload bounded
        });
      } catch (err) {
        logger.error(
          "CSV import failed",
          err instanceof Error ? err : undefined,
        );
        Errors.internal(res, err as Error);
      }
    },
  );

  // A row from the tax-delinquent importer (client/src/components/
  // tax-delinquent-importer.tsx) → the lead's parcel-fact columns. The list
  // was imported AS a tax-delinquent list, so a row whose own columns say
  // nothing about delinquency is still delinquent by the customer's
  // declaration; an explicit "N" / "Current" in a delinquent column stays
  // false.
  function taxDelinquentListFacts(row: Record<string, unknown>) {
    const facts = leadParcelFactsFromRow({
      acreage: row.acreage,
      assessedValue: row.assessed_value,
      estimatedValue: row.market_value,
      taxDelinquent: row.delinquent,
      taxDelinquentAmount: row.taxes_owed,
      taxDelinquentYears: row.years_delinquent,
    });
    return { ...facts, taxDelinquent: facts.taxDelinquent ?? true };
  }

  // The same row's two places. `address / city / state / zip` is the OWNER'S
  // MAILING block, which is what mail is sent to; the parcel goes to
  // `propertyAddress` (the address rule in shared/leads/csvImportMapping.ts).
  //
  // A row with only a property address gets NO mailing address. These parcels
  // are mostly vacant land with an absentee owner, so filing the parcel as the
  // mailing address would post a letter to an empty lot. The lead is still
  // imported, is left out of mail until an owner address is added, and the
  // result screen says how many there are.
  //
  // `state` stays the parcel's when the list gives no mailing city, state or
  // ZIP (every reader of the column got that before). Once it gives any of
  // them the parcel's state may not complete the block: an owner in Dallas is
  // not in TN because the land is.
  function taxDelinquentListPlaces(row: Record<string, unknown>) {
    const cell = (v: unknown): string => String(v ?? "").trim();
    const cityStateZip = (v: string) => mapCsvRow(["c"], [v], { c: "mailingCityStateZip" });
    let address = cell(row.mailing_address);
    const joined = cityStateZip(cell(row.mailing_city_state_zip));
    let city = cell(row.mailing_city) || (joined.city ?? "");
    let mailingState = cell(row.mailing_state) || (joined.state ?? "");
    let zip = restoreZip(cell(row.mailing_zip) || (joined.zip ?? ""));
    if (address && !city && !mailingState && !zip) {
      // "44 Oak St, Dallas TX 75201" in one cell. Split only where a comma
      // separates street from city; otherwise it is kept whole, not guessed at.
      const whole = cityStateZip(address);
      const comma = (whole.city ?? "").lastIndexOf(",");
      if (comma > 0) {
        address = whole.city.slice(0, comma).trim();
        city = whole.city.slice(comma + 1).trim();
        mailingState = whole.state;
        zip = whole.zip;
      }
    }
    const property = cell(row.property_address);
    const propertyState = stateAtEndOfAddress(property);
    const parcelState = propertyState ?? stateCodeOf(cell(row.state)) ?? (cell(row.state) || null);
    mailingState = stateCodeOf(mailingState) ?? mailingState;
    const state = mailingState || (city || zip ? null : parcelState);
    return {
      parcelState,
      // Where the land is, kept in the notes because no column holds it. Not
      // needed only when `state` below is itself the parcel's, as written.
      stateNote: stateCodeOf(parcelState) ? propertyStateNote(parcelState) : state && state !== parcelState ? propertyStateNote(null) : "",
      block: {
        address: address || null,
        city: city || null,
        state,
        zip: zip || null,
        propertyAddress: propertyState
          ? property // already a whole address
          : composePropertyAddress({
              propertyAddress: property,
              propertyCity: cell(row.property_city),
              propertyState: parcelState,
              propertyZip: restoreZip(cell(row.property_zip)),
            }),
      },
    };
  }

  // Tax Delinquent List Import (Phase 2.5)
  api.post("/api/leads/import/tax-delinquent", isAuthenticated, getOrCreateOrg, requirePermission("canImportData"), async (req, res) => {
    try {
      const org = req.organization;
      const { mappedData, columnMapping } = req.body;

      if (!mappedData || !Array.isArray(mappedData)) {
        return Errors.badRequest(res, "No mapped data provided");
      }

      if (mappedData.length === 0) {
        return Errors.badRequest(res, "No records to import");
      }

      if (mappedData.length > MAX_CSV_IMPORT_ROWS) {
        return Errors.badRequest(res, `Import exceeds maximum of ${MAX_CSV_IMPORT_ROWS} rows. Please split into smaller batches.`);
      }

      // Check usage limits
      const usageCheck = await checkUsageLimit(org.id, "leads");
      if (usageCheck.limit !== null) {
        const wouldExceed = usageCheck.current + mappedData.length > usageCheck.limit;
        if (wouldExceed) {
          return refusePlanLimit(res, usageCheck, { requested: mappedData.length });
        }
      }

      const results = { successCount: 0, errorCount: 0, duplicatesSkipped: 0, blanksFilled: 0, suppressedSkipped: 0, withoutMailingAddress: 0, errors: [] as any[] };

      // Parcel identity (DEFECT-0153). This path wrote the parcel id and the
      // county only into notes and tags, and deduped nothing: re-importing a
      // county list duplicated every row, and these leads were invisible to
      // every parcel-keyed dedupe and to the parcel-change detector. The APN
      // and county now land on the lead, and a parcel already present — in
      // the org or earlier in this file — adds no lead. One already in the org
      // has its blanks filled from the row (services/leads/fillBlanks.ts).
      const incomingApns = Array.from(new Set(
        mappedData.map((r: { parcel_id?: unknown }) => String(r?.parcel_id ?? "").trim()).filter((a: string) => a.length > 0),
      ));
      const existingParcels = createParcelDedupeIndex();
      if (incomingApns.length > 0) {
        const existing = await db
          .select({ id: leads.id, apn: leads.apn, state: leads.state, county: leads.county, propertyAddress: leads.propertyAddress, notes: leads.notes, ...IMPORT_BLOCK_COLUMNS })
          .from(leads)
          .where(and(
            eq(leads.organizationId, org.id),
            inArray(sql`upper(regexp_replace(trim(${leads.apn}), '\\s+', ' ', 'g'))`, incomingApns.map(apnMatchForm)),
          ));
        // The PARCEL's state on both sides: `leads.state` is the owner's mailing
        // state, and an owner who moved is still the owner of the same parcel.
        for (const r of existing) if ((r.apn ?? "").trim() && existingLeadBlocksImport(r)) existingParcels.add(parcelStateOfLead(r) ?? r.state, r.county, r.apn ?? "", r.id);
      }
      const seenParcels = createParcelDedupeIndex();

      // Build all lead data upfront, collecting any parse errors per row
      const validLeads: { index: number; data: any }[] = [];
      const alreadyLeads = new Map<number, ListedLead & { county?: string | null; apn?: string | null }>();
      for (let i = 0; i < mappedData.length; i++) {
        try {
          const row = mappedData[i];
          const apn = String(row.parcel_id ?? "").trim();
          const { parcelState, stateNote, block } = taxDelinquentListPlaces(row);
          // One owner column, so the one shared rule: "SMITH JOHN" is not a
          // person called Smith (shared/parcel/ownerName.ts).
          let firstName = "Unknown";
          let lastName = "Owner";
          if (String(row.owner_name ?? "").trim()) {
            ({ firstName, lastName } = ownerNameFromSingleColumn(String(row.owner_name)));
          }

          const data = {
            organizationId: org.id,
            type: "seller" as const,
            firstName,
            lastName,
            ...block,
            apn: apn || null,
            county: typeof row.county === "string" && row.county.trim() ? row.county.trim() : null,
            // The parcel facts, on the lead's own columns — they used to be
            // written only into the notes text, where nothing can price,
            // filter or sort on them.
            ...taxDelinquentListFacts(row),
            source: "tax_delinquent",
            status: "new" as const,
            notes: [
              row.parcel_id ? `Parcel ID: ${row.parcel_id}` : "",
              row.assessed_value ? `Assessed Value: $${row.assessed_value}` : "",
              row.taxes_owed ? `Taxes Owed: $${row.taxes_owed}` : "",
              row.tax_year ? `Tax Year: ${row.tax_year}` : "",
              row.county ? `County: ${row.county}` : "",
              stateNote,
            ].filter(Boolean).join("\n"),
            tags: ["tax_delinquent", row.county || "unknown"].filter(Boolean) as string[],
          };
          if (apn) {
            const dedupeState = parcelState ?? block.state;
            if (seenParcels.has(dedupeState, row.county, apn) || existingParcels.has(dedupeState, row.county, apn)) {
              results.duplicatesSkipped++;
              // Two leads on one parcel: whose blanks these are is not known.
              const [leadId, another] = seenParcels.has(dedupeState, row.county, apn) ? [] : existingParcels.leadsAt(dedupeState, row.county, apn);
              if (leadId !== undefined && another === undefined) alreadyLeads.set(leadId, data);
              seenParcels.add(dedupeState, row.county, apn);
              continue;
            }
            seenParcels.add(dedupeState, row.county, apn);
          }
          validLeads.push({ index: i, data });
        } catch (err) {
          results.errorCount++;
          results.errors.push({
            row: i + 1,
            // Field-level text only: a driver error's SQL never reaches the
            // caller (G11 §P6, importRowError).
            error: importRowError(err),
          });
        }
      }

      // W5a suppression hook: an owner who asked not to be contacted is not
      // re-created by importing a list that still carries them.
      const { loadOutreachSuppression } = await import("./services/leads/importSuppressionHook");
      const isSuppressed = await loadOutreachSuppression(org.id);
      for (let i = validLeads.length - 1; i >= 0; i--) {
        const d = validLeads[i].data;
        if (isSuppressed({ address: d.address, zip: d.zip, apn: d.apn, state: d.state, county: d.county }).suppressed) {
          validLeads.splice(i, 1);
          results.suppressedSkipped++;
        }
      }
      for (const [leadId, d] of alreadyLeads) {
        if (isSuppressed({ address: d.address, zip: d.zip, apn: d.apn, state: d.state, county: d.county }).suppressed) alreadyLeads.delete(leadId);
      }
      results.blanksFilled = await fillBlankLeadFields(org.id, alreadyLeads);

      const { hasCompleteMailingAddress } = await import("./services/tcpaCompliance");

      // Batch insert in chunks of 100 to avoid oversized queries
      const BATCH_SIZE = 100;
      for (let i = 0; i < validLeads.length; i += BATCH_SIZE) {
        const chunk = validLeads.slice(i, i + BATCH_SIZE);
        try {
          const created = await storage.createLeadsBatch(chunk.map(c => c.data));
          results.successCount += created.length;
          results.withoutMailingAddress += created.filter((l) => !hasCompleteMailingAddress(l)).length;
          // Wave B — one lead.created per imported row (no batch event exists
          // in the engine's contract; see the volume note on importLeads()).
          for (const lead of created) emitLeadCreated(org.id, lead);
        } catch (err) {
          // If batch fails, fall back to individual inserts for this chunk
          for (const item of chunk) {
            try {
              const single = await storage.createLead(item.data);
              results.successCount++;
              if (!hasCompleteMailingAddress(single)) results.withoutMailingAddress++;
              emitLeadCreated(org.id, single);
            } catch (innerErr) {
              results.errorCount++;
              results.errors.push({
                row: item.index + 1,
                error: importRowError(innerErr),
              });
            }
          }
        }
      }

      res.json({
        totalRows: mappedData.length,
        ...results,
      });
    } catch (err) {
      // Nothing in this handler throws a caller-fixable refusal (the input
      // checks above return their own 400s): what reaches here is a database
      // fault, a 500 whose text stays in the log.
      logger.error("Tax delinquent import error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  // ============================================
  // SKIP TRACES (Phase 2.4)
  // ============================================

  // tenant_pii_read: skip-trace RESULTS are the PII the scope names —
  // phone numbers, email addresses and address history for a real person.
  // The WRITE three routes below was gated `tenant_pii_write`; these reads
  // were not, and reads are what exfiltrate. `tenant_pii_read` is denied to
  // member, va and viewer.
  // D2e: every released result is a purpose-ledger row (skip_trace_result_read,
  // the purpose declared when the trace ran); a trace with no recorded purpose
  // has its results withheld; a failed ledger write refuses the read.
  api.get("/api/skip-traces", isAuthenticated, getOrCreateOrg, requireScope("tenant_pii_read"), async (req: AuthenticatedRequest, res: Response) => {
    try {
      const org = getOrganization(req);
      const traces = await storage.getSkipTraces(org.id);
      res.json(await releaseSkipTraceResults(org.id, getUserId(req), traces));
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.get("/api/skip-traces/:id", isAuthenticated, getOrCreateOrg, requireScope("tenant_pii_read"), async (req: AuthenticatedRequest, res: Response) => {
    try {
      const org = getOrganization(req);
      const trace = await storage.getSkipTrace(org.id, Number(routeParam(req.params.id)));
      if (!trace) return Errors.notFound(res, "Skip trace");
      const [released] = await releaseSkipTraceResults(org.id, getUserId(req), [trace]);
      res.json(released);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.get("/api/skip-traces/lead/:leadId", isAuthenticated, getOrCreateOrg, requireScope("tenant_pii_read"), async (req: AuthenticatedRequest, res: Response) => {
    try {
      const org = getOrganization(req);
      const trace = await storage.getSkipTraceByLead(org.id, Number(routeParam(req.params.leadId)));
      if (!trace) return res.json(null);
      const [released] = await releaseSkipTraceResults(org.id, getUserId(req), [trace]);
      res.json(released);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.post("/api/skip-traces", isAuthenticated, getOrCreateOrg, requireScope("tenant_pii_write"), async (req: AuthenticatedRequest, res: Response) => {
    try {
      const org = getOrganization(req);
      const userId = getUserId(req);
      const { leadId, inputData, purposeOfUse, justification } = req.body;

      if (!leadId) {
        return Errors.badRequest(res, "Lead ID is required");
      }

      // FW-WYNNE-1 (push-forward 2026-05-08): permissible-purpose gate.
      // Wynne-Ohaegbu §1: skip-trace is FCRA-adjacent; permissible purposes are
      // §1681b(a)(2) (written_consent) or §1681b(a)(3) (collection, legitimate_business_need, account_review).
      // Operator must claim purpose + justification at query time AND have
      // a current annual FCRA attestation. Persist both for class-action
      // defense audit trail.
      const { assertSkipTracePermitted, respondFcraRefusal } =
        await import("./services/fcraAttestation");
      let attestationVersion: string;
      try {
        const result = await assertSkipTracePermitted({
          organizationId: org.id,
          userId,
          purposeOfUse,
          justification,
        });
        attestationVersion = result.attestationVersion;
      } catch (err) {
        // Shared mapping with routes-skip-tracing.ts — see respondFcraRefusal.
        if (respondFcraRefusal(res, err)) return;
        throw err;
      }

      // Check if lead exists
      const lead = await storage.getLead(org.id, leadId);
      if (!lead) {
        return Errors.notFound(res, "Lead");
      }

      // Truth-immutable: skip-trace MUST resolve through a real provider.
      // If no skip-trace provider is configured, return an honest
      // "unavailable" state and record NO cost — never fabricate PII.
      // BYOK-aware: an org's own BatchSkipTracing key counts, exactly as it
      // does inside skipTracingService.trace().
      if (!(await skipTracingService.isConfiguredForOrg(org.id))) {
        logger.warn("Skip trace requested but no provider configured", {
          source: "routes-leads",
          metadata: { organizationId: org.id, leadId },
        });
        return res.json({
          status: "unavailable",
          message: "No skip-trace provider configured",
        });
      }

      // Create pending skip trace. Cost is left null until the real
      // provider returns — we never pre-charge for a result we don't have.
      const skipTrace = await storage.createSkipTrace({
        organizationId: org.id,
        leadId,
        inputData: inputData || {
          name: `${lead.firstName} ${lead.lastName}`,
          address: lead.address || "",
        },
        status: "processing",
        costCents: null,
        requestedAt: clock.now(),
        purposeOfUse,
        justification,
        attestingUserId: userId,
        attestationVersion,
      });

      // Route through the real skip-tracing service (BatchSkipTracing /
      // REISkip via the registry). The service owns provider selection and
      // cross-customer caching, and records AcreOS's provider cost (opex) —
      // it does NOT debit the customer. That is done here: ONE skip-trace
      // credit and this lookup's purpose-ledger row commit in one transaction
      // (D2e Option B). Before 2026-10-25 this door made the paid vendor call
      // with no customer debit at all. No debit + row, no lookup.
      const traceKey = `skip:traces:${org.id}:${leadId}:${skipTrace.id}`;
      let funding: SkipTraceFunding;
      try {
        funding = await fundSkipTraceLookups({
          organizationId: org.id,
          isFounder: req.isFounder,
          externalEventId: traceKey,
          notes: `Skip trace lead ${leadId}`,
          entries: [{ actorUserId: userId, purposeCode: purposeOfUse, justification, attestationVersion, leadId, skipTraceId: skipTrace.id }],
        });
      } catch (err) {
        logger.warn("Skip trace refused: debit + purpose ledger transaction failed", { metadata: { organizationId: org.id, leadId, error: err instanceof Error ? err.message : String(err) } });
        const refused = await storage.updateSkipTrace(skipTrace.id, { status: "failed", costCents: 0, completedAt: clock.now() }, org.id);
        return res.json(refused);
      }
      if (funding.status === "refused") {
        await storage.updateSkipTrace(skipTrace.id, { status: "failed", costCents: 0, completedAt: clock.now() }, org.id);
        return Errors.limitExceeded(res, poolRefusalDetails("skip_trace", funding.debit));
      }
      const traceDebit = funding.debit;
      const purpose = funding.receipts[0];
      const refundTrace = async (reason: string) => {
        if (traceDebit.debitedCents > 0) {
          await refundPoolDebit({ organizationId: org.id, originalEventId: traceKey, amountCents: traceDebit.debitedCents, reason });
        }
      };

      try {
        const trace = await skipTracingService.trace(
          {
            firstName: lead.firstName,
            lastName: lead.lastName,
            address: lead.address ?? undefined,
            city: lead.city ?? undefined,
            state: lead.state ?? undefined,
            zip: lead.zip ?? undefined,
          },
          org.id,
          purpose,
        );

        if (!trace.success) {
          // The customer got nothing: the credit goes back.
          await refundTrace("Skip trace lookup failed (no provider result)");
          const updated = await storage.updateSkipTrace(skipTrace.id, {
            status: "no_results",
            provider: trace.source === "none" ? null : trace.source,
            completedAt: clock.now(),
          }, org.id);
          return res.json(updated);
        }

        // Map the provider's real contacts into the stored shape. The helper
        // NEVER mints verified:true — providers return a confidence score, not
        // a source-asserted verification.
        const { results, hasAny } = mapSkipTraceResults(trace);

        const updated = await storage.updateSkipTrace(skipTrace.id, {
          status: hasAny ? "completed" : "no_results",
          provider: trace.source,
          // What the customer was actually charged for this lookup (0 for
          // founder / BYOK) — the same rule as POST /api/skip-tracing/trace.
          costCents: traceDebit.debitedCents,
          results,
          completedAt: clock.now(),
        }, org.id);
        return res.json(updated);
      } catch (err) {
        logger.error("Skip trace lookup failed", err instanceof Error ? err : undefined);
        await refundTrace("Skip trace lookup failed");
        const failed = await storage.updateSkipTrace(skipTrace.id, {
          status: "failed",
          costCents: 0,
          completedAt: clock.now(),
        }, org.id);
        return res.json(failed);
      }
    } catch (err) {
      logger.error("Skip trace error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });
  

}
