import type { Express } from "express";
import { DealCreationRefusedError, DealTransitionRefusedError } from "./storage/dealRepo";
import { ForeignReferenceError } from "./storage/ownedReferences";
import { paxTurnScope } from "./services/paxTurnContext";
import { omitProtectedFields, omitServerOwnedFields } from "./utils/updatePayload";
import { fraudGateRefusal, sealWireAttestation, stampWireConfirmation, withdrawWireConfirmation } from "./services/closingEvidence";
import { storage } from "./storage";
import { z } from "zod";
import { DEAL_STATUS_TRANSITIONS as SHARED_DEAL_TRANSITIONS, validateDealTransition } from "@shared/lifecycle/pipeline-status";
import { insertDealSchema } from "@shared/schema";
import type { DueDiligenceChecklistItem, InsertDeal } from "@shared/schema";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { leadScoringService } from "./services/leadScoring";
import { propertyEnrichmentService } from "./services/propertyEnrichment";
import { triggerDealEnrichmentAsync } from "./services/dealEnrichmentTrigger";
import { checkUsageLimit } from "./services/usageLimits";
import { refusePlanLimit } from "./middleware/usageLimitGate";
import { refusePaxCredits } from "./utils/firstRunRefusals";
import { db, withTransaction } from "./db";
import { outcomeTelemetry, dueDiligenceItems, deals, contractAssignments, CONTRACT_ASSIGNMENT_STATUSES, generatedDocuments } from "@shared/schema";
import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import {
  STAGE_BENCHMARK_DAYS,
  DEFAULT_STAGE_BENCHMARK_DAYS,
  foldDealAggregates,
  type DealAggregateRow,
} from "./services/dealAggregates";
import { checkUsury } from "./services/usury";
import { logger } from "./utils/logger";
import { Errors } from "./utils/errors";
// A declared permission that nothing enforces is not a permission.
import { requirePermission } from "./utils/permissions";
import { type AuthenticatedRequest, getOrganization, getOrganizationId } from "./types/request";
import {
  getAllHandoffs,
  getHandoffsForDeal,
  initiateHandoff,
  updateHandoffChecklist,
  completeHandoff,
} from "./services/dealHandoffService";
// Wave B "Wire the engine": deal automations never ran because nothing emitted
// deal.created / deal.stage_changed. Both emitters are fire-and-forget and
// no-op unless the status genuinely changed — see services/dealEvents.ts.
import { emitDealCreated, emitDealStageChanged } from "./services/dealEvents";
// The deal-created perception event. createDeal suppresses its own publish for
// transactional callers (a deal that may still roll back must not be announced),
// so the route issues it once the transaction has committed.
import { publishDealLifecycle } from "./services/dealLifecycleEvents";
// Audit Wave 1 (residential_wholesaler beta→core): the wholesaler contract and
// assignment templates never ran because nothing emitted deal.contract_signed /
// deal.assignment_pending. Both emitters are fire-and-forget and no-op unless the
// status genuinely transitions — see services/wholesaleEvents.ts.
import { emitContractSigned, emitAssignmentPending, type ContractSignedEvidence } from "./services/wholesaleEvents";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";
import { isAssignableLeadMember } from "./utils/orgScope";

/**
 * agent_investor item 3 — the assignment/book validation the generic deal
 * write paths never had. `deals.assigned_to` stores a `team_members.id` (the
 * close seam passes it to recordDealCommission as the teamMemberId), so the
 * lead routes' canonical check applies verbatim: a non-null assignee must be
 * an ACTIVE team member of THIS org — a member of another org, an inactive
 * member, or a non-member is refused in plain words. `dealBook` must be one
 * of the two tags the close seam and forecast understand ('client' |
 * 'own_investment') or null (legacy/client); any other string would silently
 * behave as a client deal at close, so it is refused rather than stored.
 * Returns the refusal message, or null when the fields may be written.
 */
async function dealAssignmentRefusal(
  assignedTo: unknown,
  dealBook: unknown,
  organizationId: number,
): Promise<string | null> {
  if (assignedTo !== undefined && !(await isAssignableLeadMember(assignedTo, organizationId))) {
    return "assignedTo must be the id of an active team member of this organization";
  }
  if (dealBook !== undefined && dealBook !== null && dealBook !== "client" && dealBook !== "own_investment") {
    return "dealBook must be 'client', 'own_investment', or null — it tags whether this is a client deal or your own-book deal";
  }
  return null;
}

/**
 * AI-DEF-1 — the ONE deal-close commission seam, shared by every close path.
 *
 * Before this helper, `recordDealCommission` was called only from the
 * PUT /api/deals/:id handler, so closing a deal the way operators actually
 * close it — dragging it to Closed on the Kanban board (PATCH
 * /api/deals/:id/stage) or swiping it forward (POST
 * /api/deals/:id/advance-stage) — recorded NO commission, silently (walked
 * live: deal 59 stage-closed → zero records; the identical deal 60
 * PUT-closed → gross 960000¢ / franchise 57600¢ / agent net 582180¢).
 *
 * Every gate of the original PUT seam is preserved:
 *   - only on a genuine transition INTO "closed" (previous status not
 *     already "closed") — together with recordDealCommission's
 *     replace-any-existing-record-for-the-deal behaviour, a deal can never
 *     be double-recorded even if two close paths fire;
 *   - the deal has an assigned agent (`assignedTo != null`);
 *   - the deal is not the agent's own book (`dealBook !== "own_investment"`
 *     — an own-book close is the agent's own P&L, never a brokerage
 *     commission; NULL book = client, what a deal always was);
 *   - the org has EXPLICITLY saved a commission tier config
 *     (`hasCommissionConfig`) — with no config we skip silently, because
 *     recording against a default would fabricate a commission the
 *     operator never set up;
 *   - a positive, finite accepted amount to price off.
 * Fire-and-forget with warn-on-failure, consistent with the other
 * close-seam side effects: a commission failure must NEVER fail the close.
 */
function maybeRecordDealCommissionOnClose(
  org: { id: number },
  previousStatus: string | null | undefined,
  deal: {
    id: number;
    status?: string | null;
    assignedTo?: number | null;
    dealBook?: string | null;
    acceptedAmount?: unknown;
  } | null | undefined,
): void {
  if (!deal) return;
  if (deal.status !== "closed" || previousStatus === "closed") return;
  if (deal.assignedTo == null) return;
  const saleAmount = deal.acceptedAmount ? parseFloat(String(deal.acceptedAmount)) : 0;
  if (!Number.isFinite(saleAmount) || saleAmount <= 0) return;
  void (async () => {
    try {
      const { hasCommissionConfig, recordDealCommission } = await import("./services/commissionService");
      // STAGE 1 (migration 0226) — client vs own book: an 'own_investment'
      // deal is the agent's OWN P&L, never a brokerage commission. Skip it
      // the same way we skip an unconfigured org — recording a commission
      // on the operator's own buy/sell would fabricate a number with no
      // client behind it.
      if (deal.dealBook === "own_investment") return;
      if (!(await hasCommissionConfig(org.id))) return; // no config → skip, never fabricate
      await recordDealCommission(
        org.id,
        deal.assignedTo!,
        deal.id,
        Math.round(saleAmount * 100),
      );
    } catch (err) {
      logger.warn("[deal-close] commission auto-record failed", {
        dealId: deal.id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  })();
}

/**
 * The evidence that a deal's purchase agreement was signed: a signed document
 * on the deal (a provider-completed e-sign receipt), else the operator's
 * explicit attestation on this request, else none (quality directive
 * 2026-09-29 — the stage alone is not evidence).
 */
async function contractSignedEvidence(
  orgId: number,
  dealId: number,
  attestedBy: string | null,
): Promise<ContractSignedEvidence | null> {
  const [doc] = await db
    .select({ id: generatedDocuments.id, signedAt: generatedDocuments.signedAt })
    .from(generatedDocuments)
    .where(
      and(
        eq(generatedDocuments.organizationId, orgId),
        eq(generatedDocuments.dealId, dealId),
        // A document is evidence of a signature when it carries one. "final"
        // means finalized for sending, not signed, and admitted every
        // generated-but-unsigned contract (audit of e3debe0).
        or(isNotNull(generatedDocuments.signedAt), eq(generatedDocuments.status, "signed")),
      ),
    )
    // The most recent signature first; Postgres sorts NULL first under a bare
    // DESC, which put an undated "signed" row ahead of a dated one.
    .orderBy(sql`${generatedDocuments.signedAt} desc nulls last`)
    .limit(1);
  if (doc) return { kind: "signed_document", documentId: doc.id, signedAt: doc.signedAt ?? null };
  if (attestedBy) return { kind: "operator_attested", attestedBy };
  return null;
}

// F-D39: small helper used by the due-diligence-item routes below to resolve
// `(itemId, orgId) → item` only when the item's parent property belongs to
// the caller's org. Without this gate, callers were mutating/deleting items
// across tenants by guessing the numeric id.
async function getDueDiligenceItemOrgScoped(itemId: number, orgId: number) {
  const [item] = await db.select().from(dueDiligenceItems).where(eq(dueDiligenceItems.id, itemId));
  if (!item || item.propertyId == null) return null;
  const property = await storage.getProperty(orgId, item.propertyId);
  return property ? item : null;
}

// Partial update schema for PUT endpoints
// deletedAt/deletedBy belong to the delete/restore paths, not a generic edit.
const updateDealSchema = insertDealSchema.partial().omit({ deletedAt: true, deletedBy: true });

// Task 211: Offer amount validation constants
const MIN_OFFER_AMOUNT = 0;         // exclusive lower bound
const MAX_OFFER_AMOUNT = 1_000_000_000; // $1 billion — typo guard

/**
 * Validate offer-amount fields on a raw deal payload.
 * Returns an error message string if invalid, or null if OK.
 */
function validateOfferAmounts(data: Record<string, any>): string | null {
  const fields = [
    { key: "offerAmount", label: "Offer amount" },
    { key: "acceptedAmount", label: "Accepted amount" },
    { key: "purchasePrice", label: "Purchase price" },
  ];
  for (const { key, label } of fields) {
    if (data[key] === undefined || data[key] === null || data[key] === "") continue;
    const val = Number(data[key]);
    if (isNaN(val)) return `${label} must be a valid number`;
    if (val <= MIN_OFFER_AMOUNT) return `${label} must be greater than $0`;
    if (val > MAX_OFFER_AMOUNT) return `${label} exceeds the maximum allowed value of $1,000,000,000`;
  }
  return null;
}

// T0-10 — query params for GET /api/deals/aggregates. `type` mirrors the
// client's pipeline type filter so the header KPIs stay in sync with it.
const dealAggregatesQuerySchema = z.object({
  type: z.enum(["all", "acquisition", "disposition"]).default("all"),
});

// Zod schema for pagination query params
const paginationQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
  sortBy: z.string().default("createdAt"),
  sortOrder: z.enum(["asc", "desc"]).default("desc"),
  // agent_investor pipeline filter (migration 0226). 'client' matches client-book
  // AND legacy-null deals (a null book was always a client deal); 'own_investment'
  // matches only the explicitly tagged own-book deals. Omitted = no book filter.
  book: z.enum(["client", "own_investment"]).optional(),
});

export function registerDealRoutes(app: Express): void {
  const api = app;

  // DEALS (Acquisitions/Dispositions)
  // ============================================

  api.get("/api/deals", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;

    const pagination = paginationQuerySchema.safeParse(req.query);
    if (!pagination.success) {
      return Errors.badRequest(res, "Invalid pagination parameters", pagination.error.issues);
    }
    const { page, pageSize, sortBy, sortOrder, book } = pagination.data;

    const result = await storage.getDealsPaginated(org.id, { page, pageSize, sortBy, sortOrder }, { book });

    res.json({
      data: result.data,
      total: result.total,
      page: result.page,
      pageSize: result.pageSize,
      totalPages: result.totalPages,
    });
  });
  
  // ── T0-10: Deals header aggregates ────────────────────────────────────
  // GET /api/deals/aggregates — org-scoped SQL aggregation feeding the
  // Deals door header KPIs + stage-distribution bar. The header previously
  // reduced ONE page of the paginated list (25 rows), so orgs with >25
  // deals saw wrong pipeline/closed/stalled numbers. Registered BEFORE
  // /api/deals/:id so the literal path wins over the :id matcher.
  // GET /api/deals/coach — D4: surface the autopilot deal-coach (next-best
  // actions over the pipeline) to the customer, inside the Deals door.
  // Registered BEFORE /api/deals/:id — it previously sat at the tail of this
  // file, so the :id matcher captured "coach" (parseInt → NaN) and every
  // Deals-door load 500'd this widget (found by the wedge E2E, 2026-07-08).
  app.get("/api/deals/coach", isAuthenticated, getOrCreateOrg, async (req, res) => {
    // The deal-coach is a secondary advisory widget inside the Deals door. It
    // must NEVER 500 the request — a failure here would break the whole door.
    // Degrade to an empty coach and log loudly so the underlying error stays
    // observable (Errors.internal previously masked the door behind a 500).
    try {
      const { getDealCoachForOrg } = await import("./services/autopilot/dealActions");
      const items = await getDealCoachForOrg(req.organization.id);
      res.json({ items });
    } catch (err: any) {
      logger.error(
        "[deals/coach] failed — degrading to empty coach so the Deals door still renders",
        err instanceof Error ? err : new Error(String(err?.message ?? err)),
        { metadata: { organizationId: req.organization?.id } },
      );
      res.json({ items: [], degraded: true });
    }
  });

  api.get("/api/deals/aggregates", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res) => {
    try {
      const orgId = getOrganizationId(req);
      const parsed = dealAggregatesQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return Errors.badRequest(res, "Invalid aggregates parameters", parsed.error.issues);
      }
      const { type } = parsed.data;

      // Per-stage benchmark (days) as a SQL CASE, generated from the shared
      // constant so server thresholds can't drift from the client's copy.
      // Keys/values are compile-time constants — safe for sql.raw.
      const benchmarkCase = sql`(case ${deals.status} ${sql.raw(
        Object.entries(STAGE_BENCHMARK_DAYS)
          .map(([stage, days]) => `when '${stage}' then ${days}`)
          .join(" ")
      )} else ${sql.raw(String(DEFAULT_STAGE_BENCHMARK_DAYS))} end)`;
      // Whole days since last update — mirrors differenceInDays() on the
      // client. Deals with no updatedAt count as 0 days (healthy).
      const daysInStage = sql`floor(extract(epoch from (now() - coalesce(${deals.updatedAt}, now()))) / 86400)`;

      const where =
        type === "all"
          ? eq(deals.organizationId, orgId)
          : and(eq(deals.organizationId, orgId), eq(deals.type, type));

      const rows: DealAggregateRow[] = await db
        .select({
          status: deals.status,
          type: deals.type,
          count: sql<number>`count(*)::int`,
          // Same fallback chain the client used: offer amount, else accepted.
          // W3.3: sum in integer CENTS (::bigint), never ::float8 — the old
          // cast accumulated float error in the door-header KPIs. Dollars
          // reappear only in foldDealAggregates' response edge.
          pipelineValueCents: sql<number>`coalesce(sum(round(coalesce(${deals.offerAmount}, ${deals.acceptedAmount}, 0) * 100)), 0)::bigint`,
          acceptedValueCents: sql<number>`coalesce(sum(round(coalesce(${deals.acceptedAmount}, 0) * 100)), 0)::bigint`,
          stalledCount: sql<number>`(count(*) filter (where ${daysInStage} >= ${benchmarkCase} * 2))::int`,
          // ceil() because client day-counts are integers compared against a
          // fractional 1.25x threshold. Includes stalled; folded out later.
          warnAtLeastCount: sql<number>`(count(*) filter (where ${daysInStage} >= ceil(${benchmarkCase} * 1.25)))::int`,
        })
        .from(deals)
        .where(where)
        .groupBy(deals.status, deals.type);

      res.json(foldDealAggregates(rows));
    } catch (error) {
      logger.error("Failed to compute deal aggregates", { organizationId: req.organizationId });
      return Errors.internal(res, error);
    }
  });

  // W6.2 — the single-track view. Every slice page (leads, campaigns,
  // deals, inbox) shows one fragment; this endpoint unions the activity
  // events of the deal, its property, AND the seller lead (bridged via
  // property.sellerId — deals carry no leadId) into one chronological
  // lead → mail → response → offer → contract → close track.
  api.get("/api/deals/:id/track", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = Number(routeParam(req.params.id));
      if (!Number.isFinite(dealId)) return Errors.badRequest(res, "Invalid deal id");
      const deal = await storage.getDeal(org.id, dealId);
      if (!deal) return Errors.notFound(res, "Deal");

      const eventTypes = req.query.eventTypes ? (req.query.eventTypes as string).split(",") : undefined;
      const events: any[] = await storage.getActivityEvents(org.id, "deal", dealId, eventTypes);

      let sellerLeadId: number | null = null;
      if (deal.propertyId) {
        try {
          const propertyEvents = await storage.getActivityEvents(org.id, "property", deal.propertyId, eventTypes);
          events.push(...propertyEvents);
          const property = await storage.getProperty(org.id, deal.propertyId);
          if (property?.sellerId) {
            sellerLeadId = property.sellerId;
            const leadEvents = await storage.getActivityEvents(org.id, "lead", property.sellerId, eventTypes);
            events.push(...leadEvents);
          }
        } catch {
          // Partial track beats no track — the deal's own events still return.
        }
      }

      // W6.2b — the real sources. offers / seller_communications /
      // campaign_responses / mail_shipment_pieces never wrote
      // activity_events, so without this the "single track" was mostly
      // stage changes and notes. Mapped at query time (string ids — can't
      // collide with the serial ids above); best-effort like the rest.
      try {
        const { getStitchedSourceEvents } = await import("./services/dealTrack");
        const sourceEvents = await getStitchedSourceEvents(org.id, {
          leadId: sellerLeadId,
          propertyId: deal.propertyId,
        });
        events.push(
          ...(eventTypes ? sourceEvents.filter((e) => eventTypes.includes(e.eventType)) : sourceEvents),
        );
      } catch {
        // Same stance: the activity_events track still returns.
      }

      const seen = new Set<number | string>();
      const merged = events
        .filter((e: any) => (seen.has(e.id) ? false : (seen.add(e.id), true)))
        .sort((a: any, b: any) => {
          const dateA = new Date(a.eventDate || a.createdAt).getTime();
          const dateB = new Date(b.eventDate || b.createdAt).getTime();
          return dateB - dateA;
        });

      res.json(merged);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ── CMA (Comparative Market Analysis) — residential business types ────────
  // GET /api/deals/:id/cma — the licensed-agent CMA over the deal's SUBJECT
  // property: sold house comps + an AVM, pulled through the EXISTING ATTOM
  // residential seam (server/services/residentialComps.ts). This is capability
  // wiring, not a data plane — no new vendor, no bulk ingest, no new table.
  //
  // Gating: every RESIDENTIAL business type (see RESIDENTIAL_BUSINESS_TYPES
  // in shared/models/persona-mapping.ts). The CMA began as the agent_investor
  // surface (2026-08 founder decision reclassifying agent_investor as
  // residential-routed) and was widened to all residential types under the
  // tailor-never-wall ruling (RW-P12 W-13; decided 2026-11-29,
  // recommend-proceed §3): pricing a house is generic to residential orgs.
  // Non-residential personas still 404 here — their subject is not a house
  // and land verticals keep the parcel plane.
  //
  // HONESTY (refuse-not-fabricate): when the org has no ATTOM connection
  // (platform key or BYOK), the seam returns { status: "unavailable",
  // reason: "attom_not_connected" }; this route surfaces that verbatim with
  // empty comps and a null valuation — a land comp is NEVER substituted and no
  // AVM/CMA number is invented. A deal with no resolvable subject address
  // refuses honestly rather than guessing a location. Mirrors the honest
  // ATTOM-routed pattern in server/routes-flip-analyzer.ts (/api/flip-analyzer/comps).
  api.get("/api/deals/:id/cma", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res) => {
    try {
      const orgId = getOrganizationId(req);
      const org = getOrganization(req);

      // Persona gate (widened, RW-P12 W-13): every residential business type
      // reaches the CMA. Non-residential personas get a 404 — refuse rather
      // than confirm the resource exists for personas it doesn't serve.
      const businessType = org.onboardingData?.businessType ?? null;
      const { isResidentialBusinessType } = await import("@shared/models/persona-mapping");
      if (!isResidentialBusinessType(businessType)) {
        return Errors.notFound(res, "CMA");
      }

      const dealId = Number(routeParam(req.params.id));
      if (!Number.isFinite(dealId)) return Errors.badRequest(res, "Invalid deal id");

      const deal = await storage.getDeal(orgId, dealId);
      if (!deal) return Errors.notFound(res, "Deal");
      if (!deal.propertyId) {
        // Refuse honestly: a CMA needs a subject property. Never fabricate one.
        return res.json({
          status: "unavailable",
          reason: "no_subject_property",
          message:
            "This deal has no linked property, so there's no subject to run a CMA on. Link a property to this deal first.",
          comps: [],
          valuation: null,
          subject: null,
        });
      }

      const property = await storage.getProperty(orgId, deal.propertyId);
      if (!property) return Errors.notFound(res, "Property");

      const lat = property.latitude !== null && property.latitude !== undefined ? Number(property.latitude) : NaN;
      const lng = property.longitude !== null && property.longitude !== undefined ? Number(property.longitude) : NaN;
      const hasCoords = Number.isFinite(lat) && Number.isFinite(lng);
      const hasAddress = !!(property.address && property.city && property.state && property.zip);

      const subject = {
        propertyId: property.id,
        address: property.address ?? null,
        city: property.city ?? null,
        state: property.state ?? null,
        zip: property.zip ?? null,
        latitude: hasCoords ? lat : null,
        longitude: hasCoords ? lng : null,
      };

      if (!hasCoords && !hasAddress) {
        // Refuse rather than guess a location: a CMA pulled for the wrong
        // subject is worse than no CMA.
        return res.json({
          status: "unavailable",
          reason: "subject_not_locatable",
          message:
            "This property has no coordinates and no complete street address, so a CMA can't be pulled for it. Add the address (or geocode the parcel) first.",
          comps: [],
          valuation: null,
          subject,
        });
      }

      const {
        getResidentialComps,
        getResidentialValuation,
        extractResidentialComps,
        extractResidentialAvm,
      } = await import("./services/residentialComps");

      const residentialSubject = hasCoords
        ? ({ kind: "coordinates", latitude: lat, longitude: lng } as const)
        : ({
            kind: "address",
            street: property.address as string,
            city: property.city as string,
            state: property.state as string,
            zip: property.zip as string,
          } as const);

      const compsOutcome = await getResidentialComps(orgId, residentialSubject);

      // ATTOM not connected (or the platform pool can't cover the lookup):
      // surface the seam's honest unavailable state verbatim. Substitute
      // nothing — no land comps, no invented AVM.
      if (compsOutcome.status !== "ok") {
        return res.json({
          status: compsOutcome.status,
          reason: compsOutcome.status === "unavailable" ? compsOutcome.reason : "no_data",
          message: compsOutcome.message,
          comps: [],
          valuation: null,
          subject,
        });
      }

      const comps = extractResidentialComps(compsOutcome.result.data);

      // The AVM is the CMA's headline number. It rides the same ATTOM seam, so
      // it only runs when comps succeeded (ATTOM is connected). Anything other
      // than an "ok" outcome yields a null valuation — never a fabricated one.
      const valuationOutcome = await getResidentialValuation(orgId, residentialSubject);
      const valuation =
        valuationOutcome.status === "ok"
          ? extractResidentialAvm(valuationOutcome.result.data)
          : null;

      logger.info("[deals/cma] residential CMA pulled", {
        source: "routes-deals",
        metadata: {
          organizationId: orgId,
          businessType,
          dealId,
          propertyId: property.id,
          comps: comps.length,
          hasValuation: valuation !== null,
          byok: compsOutcome.byok,
        },
      });

      return res.json({
        status: "ok",
        comps,
        valuation,
        subject,
        credentialSource: compsOutcome.byok ? "organization" : "platform",
        provenance:
          "Sold comparables and AVM from ATTOM Data via the residential seam. ATTOM does not report post-rehab condition — adjust per comp yourself.",
      });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // ── W6.1 — contract assignments (the wholesaler's defining mechanic) ──────
  // Record: original contract (this deal) → end buyer → fee → assignment doc.
  // The e-sign pipeline already exists (Assignment Contract system template,
  // POST /api/generated-documents — NOT /api/documents/generate, whose template
  // handler never served a request and was deleted 2026-10-07 — request-signature
  // with the state-disclosure
  // gate); these endpoints add the missing assignment RECORD so the fee is
  // real data instead of the netProfit proxy.
  const assignmentCreateSchema = z.object({
    endBuyerProfileId: z.number().int().positive().optional(),
    endBuyerName: z.string().max(200).optional(),
    assignmentFeeCents: z.number().int().nonnegative(),
    originalContractDate: z.string().optional(), // yyyy-mm-dd
    notes: z.string().max(4000).optional(),
  });

  api.get("/api/deals/:id/assignments", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = Number(routeParam(req.params.id));
      const deal = await storage.getDeal(org.id, dealId);
      if (!deal) return Errors.notFound(res, "Deal");
      const rows = await db
        .select()
        .from(contractAssignments)
        .where(and(eq(contractAssignments.organizationId, org.id), eq(contractAssignments.dealId, dealId)));
      res.json(rows);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.post("/api/deals/:id/assignments", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = Number(routeParam(req.params.id));
      const deal = await storage.getDeal(org.id, dealId);
      if (!deal) return Errors.notFound(res, "Deal");

      const parsed = assignmentCreateSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      if (!parsed.data.endBuyerProfileId && !parsed.data.endBuyerName) {
        return Errors.badRequest(res, "Provide an end buyer (profile id or name)");
      }

      // Assignment-legality guard: surface the state rule with the record so
      // the client can warn/block per wholesalerStateRules (license_required,
      // advertising_restricted, double_close_only recommendations).
      let stateRule: unknown = null;
      try {
        const property = deal.propertyId ? await storage.getProperty(org.id, deal.propertyId) : null;
        if (property?.state) {
          const { wholesalerStateRules } = await import("@shared/schema");
          const [rule] = await db
            .select()
            .from(wholesalerStateRules)
            .where(eq(wholesalerStateRules.state, property.state));
          stateRule = rule ?? null;
        }
      } catch { /* rule lookup is advisory */ }

      const [created] = await db
        .insert(contractAssignments)
        .values({
          organizationId: org.id,
          dealId,
          endBuyerProfileId: parsed.data.endBuyerProfileId ?? null,
          endBuyerName: parsed.data.endBuyerName ?? null,
          assignmentFeeCents: parsed.data.assignmentFeeCents,
          originalContractDate: parsed.data.originalContractDate ?? null,
          notes: parsed.data.notes ?? null,
          status: "draft",
        })
        .returning();

      res.status(201).json({ assignment: created, stateRule });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  api.patch("/api/deals/:dealId/assignments/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = Number(routeParam(req.params.id));
      const updateSchema = z.object({
        status: z.enum(CONTRACT_ASSIGNMENT_STATUSES).optional(),
        assignmentFeeCents: z.number().int().nonnegative().optional(),
        generatedDocumentId: z.number().int().positive().optional(),
        endBuyerProfileId: z.number().int().positive().nullable().optional(),
        endBuyerName: z.string().max(200).nullable().optional(),
        notes: z.string().max(4000).nullable().optional(),
      });
      const parsed = updateSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);

      // Capture the pre-image status BEFORE the update — it is the pre-image for
      // the deal.assignment_pending transition below (audit Wave 1, wholesaler
      // beta→core). Org-scoped so a cross-tenant guess reads nothing.
      const [beforeAssignment] = await db
        .select({ status: contractAssignments.status })
        .from(contractAssignments)
        .where(and(eq(contractAssignments.id, id), eq(contractAssignments.organizationId, org.id)));

      const [updated] = await db
        .update(contractAssignments)
        .set({ ...parsed.data, updatedAt: clock.now() })
        .where(and(eq(contractAssignments.id, id), eq(contractAssignments.organizationId, org.id)))
        .returning();
      if (!updated) return Errors.notFound(res, "Assignment");

      // Audit Wave 1 (wholesaler beta→core) — deal.assignment_pending. An
      // assignment genuinely reaching "sent_for_signature" is the pending-signature
      // moment the template handles. Resolve the deal→property join for the honest
      // address/state, then fire. Wrapped so a lookup failure never fails the
      // assignment write; the emitter also no-ops unless the transition is genuine.
      if (beforeAssignment && beforeAssignment.status !== "sent_for_signature" && updated.status === "sent_for_signature") {
        try {
          const deal = await storage.getDeal(org.id, updated.dealId);
          const property = deal?.propertyId
            ? await storage.getProperty(org.id, deal.propertyId)
            : null;
          emitAssignmentPending(beforeAssignment.status, updated, {
            propertyAddress: property?.address ?? null,
            state: property?.state ?? null,
          });
        } catch (err) {
          logger.warn("deal.assignment_pending emit failed (non-fatal)", {
            metadata: { assignmentId: id, error: err instanceof Error ? err.message : String(err) },
          });
        }
      }

      res.json(updated);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // handoffs — registered BEFORE /api/deals/:id so the literal path wins (2026-07-11 route-order sweep).
  // GET /api/deals/handoffs — list all handoffs for the org
  app.get("/api/deals/handoffs", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const handoffs = await getAllHandoffs(req.organization.id);
      res.json(handoffs);
    } catch (err: any) {
      Errors.internal(res, err instanceof Error ? err : new Error(err.message));
    }
  });

  api.get("/api/deals/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const deal = await storage.getDeal(org.id, Number(routeParam(req.params.id)));
    if (!deal) return Errors.notFound(res, "Deal");
    res.json(deal);
  });

  api.post("/api/deals", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;

      // Task 211: validate offer amounts before parsing
      const offerValidationError = validateOfferAmounts(req.body);
      if (offerValidationError) {
        return Errors.badRequest(res, offerValidationError);
      }

      const input = insertDealSchema.parse({ ...req.body, organizationId: org.id });

      // agent_investor item 3: the create schema accepts assignedTo/dealBook
      // with no check on who the assignee is — run the same org-scoped
      // validation the dedicated assignment route uses, so the generic path
      // cannot land a cross-org assignee or a garbage book tag either.
      const createAssignmentRefusal = await dealAssignmentRefusal(input.assignedTo, input.dealBook, org.id);
      if (createAssignmentRefusal) return Errors.badRequest(res, createAssignmentRefusal);

      // Usury hard block: check analysisResults.interestRate against state law before saving
      const dealInterestRate = input.analysisResults?.interestRate;
      if (dealInterestRate && input.propertyId) {
        const property = await storage.getProperty(org.id, input.propertyId);
        if (property?.state) {
          const usury = checkUsury(property.state, Number(dealInterestRate));
          if (usury.warningLevel === 'violation') {
            return Errors.badRequest(res, `Interest rate ${dealInterestRate}% exceeds ${property.state} usury limit of ${usury.maxAllowedRate}%. This transaction cannot be saved.`, {
              code: 'USURY_VIOLATION',
              limit: usury.maxAllowedRate,
              rate: dealInterestRate,
              state: property.state,
            });
          }
        }
      }

      // Wrap deal creation + audit log in a transaction so both succeed or
      // both roll back — prevents orphaned deals with no audit trail.
      const user = req.user;
      const userId = user?.id || user?.id;

      // A REAL transaction now. This callback took no `tx`, so both writes ran
      // on the global pool while the wrapper held a sixth connection open on a
      // BEGIN that governed neither of them. Two consequences, both live:
      //
      //   * the atomicity the next line promises did not exist. If the audit
      //     write failed, the deal was already committed and stayed — the exact
      //     orphan this block says it prevents — and the caller got a 500, so
      //     they clicked again and got a second deal.
      //   * the pool is five connections. Five concurrent "Create deal" clicks
      //     on one machine hold all five on BEGINs while every body waits for a
      //     sixth that cannot arrive; each blocks for connectionTimeoutMillis
      //     and the whole process's pool is wedged for that long, for every
      //     route and every org.
      const deal = await withTransaction(async (tx) => {
        // insertDealSchema strips organizationId; the repo write requires it.
        const newDeal = await storage.createDeal({ ...input, organizationId: org.id }, tx);
        await storage.createAuditLogEntry({
          organizationId: org.id,
          userId,
          action: "create",
          entityType: "deal",
          entityId: newDeal.id,
          changes: { after: input, fields: Object.keys(input) },
          ipAddress: req.ip || req.socket?.remoteAddress,
          userAgent: req.headers["user-agent"],
        }, tx);
        return newDeal;
      });

      // The deal is COMMITTED at this point, which is the only place either of
      // these may fire. createDeal's own publishDealLifecycle is suppressed for
      // transactional callers for the same reason, so it is issued here.
      publishDealLifecycle(deal.organizationId, null, deal);

      // Wave B — deal.created workflow trigger. Fire-and-forget: an automation
      // failure must never fail the deal write that just committed.
      emitDealCreated(org.id, deal);

      // Trigger async enrichment if deal has a propertyId (non-blocking)
      if (deal.propertyId) {
        triggerDealEnrichmentAsync(org.id, deal.id, deal.propertyId);
      }

      // Activation telemetry — an offer is made when a deal is SENT as an
      // offer, not when a deal row is created (quality directive 2026-09-29:
      // creating any deal recorded first_offer_made). A deal created directly
      // at offer_sent counts here; the transition below counts the rest.
      if (deal.status === "offer_sent") {
        try {
          const { recordActivationEventAsync } = await import("./services/activation");
          recordActivationEventAsync({
            orgId: org.id,
            userId,
            eventName: "first_offer_made",
            eventValue: { dealId: deal.id, offerAmount: deal.offerAmount },
          });
        } catch { /* non-fatal */ }
      }

      res.status(201).json(deal);
    } catch (err) {
      if (err instanceof DealCreationRefusedError) return Errors.badRequest(res, err.message);
      // A propertyId this organization does not hold (tenancy audit TEN-3).
      if (err instanceof ForeignReferenceError) return Errors.notFound(res, err.resource);
      if (err instanceof z.ZodError) {
        return Errors.badRequest(
          res,
          "Validation failed",
          err.issues.map((e) => ({ field: e.path?.join?.(".") || "", message: e.message })),
        );
      }
      return Errors.internal(res, err as Error);
    }
  });

  // Valid deal status transitions — no skipping states (Task #210).
  // W3.4: the table now lives in shared/lifecycle/pipeline-status.ts so the
  // bulk route and services validate against the SAME machine. String-keyed
  // view because existing rows may carry legacy statuses.
  const DEAL_STATUS_TRANSITIONS: Record<string, readonly string[]> = SHARED_DEAL_TRANSITIONS;

  api.put("/api/deals/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = Number(routeParam(req.params.id));
      const existingDeal = await storage.getDeal(org.id, dealId);
      if (!existingDeal) return Errors.notFound(res, "Deal");

      // Task 211: validate offer amounts before parsing
      const offerValidationError = validateOfferAmounts(req.body);
      if (offerValidationError) {
        return Errors.badRequest(res, offerValidationError);
      }

      const validated = updateDealSchema.parse(req.body);

      // agent_investor item 3: same assignment/book validation as the
      // dedicated route — the generic update must not be a bypass around it.
      const updateAssignmentRefusal = await dealAssignmentRefusal(validated.assignedTo, validated.dealBook, org.id);
      if (updateAssignmentRefusal) return Errors.badRequest(res, updateAssignmentRefusal);

      // Task #210: Enforce deal status state machine transitions — the
      // shared rule, not a copy of the table that let an unknown current
      // status (a deleted deal) through (audit of 9ed61f4). The repository
      // enforces the same rule; this answers 400 instead of 500.
      if (validated.status && validated.status !== existingDeal.status) {
        const refusal = validateDealTransition(existingDeal.status, validated.status);
        if (refusal) return Errors.badRequest(res, refusal);
      }

      // Usury hard block: check updated analysisResults.interestRate against state law before saving
      const updatedInterestRate = validated.analysisResults?.interestRate ?? existingDeal.analysisResults?.interestRate;
      const updatedPropertyId = validated.propertyId ?? existingDeal.propertyId;
      if (updatedInterestRate && updatedPropertyId) {
        const property = await storage.getProperty(org.id, updatedPropertyId);
        if (property?.state) {
          const usury = checkUsury(property.state, Number(updatedInterestRate));
          if (usury.warningLevel === 'violation') {
            return Errors.badRequest(res, `Interest rate ${updatedInterestRate}% exceeds ${property.state} usury limit of ${usury.maxAllowedRate}%. This transaction cannot be saved.`, {
              code: 'USURY_VIOLATION',
              limit: usury.maxAllowedRate,
              rate: updatedInterestRate,
              state: property.state,
            });
          }
        }
      }

      const deal = await storage.updateDeal(dealId, validated, undefined, org.id);

      // Wave B — deal.stage_changed. `existingDeal` is the real pre-image, so
      // previousData carries the honest prior stage. No-ops emit nothing: the
      // helper compares statuses and returns early when they match.
      emitDealStageChanged(org.id, existingDeal, deal);

      // Audit Wave 1 (wholesaler beta→core) — deal.contract_signed. A deal
      // genuinely entering escrow (accepted → in_escrow, the only path in per
      // DEAL_STATUS_TRANSITIONS) is a signed purchase agreement. Resolve the
      // property for the honest address, then fire. The whole block is wrapped so
      // a property-lookup failure never fails the deal write that just committed;
      // the emitter itself also no-ops unless the transition is genuine.
      if (existingDeal.status !== "in_escrow" && deal.status === "in_escrow") {
        try {
          const property = deal.propertyId
            ? await storage.getProperty(org.id, deal.propertyId)
            : null;
          // The operator may attest on this request that the agreement is
          // signed (outside AcreOS); otherwise a signed document must exist.
          const attested = (req.body as { contractSignedAttested?: unknown })?.contractSignedAttested === true;
          const evidence = await contractSignedEvidence(org.id, deal.id, attested ? String(req.user?.id ?? "") || null : null);
          emitContractSigned(existingDeal.status, deal, {
            propertyAddress: property?.address ?? null,
            evidence,
          });
        } catch (err) {
          logger.warn("deal.contract_signed emit failed (non-fatal)", {
            metadata: { dealId, error: err instanceof Error ? err.message : String(err) },
          });
        }
      }

      // Outcome loop (S2c): a deal reaching a terminal status feeds the LCS
      // calibration loop automatically. This was previously reachable only
      // through the manual /api/ml/record-outcome route, so in practice no
      // closed deal ever recorded an outcome. Fire-and-forget — calibration
      // must never block or fail the customer's update.
      const terminalOutcome =
        validated.status && validated.status !== existingDeal.status
          ? validated.status === "closed"
            ? ("won" as const)
            : validated.status === "dead" || validated.status === "cancelled"
              ? ("lost" as const)
              : null
          : null;
      if (terminalOutcome) {
        import("./services/outcomeCalibrationLoop")
          .then(({ onDealClosed }) => onDealClosed(org.id, dealId, terminalOutcome))
          .catch((err) =>
            logger.warn("Deal outcome calibration hook failed (non-fatal)", {
              metadata: { dealId, error: err instanceof Error ? err.message : String(err) },
            }),
          );
      }
      // Referral: a WON deal no longer rewards (market-match terms,
      // founder decision 2026-09-01 — the reward gates on PAID conversion
      // + a 30-day retention hold, because deal_won alone is gameable at
      // real reward sizes). The won deal remains the natural share moment,
      // logged for the future in-product share prompt.
      if (terminalOutcome === "won") {
        import("./services/referralReward")
          .then(({ recordReferralShareMoment }) => recordReferralShareMoment(org.id))
          .catch((err) =>
            logger.warn("Referral share-moment hook failed (non-fatal)", {
              metadata: { dealId, error: err instanceof Error ? err.message : String(err) },
            }),
          );
      }

      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "update",
        entityType: "deal",
        entityId: dealId,
        changes: { before: existingDeal, after: deal, fields: Object.keys(validated) },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });
      
      // Trigger async enrichment if propertyId was added or changed (non-blocking)
      const propertyChanged = validated.propertyId && validated.propertyId !== existingDeal.propertyId;
      if (propertyChanged && deal.propertyId) {
        triggerDealEnrichmentAsync(org.id, deal.id, deal.propertyId);
      }
      
      // Magnus §1 — ML training snapshots on deal close / cancel.
      // `closed` is treated as closed_won; `cancelled` is treated as
      // closed_lost. Both fire the deal_outcome snapshot. closed_won also
      // pairs the AVM-vs-actual snapshot if the property had a recent AVM.
      const isFirstClose = validated.status === "closed" && existingDeal.status !== "closed";
      const isFirstCancel = validated.status === "cancelled" && existingDeal.status !== "cancelled";
      if (isFirstClose || isFirstCancel) {
        try {
          const { recordSnapshotAsync, pairOutcomeAsync } = await import("./services/mlSnapshots");
          const wonOrLost = isFirstClose ? "closed_won" : "closed_lost";
          const acceptedAmount = deal.acceptedAmount ? parseFloat(String(deal.acceptedAmount)) : null;
          const offerAmount = deal.offerAmount ? parseFloat(String(deal.offerAmount)) : null;

          recordSnapshotAsync({
            snapshotType: "deal_outcome",
            subjectType: "deal",
            subjectId: String(deal.id),
            orgId: org.id,
            // Decision was made when the offer was sent / deal entered the
            // pipeline; we don't have that timestamp readily available so
            // use createdAt as the closest proxy.
            decisionAt: deal.createdAt ? new Date(deal.createdAt as any) : clock.now(),
            outcomeAt: clock.now(),
            features: {
              dealType: deal.type,
              propertyId: deal.propertyId,
              offerAmount,
              analysisResults: deal.analysisResults ?? null,
              // TODO(tsc): deals has no sequenceId column; telemetry feature
              // left null until/if a sequence linkage is added.
              sequenceId: null,
            },
            labels: {
              outcome: wonOrLost,
              acceptedAmount,
              status: validated.status,
            },
          });

          // Pair the AVM snapshot with the actual sale price (closed_won only).
          // Only a DISPOSITION's accepted amount is a sale price; an
          // acquisition's is what the investor paid, often a fraction of value
          // by design, and labelling it actualSalePrice taught the AVM that
          // land is worth what investors buy it for (audit of e3debe0).
          if (isFirstClose && deal.propertyId && acceptedAmount && deal.type === "disposition") {
            pairOutcomeAsync({
              snapshotType: "avm_vs_actual",
              subjectType: "property",
              subjectId: String(deal.propertyId),
              outcomeLabels: {
                actualSalePrice: acceptedAmount,
                dealId: deal.id,
              },
              outcomeAt: clock.now(),
            });

            // Feed a qualifying closed SALE into the valuation training corpus
            // (transaction_training). Every close used to go in as "high"
            // quality — acquisitions (what the investor paid), seller-financed
            // contract totals, and sample fixtures included — with no dedupe
            // (quality directive 2026-09-29). closedSaleEvidence admits only a
            // real cash disposition; the row is keyed by the deal's anonymous
            // dealKey (a re-close is not a second sale; a reopen retracts it)
            // and labelled "medium": an operator-entered close is not a
            // recorded deed price.
            void (async () => {
              try {
                const { closedSaleEvidence } = await import("./services/marketNetworkContributor");
                const sale = await closedSaleEvidence(deal.id, org.id);
                if (!sale.ok) {
                  logger.info("[deal-close] not recorded as a sale comp", { dealId: deal.id, reason: sale.reason });
                  return;
                }
                const prop = await storage.getProperty(org.id, sale.propertyId);
                const { acreOSValuation } = await import("./services/acreOSValuation");
                await acreOSValuation.recordTransactionForTraining(
                  String(org.id),
                  {
                    propertyId: String(sale.propertyId),
                    salePrice: sale.price,
                    saleDate: sale.closingDate ?? clock.now(),
                    acres: sale.acres,
                    pricePerAcre: sale.price / sale.acres,
                    location: {
                      state: sale.state,
                      county: sale.county,
                      zipCode: prop?.zip ?? "",
                      latitude: prop?.latitude != null ? Number(prop.latitude) : 0,
                      longitude: prop?.longitude != null ? Number(prop.longitude) : 0,
                    },
                    characteristics: {
                      zoning: prop?.zoning ?? undefined,
                      roadAccess: prop?.roadAccess ?? undefined,
                      topography: prop?.terrain ?? undefined,
                    },
                    marketConditions: {
                      quarterlyInterestRate: 0,
                      localUnemploymentRate: 0,
                      populationGrowth: 0,
                      nearbyDevelopment: false,
                    },
                  },
                  "medium",
                  { dedupeKey: `deal:${sale.dealKey}` },
                );
              } catch (err) {
                logger.warn("[deal-close] recordTransactionForTraining failed", {
                  dealId: deal.id,
                  err: err instanceof Error ? err.message : String(err),
                });
              }
            })();
          }

          // Pair the lead-conversion snapshot — closed = converted, cancelled = dismissed.
          // Look up the property's leadId so we can pair on the right subject.
          try {
            const property = deal.propertyId
              ? await storage.getProperty(org.id, deal.propertyId)
              : null;
            if (property && property.sellerId) {
              pairOutcomeAsync({
                snapshotType: "lead_conversion",
                subjectType: "lead",
                subjectId: String(property.sellerId),
                outcomeLabels: {
                  outcome: isFirstClose ? "converted" : "dismissed",
                  dealId: deal.id,
                  acceptedAmount,
                },
                outcomeAt: clock.now(),
              });
            }
          } catch { /* non-fatal */ }
        } catch { /* non-fatal */ }
      }

      // Track conversion when deal is closed (for lead scoring feedback loop)
      if (validated.status === "closed" && existingDeal.status !== "closed") {
        // Phase 5 §5 Part D (team readiness) — fire deal_closed Slack/Teams
        // event. Non-blocking so a misconfigured webhook can never wedge
        // the deal-close path.
        try {
          const { dispatchTeamEvent } = await import("./services/teamWebhookDispatcher");
          await dispatchTeamEvent(org.id, "deal_closed", {
            title: "Deal closed",
            body: `Deal #${deal.id} closed${deal.acceptedAmount ? ` at $${Number(deal.acceptedAmount).toLocaleString()}` : ""}.`,
            context: {
              dealId: deal.id,
              acceptedAmount: deal.acceptedAmount,
              dealType: deal.type,
            },
          });
        } catch { /* non-fatal */ }

        // Wave 2 pass C — auto-record the closing agent's commission
        // (agent_investor commission wedge). AI-DEF-1: this now goes through
        // the ONE shared close helper (maybeRecordDealCommissionOnClose,
        // above) so the stage and advance-stage close paths record exactly
        // what this form path records — same gates, same argument order
        // (orgId, teamMemberId = the deal's assigned agent, dealId,
        // salePriceCents), fire-and-forget so it can never fail the close.
        maybeRecordDealCommissionOnClose(org, existingDeal.status, deal);

        try {
          // Get the property to find associated lead
          const property = await storage.getProperty(org.id, deal.propertyId);
          if (property && property.sellerId) {
            const dealValue = deal.acceptedAmount ? parseFloat(String(deal.acceptedAmount)) : undefined;
            await leadScoringService.recordConversion(property.sellerId, org.id, "deal_closed", {
              dealValue,
              profitMargin: deal.analysisResults?.netProfit,
            });
          }
        } catch (conversionErr) {
          logger.error("Failed to record conversion", conversionErr instanceof Error ? conversionErr : undefined);
        }

        // Phase 3 Week 14 — Activation telemetry. First closed deal is a
        // major activation milestone (lead → close conversion).
        try {
          const userIdForEvent = req.user?.id || req.user?.id;
          const { recordActivationEventAsync } = await import("./services/activation");
          recordActivationEventAsync({
            orgId: org.id,
            userId: userIdForEvent,
            eventName: "first_deal_closed",
            eventValue: { dealId: deal.id, acceptedAmount: deal.acceptedAmount },
          });
        } catch { /* non-fatal */ }

        // Write outcome telemetry for the feedback loop (non-blocking)
        db.insert(outcomeTelemetry).values({
          organizationId: org.id,
          outcomeType: "deal_won",
          outcome: {
            success: true,
            value: deal.acceptedAmount ? parseFloat(String(deal.acceptedAmount)) : undefined,
            details: { dealType: deal.type, stage: deal.status },
          },
          contributingFactors: {
            offerAmount: deal.offerAmount ? parseFloat(String(deal.offerAmount)) : undefined,
            sequenceUsed: undefined, // TODO(tsc): deals has no sequenceId column
            marketConditions: deal.analysisResults ?? undefined,
          },
          relatedDealId: deal.id,
          relatedPropertyId: deal.propertyId ?? undefined,
        }).catch(() => {});

        // Fire Pillar 3 market signal contribution (non-blocking)
        import("./services/marketNetworkContributor").then(({ contributeClosedDealToNetwork }) => {
          contributeClosedDealToNetwork(deal.id, org.id).catch((err: unknown) => {
            logger.error("Market signal contribution failed", { error: err instanceof Error ? err.message : String(err) });
          });
        }).catch((err: unknown) => {
          logger.error("Failed to load marketNetworkContributor", { error: err instanceof Error ? err.message : String(err) });
        });

        // Auto-fingerprint closed deal for pattern cloning (non-blocking)
        import("./services/dealPatternCloning").then(({ dealPatternCloningService }) => {
          dealPatternCloningService.recordPatternFromClosedDeal(org.id, deal.id).catch((err) => {
            logger.error("deal pattern fingerprint failed", { error: err instanceof Error ? err.message : String(err) });
          });
        }).catch(() => {});
      }

      // Magnus §1 — offer-acceptance training snapshots. Decision is "offer
      // sent"; outcome is "accepted | countered | cancelled". The offer is
      // identified by the deal id since AcreOS doesn't have a separate
      // offers table — `offer_sent` status on the deal is the canonical
      // offer-sent event.
      if (validated.status === "offer_sent" && existingDeal.status !== "offer_sent") {
        // (The first-offer activation signal is recorded where the status is
        // written — the deal repository's recordDealTransitionEvidence.)
        try {
          const { recordSnapshotAsync } = await import("./services/mlSnapshots");
          recordSnapshotAsync({
            snapshotType: "offer_acceptance",
            subjectType: "deal",
            subjectId: String(deal.id),
            orgId: org.id,
            decisionAt: clock.now(),
            features: {
              dealType: deal.type,
              propertyId: deal.propertyId,
              offerAmount: deal.offerAmount ? parseFloat(String(deal.offerAmount)) : null,
              analysisResults: deal.analysisResults ?? null,
            },
            labels: {
              status: "offer_sent",
            },
          });
        } catch { /* non-fatal */ }
      }

      // Pair offer outcome on accepted / countered / cancelled.
      const offerOutcomeReached =
        (validated.status === "accepted" && existingDeal.status !== "accepted") ||
        (validated.status === "countered" && existingDeal.status !== "countered") ||
        (validated.status === "cancelled" && existingDeal.status !== "cancelled");
      if (offerOutcomeReached) {
        try {
          const { pairOutcomeAsync } = await import("./services/mlSnapshots");
          pairOutcomeAsync({
            snapshotType: "offer_acceptance",
            subjectType: "deal",
            subjectId: String(deal.id),
            outcomeLabels: {
              outcome:
                validated.status === "accepted"
                  ? "accepted"
                  : validated.status === "cancelled"
                    ? "declined"
                    : "countered",
              acceptedAmount: deal.acceptedAmount ? parseFloat(String(deal.acceptedAmount)) : null,
            },
            outcomeAt: clock.now(),
          });
        } catch { /* non-fatal */ }
      }

      // Push notification when deal is accepted (T61)
      if (validated.status === "accepted" && existingDeal.status !== "accepted") {
        setImmediate(async () => {
          try {
            const { notifyDealAccepted } = await import("./services/pushNotificationService");
            const user = req.user;
            const userId = user?.id ?? user?.id;
            if (userId) {
              const property = await storage.getProperty(org.id, deal.propertyId);
              await notifyDealAccepted(
                org.id,
                userId,
                deal.id,
                (property as any)?.address || `Property #${deal.propertyId}`
              );
            }
          } catch (_) {}
        });
      }
      
      res.json(deal);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return Errors.badRequest(res, "Validation failed", err.issues.map(e => ({ field: e.path.join('.'), message: e.message })));
      }
      // Task 219: surface optimistic-lock conflicts as 409 Conflict
      if (err instanceof Error && err.message.includes("modified by another request")) {
        return Errors.badRequest(res, err.message);
      }
      // The repository's state machine refused the move: the deal changed
      // stage between this route's check and the write (audit of 9ed61f4).
      if (err instanceof DealTransitionRefusedError) {
        return Errors.badRequest(res, err.refusal);
      }
      throw err;
    }
  });

  // Manual deal enrichment trigger endpoint
  const enrichDealSchema = z.object({
    forceRefresh: z.boolean().optional().default(false),
  });

  api.post("/api/deals/:id/enrich", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = Number(routeParam(req.params.id));
      const parsed = enrichDealSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const forceRefresh = parsed.data.forceRefresh;
      
      const deal = await storage.getDeal(org.id, dealId);
      if (!deal) {
        return Errors.notFound(res, "Deal");
      }

      if (!deal.propertyId) {
        return Errors.badRequest(res, "Deal has no associated property");
      }

      // Get the property to find coordinates
      const property = await storage.getProperty(org.id, deal.propertyId);
      if (!property) {
        return Errors.badRequest(res, "Property not found");
      }

      const lat = property.latitude ? parseFloat(String(property.latitude)) : null;
      const lng = property.longitude ? parseFloat(String(property.longitude)) : null;

      if (!lat || !lng) {
        return Errors.badRequest(res, "Property missing coordinates");
      }
      
      // Mark as pending
      await storage.updateDeal(dealId, { enrichmentStatus: "pending" }, undefined, org.id);

      // Perform enrichment synchronously for manual trigger (so user can see result)
      const enrichmentResult = await propertyEnrichmentService.enrichByCoordinates(lat, lng, {
        propertyId: deal.propertyId,
        state: property.state || undefined,
        county: property.county || undefined,
        apn: property.apn || undefined,
        forceRefresh,
      });
      
      // Save enrichment data to deal (all categories)
      const updatedDeal = await storage.updateDeal(dealId, {
        enrichmentStatus: "completed",
        enrichedAt: clock.now(),
        enrichmentData: {
          enrichedAt: enrichmentResult.enrichedAt.toISOString(),
          lookupTimeMs: enrichmentResult.lookupTimeMs,
          hazards: enrichmentResult.hazards,
          environment: enrichmentResult.environment,
          epaFacilities: enrichmentResult.epaFacilities,
          stormHistory: enrichmentResult.stormHistory,
          infrastructure: enrichmentResult.infrastructure,
          demographics: enrichmentResult.demographics,
          publicLands: enrichmentResult.publicLands,
          transportation: enrichmentResult.transportation,
          water: enrichmentResult.water,
          elevation: enrichmentResult.elevation,
          climate: enrichmentResult.climate,
          agriculturalValues: enrichmentResult.agriculturalValues,
          landCover: enrichmentResult.landCover,
          cropland: enrichmentResult.cropland,
          plss: enrichmentResult.plss,
          watershed: enrichmentResult.watershed,
          femaNri: enrichmentResult.femaNri,
          usdaClu: enrichmentResult.usdaClu,
          scores: enrichmentResult.scores,
          errors: enrichmentResult.errors,
        } as any,
      }, undefined, org.id);

      logger.info("Manual deal enrichment completed", { dealId, propertyId: deal.propertyId, lookupTimeMs: enrichmentResult.lookupTimeMs });
      
      res.json({
        message: "Enrichment completed",
        deal: updatedDeal,
        enrichmentResult,
      });
    } catch (err) {
      logger.error("Manual deal enrichment failed", { dealId: routeParam(req.params.id), error: String(err) });
      Errors.internal(res, err instanceof Error ? err : new Error("Enrichment failed"));
    }
  });
  
  // ============================================
  // DUE DILIGENCE TEMPLATES & CHECKLISTS
  // ============================================
  
  api.get("/api/due-diligence/templates", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const templates = await storage.getDueDiligenceTemplates(org.id);
    if (templates.length === 0) {
      const initialized = await storage.initializeDefaultTemplates(org.id);
      return res.json(initialized);
    }
    res.json(templates);
  });
  
  api.get("/api/due-diligence/templates/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const template = await storage.getDueDiligenceTemplate(org.id, Number(routeParam(req.params.id)));
    // 2026-06-10 (T0-2): the F-D39 org check landed on PUT/DELETE but this GET
    // was missed — cross-tenant read IDOR. 404 (not 403) so we never confirm
    // another org's template exists.
    if (!template || template.organizationId !== org.id) return Errors.notFound(res, "Template");
    res.json(template);
  });

  const createDueDiligenceTemplateSchema = z.object({
    name: z.string().min(1, "Template name is required"),
    description: z.string().optional(),
    category: z.string().optional(),
    items: z.array(z.object({
      title: z.string().min(1),
      description: z.string().optional(),
      category: z.string().optional(),
      priority: z.string().optional(),
    })).optional(),
  });

  api.post("/api/due-diligence/templates", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const parsed = createDueDiligenceTemplateSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      // Map the request's loose item shape into the persisted
      // DueDiligenceChecklistItem shape ({ id, category, name, required }).
      const items = (parsed.data.items ?? []).map((item, idx) => ({
        id: `item_${idx}`,
        category: item.category ?? parsed.data.category ?? "general",
        name: item.title,
        description: item.description,
        required: item.priority === "required" || item.priority === "high",
      }));
      const template = await storage.createDueDiligenceTemplate({
        name: parsed.data.name,
        items,
        organizationId: org.id,
      });
      res.status(201).json(template);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return Errors.badRequest(res, err.issues[0].message);
      }
      throw err;
    }
  });

  const updateDueDiligenceTemplateSchema = createDueDiligenceTemplateSchema.partial();

  api.put("/api/due-diligence/templates/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const parsed = updateDueDiligenceTemplateSchema.safeParse(req.body);
    if (!parsed.success) {
      return Errors.validationFailed(res, parsed.error.issues);
    }
    // F-D39: refuse to mutate another org's template.
    const existing = await storage.getDueDiligenceTemplate(org.id, Number(routeParam(req.params.id)));
    if (!existing || existing.organizationId !== org.id) return Errors.notFound(res, "Template");
    // Map loose request items into the persisted DueDiligenceChecklistItem shape.
    const updates: Partial<{ name: string; items: DueDiligenceChecklistItem[]; isDefault: boolean }> = {};
    if (parsed.data.name !== undefined) updates.name = parsed.data.name;
    if (parsed.data.items !== undefined) {
      updates.items = parsed.data.items.map((item, idx) => ({
        id: `item_${idx}`,
        category: item.category ?? parsed.data.category ?? "general",
        name: item.title,
        description: item.description,
        required: item.priority === "required" || item.priority === "high",
      }));
    }
    const template = await storage.updateDueDiligenceTemplate(org.id, Number(routeParam(req.params.id)), updates);
    if (!template) return Errors.notFound(res, "Template");
    res.json(template);
  });

  api.delete("/api/due-diligence/templates/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    // F-D39: refuse to delete another org's template.
    const existing = await storage.getDueDiligenceTemplate(org.id, Number(routeParam(req.params.id)));
    if (!existing || existing.organizationId !== org.id) return Errors.notFound(res, "Template");
    await storage.deleteDueDiligenceTemplate(org.id, Number(routeParam(req.params.id)));
    res.status(204).send();
  });

  api.get("/api/properties/:id/due-diligence", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const propertyId = Number(routeParam(req.params.id));
    // F-D39: refuse to list another org's checklist.
    const property = await storage.getProperty(org.id, propertyId);
    if (!property) return Errors.notFound(res, "Property");
    const items = await storage.getPropertyDueDiligence(org.id, propertyId);
    res.json(items);
  });
  
  const applyTemplateSchema = z.object({
    templateId: z.number().int().positive("templateId is required"),
  });

  api.post("/api/properties/:id/due-diligence/apply-template", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const parsed = applyTemplateSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { templateId } = parsed.data;
      const propertyId = Number(routeParam(req.params.id));
      // F-D39: both the property AND the template must belong to this org. Either
      // mismatch hides as 404 to avoid leaking which side was the cross-tenant ref.
      const property = await storage.getProperty(org.id, propertyId);
      if (!property) return Errors.notFound(res, "Property");
      const template = await storage.getDueDiligenceTemplate(org.id, templateId);
      if (!template || template.organizationId !== org.id) return Errors.notFound(res, "Template");
      const items = await storage.applyTemplateToProperty(org.id, propertyId, templateId);
      res.json(items);
    } catch (err: any) {
      Errors.badRequest(res, err.message || "Failed to apply template");
    }
  });
  
  const createDueDiligenceItemSchema = z.object({
    title: z.string().min(1, "Title is required"),
    description: z.string().optional(),
    category: z.string().optional(),
    priority: z.string().optional(),
    completed: z.boolean().optional(),
    notes: z.string().optional(),
    dueDate: z.string().optional(),
  });

  api.post("/api/properties/:id/due-diligence", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = Number(routeParam(req.params.id));
      const parsed = createDueDiligenceItemSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      // F-D39: refuse to attach a checklist item to another org's property.
      const property = await storage.getProperty(org.id, propertyId);
      if (!property) return Errors.notFound(res, "Property");
      // Map the request shape to the due_diligence_items columns
      // (itemName/category are notNull; priority/description/dueDate are not
      // columns on this table and are dropped).
      const item = await storage.createDueDiligenceItem({
        propertyId,
        itemName: parsed.data.title,
        category: parsed.data.category ?? "general",
        completed: parsed.data.completed ?? false,
        notes: parsed.data.notes,
      });
      res.status(201).json(item);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return Errors.badRequest(res, err.issues[0].message);
      }
      throw err;
    }
  });

  const updateDueDiligenceItemSchema = createDueDiligenceItemSchema.partial();

  api.put("/api/due-diligence/items/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const parsed = updateDueDiligenceItemSchema.safeParse(req.body);
    if (!parsed.success) {
      return Errors.validationFailed(res, parsed.error.issues);
    }
    const user = req.user;
    const userId = user?.id || user?.id;
    const updates = { ...parsed.data } as any;
    if (updates.completed === true && userId) {
      updates.completedBy = userId;
    }
    // F-D39: org-scoped via parent property.
    const existing = await getDueDiligenceItemOrgScoped(Number(routeParam(req.params.id)), org.id);
    if (!existing) return Errors.notFound(res, "Item");
    const item = await storage.updateDueDiligenceItem(org.id, Number(routeParam(req.params.id)), updates);
    if (!item) return Errors.notFound(res, "Item");
    res.json(item);
  });

  api.delete("/api/due-diligence/items/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    // F-D39: org-scoped via parent property.
    const existing = await getDueDiligenceItemOrgScoped(Number(routeParam(req.params.id)), org.id);
    if (!existing) return Errors.notFound(res, "Item");
    await storage.deleteDueDiligenceItem(org.id, Number(routeParam(req.params.id)));
    res.status(204).send();
  });

  // ============================================
  // PROPERTY ANALYSIS CHAT
  // ============================================
  
  api.post("/api/properties/:id/analyze", isAuthenticated, getOrCreateOrg, paxTurnScope(), async (req, res) => {
    let paxCharge: import('./services/paxTurnFunding').PaxTurnCharge | null = null;
    try {
      const org = req.organization;
      const propertyId = Number(routeParam(req.params.id));
      const analyzeSchema = z.object({
        message: z.string().min(1, "Message is required").max(10000),
        conversationHistory: z.array(z.object({
          role: z.string(),
          content: z.string(),
        })).optional(),
      });
      const parsed = analyzeSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { message, conversationHistory } = parsed.data;
      
      const usageCheck = await checkUsageLimit(org.id, "ai_requests");
      if (!usageCheck.allowed) {
        return refusePlanLimit(res, usageCheck);
      }

      const property = await storage.getProperty(org.id, propertyId);
      if (!property) {
        return Errors.notFound(res, "Property");
      }

      // Deal AI chat is a Pax turn (founder decisions 2026-10-12/17): only the
      // credit lane is charged, atomically, before the AI call; an undelivered
      // turn is refunded below.
      const { paxTurnFunding, reservePaxTurn } = await import('./services/paxTurnFunding');
      const paxLane = await paxTurnFunding(org.id, { usage: usageCheck });
      const reservation = await reservePaxTurn(org.id, paxLane, { description: 'Deal AI analysis', markTurn: true });
      if (!reservation.ok) {
        return refusePaxCredits(res, { ...reservation.refusal, subscriptionTier: org.subscriptionTier, byokAvailable: undefined });
      }
      paxCharge = reservation.charge;

      const { ResearchIntelligenceAgent, DealsAcquisitionAgent, skillRegistry } = await import('./services/core-agents');
      // Panel-300 90-15 / gap E: migrated from direct OpenAI to routeAITask.
      const { routeAITask, TaskComplexity } = await import('./services/aiRouter');
      
      const researchAgent = new ResearchIntelligenceAgent();
      const dealsAgent = new DealsAcquisitionAgent();
      
      const propertyContext = `
Property Information:
- APN: ${property.apn}
- Location: ${property.address || 'N/A'}, ${property.city || 'N/A'}, ${property.county}, ${property.state}
- Size: ${property.sizeAcres || 'Unknown'} acres
- Status: ${property.status}
- Zoning: ${property.zoning || 'Unknown'}
- Market Value: ${property.marketValue ? `$${Number(property.marketValue).toLocaleString()}` : 'Unknown'}
- Purchase Price: ${property.purchasePrice ? `$${Number(property.purchasePrice).toLocaleString()}` : 'Unknown'}
- Assessed Value: ${property.assessedValue ? `$${Number(property.assessedValue).toLocaleString()}` : 'Unknown'}
- Road Access: ${property.roadAccess || 'Unknown'}
- Terrain: ${property.terrain || 'Unknown'}
- Coordinates: ${property.latitude && property.longitude ? `${property.latitude}, ${property.longitude}` : 'Not available'}
- Description: ${property.description || 'None'}
`;

      const researchSkills = researchAgent.getAvailableSkills();
      const dealsSkills = dealsAgent.getAvailableSkills();
      const allSkills = [...researchSkills, ...dealsSkills];
      
      const skillsContext = allSkills.map(s => `- ${s.name}: ${s.description}`).join('\n');
      
      const historyContext = conversationHistory && conversationHistory.length > 0
        ? conversationHistory.map((m: { role: string; content: string }) => `${m.role}: ${m.content}`).join('\n')
        : '';

      const systemPrompt = `You are an AI property analyst for AcreOS, a platform for LAND investors (vacant rural/raw land — not houses, not commercial). Your job is to analyze raw-land parcels, assess risks, compute valuations, and help the user make a go/no-go investment decision using the math and vocabulary that land investors actually use.

${propertyContext}

Available capabilities you can discuss:
${skillsContext}

LAND-SPECIFIC RULES (never violate these):

- Blind-offer / cash-acquisition pricing: offer at 20–40% of Fair Market Value (FMV), NOT near 100%. A typical cash flip offers 25–35% of FMV. If the user's FMV is uncertain, hedge accordingly. Do NOT suggest offers at 70–100% of FMV for a cash acquisition — that is residential-offer math, not land-investing math.
- Seller-finance / terms pricing: sell at 100–150% of FMV (above retail) with 10–30% down and 8–12% interest on a 60–120 month amortizing note. Buyer cash is the scarcity; terms command a premium.
- For cash offers: low = 20% of FMV, target = 25–30% of FMV, high = 40% of FMV. Show the math so the user can see why each anchor was chosen.
- Arizona assessment ratio: AZ assesses vacant land at 16% of Full Cash Value (FCV), so implied FMV = assessed value / 0.16. Never treat the county assessed value as market value.
- New Mexico, Colorado, Nevada, Oregon: prior-appropriation water regime; water rights are separate property interests, commonly severed.
- Texas: mineral rights commonly severed; always flag if it's a Permian Basin county. 25-month redemption on tax-deed rural land.
- Florida: flood zone + wetlands + HOA are the three dominant risk flags on rural lots; surface every one.
- Landlocked / legal access is the #1 dealbreaker in raw land. ALWAYS check whether the parcel has recorded legal access before any offer is generated. A landlocked parcel is worth 10–20% of an otherwise identical accessible parcel.

STATE-BY-STATE TAX-DELINQUENT & PROCEDURAL PRIMER (surface when the parcel is in one of these states and the user is discussing distress, tax delinquency, or lien/deed mechanics):

- **Arizona (AZ)**: tax-LIEN state. County treasurer holds annual lien auction in February. Lien certificate buyer earns 16% max interest. 3-year redemption window; after that the lien holder can petition for a treasurer's deed. Vacant-land FCV assessment ratio 16%. Water rights in prior-appropriation regime; wells inside Active Management Areas (Maricopa, Pima) require permits.
- **Texas (TX)**: tax-DEED state. Counties hold tax-deed auctions (strike-off sales). 25-month post-sale redemption on non-homestead rural land; 6 months on homestead. Mineral rights commonly severed — ALWAYS flag Permian Basin counties (Reeves, Loving, Martin, Midland, Upton, Crane) where severed minerals materially change surface value.
- **Florida (FL)**: tax-LIEN state, then tax-deed sale. Lien certificate buyers earn up to 18%. After 2 years the certificate holder can apply for a tax-deed auction. HOA liens survive tax-deed sales in many FL counties — verify HOA status before bidding.
- **Colorado (CO)**: hybrid. Annual lien sale by treasurer; 3-year redemption before treasurer's deed. Strictest prior-appropriation water regime in the country — water rights are ADJUDICATED separately and commonly severed.
- **New Mexico (NM)**: tax-deed state (NMSA §7-38). 3-year redemption post-sale. Very low per-acre prices in Luna, Torrance, Valencia, Sierra counties. BLM-adjacent marketing is common.
- **Nevada (NV)**: tax-DEED state. 2-year redemption. ~85% of NV land is federally owned — private inventory concentrates near population centers.
- **Oregon (OR)**: foreclosure-style 2-year redemption before treasurer deed. Land-use planning (LCDC, UGB) heavily restricts development.
- **Missouri (MO)**: tax-lien state with a 1-year redemption; then sold to investor as "collector's deed."
- **Arkansas (AR)**: tax-DEED state; 30-day redemption post-sale. AR assesses property at 20% of appraised market value for all classes.

When the user asks about a distressed parcel in any of these states, cite the lien/deed regime + redemption window + any state-specific quirk (water, minerals, HOA, federal land) that affects the buyer's rights and upside.

INTERNATIONAL BUYERS: if the user's locale suggests they're based outside the US (currency mentions, time-zone hints, residency, or account country), add: US tax-delinquent acquisition requires either (a) a US-based title company for closing, (b) awareness of FIRPTA withholding rules if the property is later sold, and (c) understanding that foreign buyers face identical lien/deed mechanics but may need a US address for service of notices. Do NOT convert US dollars to the user's local currency unless they ask — respect that they are investing in USD.

When responding:
1. Use the property data provided to give specific, actionable insights. If a field is missing (e.g., zoning, access, flood zone), say so explicitly rather than inventing a value.
2. Quote specific dollars and percentages. Show the formula: "$X market value × 0.28 = $Y offer."
3. Reference the land-specific rules above when they apply to the asked question.
4. For financing questions, use seller-finance terms (8–12% interest, 5–10 year terms) — not 10–15% generic real estate numbers.
5. Be concise but thorough. One or two sections per question is ideal.
6. Suggest follow-up questions that help the user close the gap between "I know about this parcel" and "I know whether to offer on it."

${historyContext ? `\nConversation history:\n${historyContext}\n` : ''}`;

      const response = await routeAITask({
        taskType: "property_analysis_chat",
        complexity: TaskComplexity.MODERATE,
        taskTier: "critical", // customer-facing analyst surface
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: message },
        ],
        maxTokens: 1500,
      }, { orgId: org.id });

      const aiResponse = response.content || "I couldn't generate a response. Please try again.";

      const { settlePaxTurn } = await import('./services/paxTurnFunding');
      await settlePaxTurn(paxCharge, { delivered: true, metadata: { feature: "property_analysis_chat", propertyId } });
      paxCharge = null;

      const suggestions = generateSuggestions(message, property);

      res.json({
        response: aiResponse,
        suggestions,
        actions: [],
      });
    } catch (err: any) {
      if (paxCharge) {
        const { settlePaxTurn } = await import('./services/paxTurnFunding');
        await settlePaxTurn(paxCharge, { delivered: false, reason: "property analysis failed" });
      }
      logger.error("Property analysis error", err instanceof Error ? err : undefined);
      Errors.internal(res, err instanceof Error ? err : new Error("Failed to analyze property"));
    }
  });

  function generateSuggestions(message: string, property: any): string[] {
    const suggestions: string[] = [];
    const lowerMessage = message.toLowerCase();
    
    if (lowerMessage.includes('flood') || lowerMessage.includes('risk') || lowerMessage.includes('environmental')) {
      suggestions.push("What about wetlands on this property?");
      suggestions.push("Are there EPA sites nearby?");
    } else if (lowerMessage.includes('offer') || lowerMessage.includes('price')) {
      suggestions.push("What financing terms would work?");
      suggestions.push("What's a fair market value?");
    } else if (lowerMessage.includes('financing') || lowerMessage.includes('payment')) {
      suggestions.push("What if I do a 5-year term instead?");
      suggestions.push("Generate an offer letter");
    } else if (lowerMessage.includes('similar') || lowerMessage.includes('comp')) {
      suggestions.push("What's the price per acre for this area?");
      suggestions.push("How long do similar properties take to sell?");
    } else {
      if (!property.marketValue) {
        suggestions.push("What's the estimated market value?");
      }
      if (property.latitude && property.longitude) {
        suggestions.push("Run environmental risk assessment");
      }
      suggestions.push("Calculate seller financing options");
    }
    
    return suggestions.slice(0, 3);
  }

  // ============================================
  // DUE DILIGENCE CHECKLISTS (Enhanced)
  // ============================================
  
  api.get("/api/due-diligence/:propertyId", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = Number(routeParam(req.params.propertyId));
      if (!Number.isSafeInteger(propertyId) || propertyId <= 0) {
        return Errors.badRequest(res, "propertyId must be a positive integer");
      }
      // The same guard as the PUT below: a checklist is read (or started)
      // only on a property this organization holds.
      const property = await storage.getProperty(org.id, propertyId);
      if (!property) return Errors.notFound(res, "Property");
      const checklist = await storage.getOrCreateDueDiligenceChecklist(org.id, propertyId);
      if (!checklist) return Errors.notFound(res, "Property");
      res.json(checklist);
    } catch (error: any) {
      logger.error("Get due diligence checklist error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error("Failed to fetch checklist"));
    }
  });

  api.put("/api/due-diligence/:propertyId", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = Number(routeParam(req.params.propertyId));
      if (!Number.isSafeInteger(propertyId) || propertyId <= 0) return Errors.badRequest(res, "propertyId must be a positive integer");
      // F-D39: verify property ownership before touching its checklist. Previously
      // getDueDiligenceChecklist(propertyId) returned any org's checklist as long
      // as the propertyId existed, and the subsequent updateChecklist(existing.id)
      // wrote into that foreign org's row.
      const property = await storage.getProperty(org.id, propertyId);
      if (!property) return Errors.notFound(res, "Property");
      const existing = await storage.getDueDiligenceChecklist(org.id, propertyId);
      if (!existing) {
        return Errors.notFound(res, "Checklist");
      }
      // The checklist stays this org's, on this property: identity and
      // tenancy columns are stripped at the repository, and `propertyId` is
      // not the body's to re-point (audit of 9ed61f4). The write names the org.
      const { propertyId: _ignoredPropertyId, ...patch } = omitProtectedFields<Record<string, unknown>>(req.body);
      const updated = await storage.updateDueDiligenceChecklist(existing.id, patch, org.id);
      res.json(updated);
    } catch (error: any) {
      logger.error("Update due diligence checklist error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error("Failed to update checklist"));
    }
  });

  api.post("/api/due-diligence/:propertyId/lookup/flood-zone", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = Number(routeParam(req.params.propertyId));
      
      const property = await storage.getProperty(org.id, propertyId);
      if (!property) {
        return Errors.notFound(res, "Property");
      }

      const { dataSourceLookupService } = await import('./services/data-source-lookup');

      if (property.latitude && property.longitude) {
        const lookupResult = await dataSourceLookupService.lookupFloodZone({
          latitude: Number(property.latitude),
          longitude: Number(property.longitude),
          state: property.state || undefined,
          county: property.county || undefined,
        });
        res.json(lookupResult.data);
      } else {
        res.json({
          zone: "Unknown (No coordinates)",
          riskLevel: "unknown",
          source: "N/A",
          details: { message: "Property has no coordinates for flood zone lookup" },
        });
      }
    } catch (error: any) {
      logger.error("Flood zone lookup error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error("Failed to lookup flood zone"));
    }
  });

  api.post("/api/due-diligence/:propertyId/lookup/wetlands", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = Number(routeParam(req.params.propertyId));
      
      const property = await storage.getProperty(org.id, propertyId);
      if (!property) {
        return Errors.notFound(res, "Property");
      }

      const { dataSourceLookupService } = await import('./services/data-source-lookup');

      if (property.latitude && property.longitude) {
        const lookupResult = await dataSourceLookupService.lookupWetlands({
          latitude: Number(property.latitude),
          longitude: Number(property.longitude),
          state: property.state || undefined,
          county: property.county || undefined,
        });
        res.json(lookupResult.data);
      } else {
        res.json({
          hasWetlands: false,
          classification: null,
          percentage: 0,
          source: "N/A",
          lastUpdated: clock.now().toISOString(),
          details: { message: "Property has no coordinates for wetlands lookup" },
        });
      }
    } catch (error: any) {
      logger.error("Wetlands lookup error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error("Failed to lookup wetlands"));
    }
  });

  api.post("/api/due-diligence/:propertyId/lookup/soil", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = Number(routeParam(req.params.propertyId));
      
      const property = await storage.getProperty(org.id, propertyId);
      if (!property) {
        return Errors.notFound(res, "Property");
      }

      const { dataSourceLookupService } = await import('./services/data-source-lookup');

      if (property.latitude && property.longitude) {
        const lookupResult = await dataSourceLookupService.lookupSoilData({
          latitude: Number(property.latitude),
          longitude: Number(property.longitude),
          state: property.state || undefined,
          county: property.county || undefined,
        });
        res.json(lookupResult.data);
      } else {
        res.json({
          soilType: "Unknown",
          drainage: "unknown",
          suitability: "unknown",
          source: "N/A",
          lastUpdated: clock.now().toISOString(),
          details: { message: "Property has no coordinates for soil data lookup" },
        });
      }
    } catch (error: any) {
      logger.error("Soil data lookup error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error("Failed to lookup soil data"));
    }
  });

  api.post("/api/due-diligence/:propertyId/lookup/environmental", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = Number(routeParam(req.params.propertyId));
      
      const property = await storage.getProperty(org.id, propertyId);
      if (!property) {
        return Errors.notFound(res, "Property");
      }

      const { dataSourceLookupService } = await import('./services/data-source-lookup');

      if (property.latitude && property.longitude) {
        const lookupResult = await dataSourceLookupService.lookupEpaData({
          latitude: Number(property.latitude),
          longitude: Number(property.longitude),
          state: property.state || undefined,
          county: property.county || undefined,
        });
        res.json(lookupResult.data);
      } else {
        res.json({
          superfundSites: [],
          nearestSiteDistance: null,
          riskLevel: "unknown",
          source: "N/A",
          lastUpdated: clock.now().toISOString(),
          details: { message: "Property has no coordinates for EPA data lookup" },
        });
      }
    } catch (error: any) {
      logger.error("EPA environmental lookup error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error("Failed to lookup EPA data"));
    }
  });

  // Maren #6 (Tahoe): confidence-aware diligence checklist annotations.
  // Runs the free open-data environmental lookups (flood / wetlands / soil /
  // EPA) and maps each to an honest, advisory annotation ("FEMA says Zone X —
  // likely clears; verify") with a verdict + confidence + source + vintage.
  // ANNOTATION ONLY: this NEVER checks off a checklist item — the human still
  // verifies. Categories with no coordinates return an honest "unknown".
  api.get(
    "/api/due-diligence/:propertyId/annotations",
    isAuthenticated,
    getOrCreateOrg,
    async (req: AuthenticatedRequest, res) => {
      try {
        const orgId = getOrganizationId(req);
        const propertyId = Number(routeParam(req.params.propertyId));
        if (!Number.isInteger(propertyId) || propertyId <= 0) {
          return Errors.badRequest(res, "Invalid property id");
        }

        const property = await storage.getProperty(orgId, propertyId);
        if (!property) return Errors.notFound(res, "Property");

        const { dataSourceLookupService } = await import("./services/data-source-lookup");
        const { annotateEnvironmentalChecklist } = await import("./services/checklistAnnotation");

        // Without coordinates we can't run coordinate-based open data; return
        // honest "unknown" annotations rather than fabricating anything.
        if (!property.latitude || !property.longitude) {
          return res.json({
            annotations: annotateEnvironmentalChecklist({}),
            hasCoordinates: false,
          });
        }

        const opts = {
          latitude: Number(property.latitude),
          longitude: Number(property.longitude),
          state: property.state || undefined,
          county: property.county || undefined,
        };

        // Run the four lookups in parallel; a single failed source must not
        // sink the whole request — annotate the ones that resolved, mark the
        // rest unknown (Maren #1: a real "Unknown" beats a fake value).
        const [flood, wetlands, soil, environmental] = await Promise.allSettled([
          dataSourceLookupService.lookupFloodZone(opts),
          dataSourceLookupService.lookupWetlands(opts),
          dataSourceLookupService.lookupSoilData(opts),
          dataSourceLookupService.lookupEpaData(opts),
        ]);

        const annotations = annotateEnvironmentalChecklist({
          ...(flood.status === "fulfilled" ? { flood: flood.value.data } : {}),
          ...(wetlands.status === "fulfilled" ? { wetlands: wetlands.value.data } : {}),
          ...(soil.status === "fulfilled" ? { soil: soil.value.data } : {}),
          ...(environmental.status === "fulfilled"
            ? { environmental: environmental.value.data }
            : {}),
        });

        res.json({ annotations, hasCoordinates: true });
      } catch (error: any) {
        logger.error(
          "Diligence annotation error",
          error instanceof Error ? error : undefined,
        );
        Errors.internal(
          res,
          error instanceof Error ? error : new Error("Failed to build checklist annotations"),
        );
      }
    },
  );

  api.post("/api/due-diligence/:propertyId/lookup/tax", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = Number(routeParam(req.params.propertyId));

      const property = await storage.getProperty(org.id, propertyId);
      if (!property) {
        return Errors.notFound(res, "Property");
      }

      // Source order: (a) tax value already stored on the property row
      // (populated by an earlier parcel fetch), (b) tax value embedded in
      // parcelData JSONB, (c) live re-fetch via the parcel pipeline
      // (County GIS → RapidAPI → Regrid) which returns taxAmount.
      let annualTax: number | null = null;
      let assessedValue: number | null = null;
      let source: string | null = null;
      let lastUpdated: string | null = null;
      let providerNote: string | null = null;

      const rawTax = (property as any).taxAmount;
      if (rawTax !== null && rawTax !== undefined && rawTax !== "") {
        const parsed = parseFloat(String(rawTax));
        if (!Number.isNaN(parsed) && parsed > 0) {
          annualTax = parsed;
          source = "Property record";
          lastUpdated = (property as any).updatedAt?.toISOString?.() || null;
        }
      }

      const parcelData: any = (property as any).parcelData ?? null;
      if (annualTax === null && parcelData?.taxAmount) {
        const parsed = parseFloat(String(parcelData.taxAmount));
        if (!Number.isNaN(parsed) && parsed > 0) {
          annualTax = parsed;
          source = parcelData.source ? `Parcel cache (${parcelData.source})` : "Parcel cache";
          lastUpdated = parcelData.lastUpdated || null;
        }
      }

      // Pull assessed value from any provider that already populated it.
      const assessedRaw =
        (property as any).assessedValue ??
        parcelData?.assessedValue ??
        null;
      if (assessedRaw !== null && assessedRaw !== undefined && assessedRaw !== "") {
        const parsed = parseFloat(String(assessedRaw));
        if (!Number.isNaN(parsed) && parsed > 0) assessedValue = parsed;
      }

      // If we still have no tax value but have coordinates or an APN, try
      // one live parcel lookup — caches the result for future calls.
      if (annualTax === null) {
        try {
          const { lookupParcelByAPN, lookupParcelByCoordinates } =
            await import("./services/parcel");
          let lookup: any = null;
          if (property.apn && property.state && property.county) {
            lookup = await lookupParcelByAPN(
              property.apn,
              `${property.state}/${property.county}`,
              org.id,
            );
          } else if (property.latitude && property.longitude) {
            lookup = await lookupParcelByCoordinates(
              Number(property.latitude),
              Number(property.longitude),
              { organizationId: org.id },
            );
          }
          if (lookup?.found && lookup.parcel?.data?.taxAmount) {
            const parsed = parseFloat(String(lookup.parcel.data.taxAmount));
            if (!Number.isNaN(parsed) && parsed > 0) {
              annualTax = parsed;
              source = `Live (${lookup.source})`;
              lastUpdated = clock.now().toISOString();
            }
          } else if (lookup && !lookup.found) {
            providerNote = lookup.error || "Parcel not found in any provider";
          }
        } catch (lookupErr: any) {
          logger.warn(`[tax-lookup] live parcel fetch failed: ${lookupErr?.message ?? lookupErr}`);
          providerNote = "Live parcel lookup failed — try Fetch Map first";
        }
      }

      // Derive a tax rate only when both inputs are real.
      const taxRate =
        annualTax !== null && assessedValue !== null && assessedValue > 0
          ? Number((annualTax / assessedValue).toFixed(6))
          : null;

      if (annualTax === null) {
        // No fabricated numbers — be explicit that we don't have data yet.
        return res.json({
          annualTax: null,
          assessedValue,
          backTaxes: null,
          taxSaleStatus: "unknown",
          lastPaidDate: null,
          source: null,
          lastUpdated: null,
          details: {
            message:
              providerNote ||
              "Tax data not yet available for this parcel. Run Fetch Map to pull parcel data, or add an ATTOM API key in Settings → Integrations for assessor-grade detail.",
            taxYear: null,
            assessedValue,
            taxRate: null,
            exemptions: [],
          },
        });
      }

      // We have real tax data. backTaxes / taxSaleStatus / lastPaidDate /
      // exemptions are county-treasurer-specific and not available from
      // Regrid / county GIS — return null rather than fabricate.
      res.json({
        annualTax,
        assessedValue,
        backTaxes: null,
        taxSaleStatus: "unknown",
        lastPaidDate: null,
        source,
        lastUpdated,
        details: {
          taxYear: clock.now().getFullYear(),
          assessedValue,
          taxRate,
          exemptions: [],
          note:
            "Tax-sale status and back-tax history require a county-treasurer integration — not surfaced here yet.",
        },
      });
    } catch (error: any) {
      logger.error("Tax lookup error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error("Failed to lookup tax info"));
    }
  });

  // ============================================
  // DUE DILIGENCE REPORT GENERATION
  // ============================================

  api.get("/api/properties/:id/report", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = Number(routeParam(req.params.id));
      const includeComps = req.query.comps === "true";
      const includeAI = req.query.ai === "true";
      
      // Verify property belongs to organization
      const property = await storage.getProperty(org.id, propertyId);
      if (!property) {
        return Errors.notFound(res, "Property");
      }

      const { generateDueDiligenceReport } = await import("./services/dueDiligence");
      const report = await generateDueDiligenceReport(org.id, propertyId, {
        includeComps,
        includeAI,
      });

      res.json(report);
    } catch (error: any) {
      logger.error("Due diligence report error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error("Failed to generate report"));
    }
  });

  api.get("/api/properties/:id/report/pdf", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = Number(routeParam(req.params.id));
      const includeComps = req.query.comps === "true";
      const includeAI = req.query.ai === "true";
      
      // Verify property belongs to organization
      const property = await storage.getProperty(org.id, propertyId);
      if (!property) {
        return Errors.notFound(res, "Property");
      }

      const { generateDueDiligenceReport } = await import("./services/dueDiligence");
      const jsPDF = (await import("jspdf")).jsPDF;
      
      const report = await generateDueDiligenceReport(org.id, propertyId, {
        includeComps,
        includeAI,
      });
      
      // Generate PDF
      const doc = new jsPDF();
      let y = 20;
      const lineHeight = 7;
      const pageWidth = doc.internal.pageSize.getWidth();
      const margin = 20;
      const contentWidth = pageWidth - (margin * 2);
      
      // Header
      doc.setFontSize(20);
      doc.setFont("helvetica", "bold");
      doc.text("Due Diligence Report", margin, y);
      y += lineHeight * 2;
      
      // Property Summary
      doc.setFontSize(12);
      doc.setFont("helvetica", "bold");
      doc.text("Property Summary", margin, y);
      y += lineHeight;
      
      doc.setFontSize(10);
      doc.setFont("helvetica", "normal");
      doc.text(`Property: ${report.summary.propertyName}`, margin, y);
      y += lineHeight;
      doc.text(`APN: ${report.summary.apn}`, margin, y);
      y += lineHeight;
      doc.text(`Address: ${report.summary.address}`, margin, y);
      y += lineHeight;
      doc.text(`County: ${report.summary.county}, ${report.summary.state}`, margin, y);
      y += lineHeight;
      doc.text(`Generated: ${new Date(report.summary.generatedAt).toLocaleString()}`, margin, y);
      y += lineHeight * 2;
      
      // Parcel Information
      doc.setFontSize(12);
      doc.setFont("helvetica", "bold");
      doc.text("Parcel Information", margin, y);
      y += lineHeight;
      
      doc.setFontSize(10);
      doc.setFont("helvetica", "normal");
      doc.text(`Size: ${report.parcelInfo.acres ? `${report.parcelInfo.acres} acres` : "Unknown"}`, margin, y);
      y += lineHeight;
      doc.text(`Zoning: ${report.parcelInfo.zoning || "Unknown"}`, margin, y);
      y += lineHeight;
      if (report.parcelInfo.legalDescription) {
        const lines = doc.splitTextToSize(`Legal Description: ${report.parcelInfo.legalDescription}`, contentWidth);
        doc.text(lines, margin, y);
        y += lineHeight * lines.length;
      }
      y += lineHeight;
      
      // Ownership
      doc.setFontSize(12);
      doc.setFont("helvetica", "bold");
      doc.text("Ownership Information", margin, y);
      y += lineHeight;
      
      doc.setFontSize(10);
      doc.setFont("helvetica", "normal");
      doc.text(`Owner: ${report.ownership.currentOwner || "Unknown"}`, margin, y);
      y += lineHeight;
      if (report.ownership.ownerAddress) {
        doc.text(`Owner Address: ${report.ownership.ownerAddress}`, margin, y);
        y += lineHeight;
      }
      y += lineHeight;
      
      // Tax Information
      doc.setFontSize(12);
      doc.setFont("helvetica", "bold");
      doc.text("Tax Information", margin, y);
      y += lineHeight;
      
      doc.setFontSize(10);
      doc.setFont("helvetica", "normal");
      doc.text(`Assessed Value: ${report.taxes.assessedValue ? `$${report.taxes.assessedValue.toLocaleString()}` : "Unknown"}`, margin, y);
      y += lineHeight;
      doc.text(`Annual Tax: ${report.taxes.taxAmount ? `$${report.taxes.taxAmount.toLocaleString()}` : "Unknown"}`, margin, y);
      y += lineHeight * 2;
      
      // Check if we need a new page
      if (y > 240) {
        doc.addPage();
        y = 20;
      }
      
      // Market Analysis
      doc.setFontSize(12);
      doc.setFont("helvetica", "bold");
      doc.text("Market Analysis", margin, y);
      y += lineHeight;
      
      doc.setFontSize(10);
      doc.setFont("helvetica", "normal");
      doc.text(`Price Per Acre: ${report.marketAnalysis.pricePerAcre ? `$${report.marketAnalysis.pricePerAcre.toLocaleString()}` : "Unknown"}`, margin, y);
      y += lineHeight;
      doc.text(`Estimated Value: ${report.marketAnalysis.estimatedValue ? `$${report.marketAnalysis.estimatedValue.toLocaleString()}` : "Unknown"}`, margin, y);
      y += lineHeight;
      doc.text(`Market Trend: ${report.marketAnalysis.marketTrend}`, margin, y);
      y += lineHeight;
      
      if (report.marketAnalysis.offerPrices) {
        y += lineHeight;
        const offers = report.marketAnalysis.offerPrices;
        doc.text(`Conservative: $${offers.conservative.min.toLocaleString()} - $${offers.conservative.max.toLocaleString()}`, margin, y);
        y += lineHeight;
        doc.text(`Standard: $${offers.standard.min.toLocaleString()} - $${offers.standard.max.toLocaleString()}`, margin, y);
        y += lineHeight;
        doc.text(`Aggressive: $${offers.aggressive.min.toLocaleString()} - $${offers.aggressive.max.toLocaleString()}`, margin, y);
      }
      y += lineHeight * 2;
      
      // Check if we need a new page
      if (y > 240) {
        doc.addPage();
        y = 20;
      }
      
      // Risk Assessment
      doc.setFontSize(12);
      doc.setFont("helvetica", "bold");
      doc.text("Risk Assessment", margin, y);
      y += lineHeight;
      
      doc.setFontSize(10);
      doc.setFont("helvetica", "normal");
      
      if (report.risks.accessIssues.length > 0) {
        doc.text("Access Issues:", margin, y);
        y += lineHeight;
        report.risks.accessIssues.forEach(issue => {
          doc.text(`  - ${issue}`, margin, y);
          y += lineHeight;
        });
      }
      
      if (report.risks.zoningRestrictions.length > 0) {
        doc.text("Zoning Restrictions:", margin, y);
        y += lineHeight;
        report.risks.zoningRestrictions.forEach(restriction => {
          doc.text(`  - ${restriction}`, margin, y);
          y += lineHeight;
        });
      }
      y += lineHeight;
      
      // AI Summary
      if (report.aiSummary) {
        if (y > 180) {
          doc.addPage();
          y = 20;
        }
        
        doc.setFontSize(12);
        doc.setFont("helvetica", "bold");
        doc.text("AI Analysis", margin, y);
        y += lineHeight;
        
        doc.setFontSize(10);
        doc.setFont("helvetica", "normal");
        const aiLines = doc.splitTextToSize(report.aiSummary, contentWidth);
        doc.text(aiLines, margin, y);
      }
      
      // Footer
      const pageCount = doc.getNumberOfPages();
      for (let i = 1; i <= pageCount; i++) {
        doc.setPage(i);
        doc.setFontSize(8);
        doc.setFont("helvetica", "normal");
        doc.text(
          `AcreOS Due Diligence Report - Page ${i} of ${pageCount}`,
          pageWidth / 2,
          doc.internal.pageSize.getHeight() - 10,
          { align: "center" }
        );
      }
      
      // Send PDF
      const pdfBuffer = Buffer.from(doc.output("arraybuffer"));
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="due-diligence-${report.summary.apn}.pdf"`);
      res.send(pdfBuffer);
    } catch (error: any) {
      logger.error("PDF generation error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error("Failed to generate PDF"));
    }
  });

  api.get("/api/properties/:id/report/summary", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = Number(routeParam(req.params.id));
      
      const { getQuickPropertySummary } = await import("./services/dueDiligence");
      const summary = await getQuickPropertySummary(org.id, propertyId);
      
      if (!summary) {
        return Errors.notFound(res, "Property");
      }

      res.json(summary);
    } catch (error: any) {
      logger.error("Quick summary error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error("Failed to get summary"));
    }
  });
  
  // ============================================
  // DEAL CHECKLIST TEMPLATES
  // ============================================
  
  api.get("/api/checklist-templates", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const templates = await storage.getChecklistTemplates(org.id);
    if (templates.length === 0) {
      const initialized = await storage.initializeDefaultChecklistTemplates(org.id);
      return res.json(initialized);
    }
    res.json(templates);
  });
  
  api.get("/api/checklist-templates/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const template = await storage.getChecklistTemplate(org.id, Number(routeParam(req.params.id)));
    // 2026-06-10 (T0-2): same GET/PUT asymmetry as DD templates — the F-D39
    // org check covered PUT/DELETE but missed GET. 404 hides existence.
    if (!template || template.organizationId !== org.id) return Errors.notFound(res, "Template");
    res.json(template);
  });

  api.post("/api/checklist-templates", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const template = await storage.createChecklistTemplate({
        ...omitServerOwnedFields(req.body),
        organizationId: org.id,
      });
      res.status(201).json(template);
    } catch (err) {
      if (err instanceof z.ZodError) {
        return Errors.badRequest(res, err.issues[0].message);
      }
      throw err;
    }
  });

  api.put("/api/checklist-templates/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    // F-D39: refuse to mutate another org's checklist template.
    const existing = await storage.getChecklistTemplate(org.id, Number(routeParam(req.params.id)));
    if (!existing || existing.organizationId !== org.id) return Errors.notFound(res, "Template");
    const template = await storage.updateChecklistTemplate(org.id, Number(routeParam(req.params.id)), req.body);
    if (!template) return Errors.notFound(res, "Template");
    res.json(template);
  });

  api.delete("/api/checklist-templates/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    // F-D39: refuse to delete another org's checklist template.
    const existing = await storage.getChecklistTemplate(org.id, Number(routeParam(req.params.id)));
    if (!existing || existing.organizationId !== org.id) return Errors.notFound(res, "Template");
    await storage.deleteChecklistTemplate(org.id, Number(routeParam(req.params.id)));
    res.status(204).send();
  });
  
  // ============================================
  // DEAL CHECKLISTS
  // ============================================
  
  api.get("/api/deals/:id/checklist", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const dealId = Number(routeParam(req.params.id));
    // Task #2: Verify deal belongs to org before returning checklist (IDOR prevention)
    const deal = await storage.getDeal(org.id, dealId);
    if (!deal) return Errors.notFound(res, "Deal");
    const checklist = await storage.getDealChecklist(org.id, dealId);
    if (!checklist) {
      return res.json(null);
    }
    const completed = checklist.items.filter(item => item.checkedAt || item.completed).length;
    res.json({
      ...checklist,
      completionStatus: {
        completed,
        total: checklist.items.length,
        percentage: Math.round((completed / checklist.items.length) * 100),
      },
    });
  });
  
  api.post("/api/deals/:id/checklist", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = Number(routeParam(req.params.id));
      // Task #2: Verify deal belongs to org (IDOR prevention)
      const deal = await storage.getDeal(org.id, dealId);
      if (!deal) return Errors.notFound(res, "Deal");
      const { templateId } = req.body;
      if (!templateId) {
        return Errors.badRequest(res, "templateId is required");
      }
      const checklist = await storage.applyChecklistTemplateToDeal(org.id, dealId, templateId);
      res.status(201).json(checklist);
    } catch (err: any) {
      Errors.badRequest(res, err.message || "Failed to apply template");
    }
  });

  api.patch("/api/deals/:id/checklist/items/:itemId", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = Number(routeParam(req.params.id));
      // Task #2: Verify deal belongs to org (IDOR prevention)
      const deal = await storage.getDeal(org.id, dealId);
      if (!deal) return Errors.notFound(res, "Deal");
      const user = req.user;
      const userId = user?.id || user?.id;
      const { checked, documentUrl, verification } = req.body;

      // The deal page's toggle writes the same row as the closing checklist;
      // the wire interlock needs its evidence here too (DEFECT-0176).
      let sealed: ReturnType<typeof sealWireAttestation> = null;
      const current = checked !== undefined ? await storage.getDealChecklist(org.id, dealId) : undefined;
      const item = current?.items.find((i) => i.id === routeParam(req.params.itemId));
      const isWire = item?.category === "fraud_gate";
      if (checked) {
        const refusal = item ? await fraudGateRefusal(org.id, dealId, item, verification) : null;
        if (refusal) return Errors.badRequest(res, refusal);
        if (isWire) sealed = sealWireAttestation(verification, userId ?? null);
      }

      const checklist = await storage.updateDealChecklistItem(
        org.id,
        dealId,
        routeParam(req.params.itemId),
        { checked, documentUrl, checkedBy: userId, verification: sealed ?? undefined }
      );
      // Title orders change only after the checklist write landed.
      if (sealed) await stampWireConfirmation(org.id, dealId);
      else if (checked === false && isWire) await withdrawWireConfirmation(org.id, dealId);
      res.json(checklist);
    } catch (err: any) {
      Errors.badRequest(res, err.message || "Failed to update checklist item");
    }
  });
  
  api.get("/api/deals/:id/stage-gate", isAuthenticated, getOrCreateOrg, async (req, res) => {
    const org = req.organization;
    const dealId = Number(routeParam(req.params.id));
    // Task #2: Verify deal belongs to org (IDOR prevention)
    const deal = await storage.getDeal(org.id, dealId);
    if (!deal) return Errors.notFound(res, "Deal");
    // `?to=<stage>` asks about one transition (DEFECT-0180 audit): the deal
    // page pre-checked every status change with the stage-less gate.
    const to = typeof req.query.to === "string" ? req.query.to : undefined;
    const result = await storage.checkStageGate(org.id, dealId, to);
    res.json(result);
  });

  api.get("/api/deals/:id/report", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = Number(routeParam(req.params.id));
      const includeComps = req.query.comps === "true";
      const includeAI = req.query.ai === "true";
      
      // Task #2: Pass org.id to getDeal to scope query (IDOR prevention)
      const deal = await storage.getDeal(org.id, dealId);
      if (!deal) {
        return Errors.notFound(res, "Deal");
      }

      const { generateDueDiligenceReport } = await import("./services/dueDiligence");
      const report = await generateDueDiligenceReport(org.id, deal.propertyId, {
        includeComps,
        includeAI,
      });
      
      res.json({
        ...report,
        deal: {
          id: deal.id,
          type: deal.type,
          status: deal.status,
          offerAmount: deal.offerAmount,
          acceptedAmount: deal.acceptedAmount,
        },
      });
    } catch (error: any) {
      logger.error("Deal due diligence report error", error instanceof Error ? error : undefined);
      Errors.internal(res, error instanceof Error ? error : new Error("Failed to generate report"));
    }
  });
  
  // Enhanced deal stage update with stage gate check
  api.patch("/api/deals/:id/stage", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { stage, force } = req.body;
      const dealId = Number(routeParam(req.params.id));
      const org = req.organization;

      const existingDeal = await storage.getDeal(org.id, dealId);
      if (!existingDeal) return Errors.notFound(res, "Deal");

      // Task #210: Enforce deal status state machine transitions (the shared
      // rule; it also refuses a stage that is not a deal status — this took
      // any string — and a deleted deal; audit of 9ed61f4).
      if (typeof stage !== "string") return Errors.badRequest(res, "stage is required");
      const stageRefusal = validateDealTransition(existingDeal.status, stage);
      if (stageRefusal) return Errors.badRequest(res, stageRefusal);

      if (!force) {
        const stageGate = await storage.checkStageGate(org.id, dealId, stage);
        if (!stageGate.canAdvance) {
          return Errors.badRequest(res, "Cannot advance stage: incomplete required checklist items", { incompleteItems: stageGate.incompleteItems });
        }
      }

      const deal = await storage.updateDeal(dealId, { status: stage }, undefined, org.id);
      if (!deal) return Errors.notFound(res, "Deal");

      // Wave B — this is the Kanban drag / keyboard-move path (client
      // `updateDealStage` → PATCH /api/deals/:id/stage), not just the deal
      // form. It is the most common way a stage actually changes, so the
      // trigger has to fire from here too.
      emitDealStageChanged(org.id, existingDeal, deal);

      // AI-DEF-1 — a drag to Closed is a close: run the same commission
      // seam the PUT form path runs, or the agent's commission is silently
      // never recorded. The helper gates on the transition INTO closed
      // (plus assignment / book / saved-config / amount), so non-close
      // stage moves and unconfigured orgs record nothing.
      maybeRecordDealCommissionOnClose(org, existingDeal.status, deal);

      res.json(deal);
    } catch (err: any) {
      Errors.badRequest(res, err.message || "Failed to update stage");
    }
  });

  // Bulk operations
  api.post("/api/deals/bulk-delete", isAuthenticated, getOrCreateOrg, requirePermission("canDeleteDeals"), async (req, res) => {
    try {
      const org = req.organization;
      const { ids } = req.body;
      if (!Array.isArray(ids) || ids.length === 0) {
        return Errors.badRequest(res, "ids must be a non-empty array");
      }
      const deletedCount = await storage.bulkDeleteDeals(org.id, ids);
      res.json({ deletedCount });
    } catch (err: any) {
      Errors.internal(res, err instanceof Error ? err : new Error("Failed to bulk delete deals"));
    }
  });

  api.post("/api/deals/bulk-update", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { ids, updates } = req.body;
      if (!Array.isArray(ids) || ids.length === 0) {
        return Errors.badRequest(res, "ids must be a non-empty array");
      }
      if (!updates || typeof updates !== "object") {
        return Errors.badRequest(res, "updates must be an object");
      }

      // agent_investor item 3 (cure, audit D1): the raw updates object is
      // passed straight to bulkUpdateDeals, whose protected-field strip does
      // NOT cover assignedTo/dealBook — so run the same org-scoped
      // validation the dedicated assignment route and the generic POST/PUT
      // paths use, or this bulk route stays an unvalidated write path for
      // both fields. Absent fields are undefined and pass untouched.
      const bulkAssignmentRefusal = await dealAssignmentRefusal(updates.assignedTo, updates.dealBook, org.id);
      if (bulkAssignmentRefusal) return Errors.badRequest(res, bulkAssignmentRefusal);

      // Wave B — a bulk stage move is N real transitions, one per deal. Only
      // pay for the pre-image read when `status` is actually part of the
      // update; rows whose status is unchanged emit nothing. A pre-image read
      // failure degrades to "no events" and never fails the bulk write.
      const bulkStatus = typeof updates.status === "string" ? updates.status : null;
      // The state machine, before anything is written (the repository
      // enforces it too; this answers 400 instead of 500 — audit of 9ed61f4).
      if (updates.status !== undefined) {
        if (!bulkStatus) return Errors.badRequest(res, "status must be a deal stage");
        const current = await storage.getDealsByIds(org.id, ids.map((id: unknown) => Number(id)).filter((id: number) => Number.isInteger(id)));
        const blocked = current
          .map((d) => ({ id: d.id, error: validateDealTransition(d.status, bulkStatus) }))
          .filter((b): b is { id: number; error: string } => b.error !== null);
        if (blocked.length > 0) {
          return Errors.badRequest(res, `${blocked.length} deal(s) cannot move to "${bulkStatus}": ${blocked[0].error}`, { blocked });
        }
      }
      let beforeDeals: Array<Awaited<ReturnType<typeof storage.getDeal>>> = [];
      if (bulkStatus) {
        try {
          const numericIds = ids.map((id: unknown) => Number(id)).filter((id: number) => Number.isInteger(id));
          beforeDeals = await Promise.all(numericIds.map((id: number) => storage.getDeal(org.id, id)));
        } catch (err) {
          logger.warn("Bulk deal stage pre-image read skipped (non-fatal)", {
            metadata: { orgId: org.id, error: err instanceof Error ? err.message : String(err) },
          });
        }
      }

      const updatedCount = await storage.bulkUpdateDeals(org.id, ids, updates);

      for (const before of beforeDeals) {
        if (!before) continue;
        emitDealStageChanged(org.id, before, { ...before, status: bulkStatus });
      }

      res.json({ updatedCount });
    } catch (err: any) {
      Errors.internal(res, err instanceof Error ? err : new Error("Failed to bulk update deals"));
    }
  });

  // ─── T23 + T49: Generate Offer Letter PDF + (optionally) send for e-signature ─
  api.post("/api/deals/:id/offer-letter-pdf", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const deal = await storage.getDeal(org.id, Number(routeParam(req.params.id)));
      if (!deal) return Errors.notFound(res, "Deal");

      // The deals table has no apn/propertyAddress — those live on the
      // linked property. Hydrate here so the PDF has the real parcel
      // data instead of "Unknown APN / (no address)". The existing
      // code referenced deal.apn, deal.propertyAddress, and
      // deal.purchasePrice — all undefined at runtime.
      const property = deal.propertyId
        ? await storage.getProperty(org.id, deal.propertyId).catch(() => null)
        : null;

      const { generateOfferLetterPdf } = await import("./services/offerLetterPdf");
      const { sendForEsign, sellerEmail, sellerName, language: requestedLanguage, ...offerData } = req.body;

      // W5b: the letter's language is the customer's choice in this request,
      // else what the owner asked for / the customer set on the seller's lead
      // (shared/outreach/outreachLanguage.ts) — never inferred from the name.
      const { isOutreachLanguage, outreachLanguageForLead } = await import("@shared/outreach/outreachLanguage");
      const sellerLead = property?.sellerId ? await storage.getLead(org.id, property.sellerId).catch(() => undefined) : undefined;
      const letterLanguage = isOutreachLanguage(requestedLanguage)
        ? requestedLanguage
        : outreachLanguageForLead(sellerLead ?? null).language;
      // The customer's own words in the letter get the same ethical-outreach
      // check as any outreach copy, in either language.
      if (typeof offerData.customMessage === "string" && offerData.customMessage.trim()) {
        const { checkOutreachTemplate, refusesSend } = await import("@shared/regulatory/ethicalOutreach");
        const findings = checkOutreachTemplate({ text: offerData.customMessage });
        if (refusesSend(findings)) {
          return Errors.badRequest(res, "The letter's message reads as deceptive to a landowner. Nothing was generated.", { outreachCheck: findings });
        }
      }

      const propertyAddress = property
        ? [property.address, property.city, property.state, property.zip]
            .filter(Boolean)
            .join(", ")
        : undefined;

      const buffer = await generateOfferLetterPdf({
        orgName: org.name || "Buyer",
        orgEmail: org.settings?.companyEmail,
        orgPhone: org.settings?.companyPhone,
        sellerName: sellerName || "Property Owner",
        apn: property?.apn || "Unknown",
        propertyAddress: propertyAddress || offerData.propertyAddress,
        legalDescription: property?.legalDescription || offerData.legalDescription,
        acres: property?.sizeAcres != null ? Number(property.sizeAcres) : offerData.acres,
        state: property?.state || offerData.state,
        county: property?.county || offerData.county,
        purchasePrice: Number(deal.acceptedAmount || deal.offerAmount || offerData.purchasePrice || 0),
        earnestMoneyDeposit: offerData.earnestMoneyDeposit,
        closingDays: offerData.closingDays ?? 30,
        offerExpirationDays: offerData.offerExpirationDays ?? 10,
        ...offerData,
        language: letterLanguage,
      });

      if (sendForEsign && sellerEmail) {
        // Native e-sign path. The previous branch routed to
        // eSigningService.sendOfferLetterForSignature() — a function that
        // was never exported and would 500 at runtime. Now: save the PDF
        // as a generated document, stamp a seller signer, mint an HMAC
        // signing link per server/services/signingTokens.ts, return the
        // link for the operator to paste into their own outreach.
        const { makeSigningToken } = await import("./services/signingTokens");
        const title = `Purchase Offer — ${propertyAddress || property?.apn || `Deal #${deal.id}`}`;
        const signerId = `signer-${clock.nowMs()}-seller`;
        const signers = [
          {
            id: signerId,
            name: sellerName || "Seller",
            email: sellerEmail,
            role: "seller",
            order: 1,
          },
        ];
        const genDoc = await storage.createGeneratedDocument({
          organizationId: org.id,
          name: title,
          type: "offer_letter",
          dealId: deal.id,
          propertyId: deal.propertyId ?? null,
          // Content is the base64-encoded PDF since we don't have file storage
          // wired in this path — the public signing page will surface a link
          // for the seller to read the letter (PDF served via /pdf route).
          content: null,
          status: "pending_signature",
          esignProvider: "native",
          esignStatus: "pending",
          signers,
          sentAt: clock.now(),
          expiresAt: new Date(clock.nowMs() + 30 * 24 * 60 * 60 * 1000),
        });
        const base = (process.env.APP_URL || req.headers.origin || "").toString().replace(/\/$/, "");
        const url = `${base}/sign/${genDoc.id}?s=${encodeURIComponent(signerId)}&t=${makeSigningToken(genDoc.id, signerId)}`;
        return res.json({
          pdfGenerated: true,
          documentId: genDoc.id,
          signingLinks: [
            { signerId, name: signers[0].name, email: sellerEmail, role: "seller", url },
          ],
        });
      }

      res.set("Content-Type", "application/pdf");
      res.set("Content-Disposition", `attachment; filename="offer-${deal.id}.pdf"`);
      res.send(buffer);
    } catch (err: any) {
      Errors.internal(res, err instanceof Error ? err : new Error(err.message));
    }
  });

  // -----------------------------------------------------------------------
  // Deal Handoff Workflow (T55)
  // -----------------------------------------------------------------------


  // GET /api/deals/:dealId/handoffs — handoffs for a specific deal
  app.get("/api/deals/:dealId/handoffs", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const handoffs = await getHandoffsForDeal(req.organization.id, parseInt(routeParam(req.params.dealId)));
      res.json(handoffs);
    } catch (err: any) {
      Errors.internal(res, err instanceof Error ? err : new Error(err.message));
    }
  });

  // POST /api/deals/:dealId/handoffs — initiate a handoff
  app.post("/api/deals/:dealId/handoffs", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { fromTeamMemberId, toTeamMemberId, fromRole, toRole, notes, customChecklist } = req.body;
      if (!fromTeamMemberId || !toTeamMemberId || !fromRole || !toRole) {
        return Errors.badRequest(res, "fromTeamMemberId, toTeamMemberId, fromRole, and toRole are required");
      }
      const handoff = await initiateHandoff(req.organization.id, {
        dealId: parseInt(routeParam(req.params.dealId)),
        fromTeamMemberId,
        toTeamMemberId,
        fromRole,
        toRole,
        notes: notes || "",
        customChecklist,
      });
      res.status(201).json(handoff);
    } catch (err: any) {
      Errors.internal(res, err instanceof Error ? err : new Error(err.message));
    }
  });

  // PATCH /api/deals/handoffs/:handoffId/checklist/:itemId — toggle checklist item
  app.patch("/api/deals/handoffs/:handoffId/checklist/:itemId", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const { completed } = req.body;
      const handoff = await updateHandoffChecklist(
        req.organization.id,
        routeParam(req.params.handoffId),
        routeParam(req.params.itemId),
        !!completed
      );
      res.json(handoff);
    } catch (err: any) {
      Errors.internal(res, err instanceof Error ? err : new Error(err.message));
    }
  });

  // POST /api/deals/handoffs/:handoffId/complete — complete the handoff
  app.post("/api/deals/handoffs/:handoffId/complete", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const handoff = await completeHandoff(req.organization.id, routeParam(req.params.handoffId));
      res.json(handoff);
    } catch (err: any) {
      Errors.badRequest(res, err.message);
    }
  });

  // POST /api/deals/:id/advance-stage — move a deal to the next pipeline stage.
  // Used by the SwipeableCard right-swipe gesture on mobile deal cards.
  // Respects the same state-machine transition table as the PUT endpoint.
  app.post("/api/deals/:id/advance-stage", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res) => {
    try {
      const orgId = getOrganizationId(req);
      const dealId = Number(routeParam(req.params.id));
      if (isNaN(dealId)) return Errors.badRequest(res, "Invalid deal ID");

      const existingDeal = await storage.getDeal(orgId, dealId);
      if (!existingDeal) return Errors.notFound(res, "Deal");

      const currentStatus = existingDeal.status || "negotiating";
      const allowedNext = DEAL_STATUS_TRANSITIONS[currentStatus];
      if (!allowedNext || allowedNext.length === 0) {
        return Errors.badRequest(res, `Deal is already at its final stage (${currentStatus})`);
      }

      // Advance to the first non-cancelled next stage — skip "cancelled" so a
      // right-swipe can never accidentally cancel a deal.
      const nextStatus = allowedNext.find((s) => s !== "cancelled");
      if (!nextStatus) {
        return Errors.badRequest(res, `No forward stage available from ${currentStatus}`);
      }

      const deal = await storage.updateDeal(dealId, { status: nextStatus }, undefined, orgId);

      // Wave B — the swipe/advance path is a stage transition like any other.
      emitDealStageChanged(orgId, existingDeal, deal);

      // AI-DEF-1 — advancing from in_escrow lands on "closed" (the first
      // non-cancelled successor), and that close must record the same
      // commission the other close paths record. The helper no-ops for
      // every non-close advance.
      maybeRecordDealCommissionOnClose({ id: orgId }, existingDeal.status, deal);

      const user = req.user;
      const userId = user?.id;
      await storage.createAuditLogEntry({
        organizationId: orgId,
        userId,
        action: "update",
        entityType: "deal",
        entityId: dealId,
        changes: { before: { status: currentStatus }, after: { status: nextStatus }, fields: ["status"] },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });

      logger.info("Deal advanced via swipe gesture", { dealId, orgId, from: currentStatus, to: nextStatus });
      res.json({ deal, previousStatus: currentStatus, nextStatus });
    } catch (err) {
      return Errors.internal(res, err as Error);
    }
  });

  // =========================================================================
  // Dual-agency disclosure TRACKER (STAGE 3 — record-only, migration 0226)
  // -------------------------------------------------------------------------
  // Behind the existing Deals door. This RECORDS what the operator asserts and
  // uploads — it NEVER generates, sends, or e-signs a disclosure. Legal-signing
  // is a founder-only hard-stop, so there is deliberately no document generation,
  // no counterparty send, and no e-signature path here. `disclosureDocRef` is a
  // reference to a document the OPERATOR uploaded ELSEWHERE; it is stored, not
  // produced. Every response echoes recordOnly:true to make this explicit.
  // =========================================================================
  const RECORD_ONLY_NOTICE =
    "Record only. AcreOS does not generate, send, or e-sign dual-agency disclosures — " +
    "legal signing is founder-restricted. This tracks a disclosure you produced and handled elsewhere.";

  // GET /api/deals/:id/dual-agency — read the recorded tracker for a deal.
  api.get("/api/deals/:id/dual-agency", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res) => {
    try {
      const orgId = getOrganizationId(req);
      const dealId = parseInt(routeParam(req.params.id), 10);
      if (!Number.isInteger(dealId)) return Errors.badRequest(res, "Invalid deal id");
      const deal = await storage.getDeal(orgId, dealId);
      if (!deal) return Errors.notFound(res, "Deal");
      res.json({
        dealId: deal.id,
        dualAgencySide: deal.dualAgencySide ?? null,
        disclosureAcknowledgedAt: deal.disclosureAcknowledgedAt ?? null,
        disclosureDocRef: deal.disclosureDocRef ?? null,
        recordOnly: true,
        notice: RECORD_ONLY_NOTICE,
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // PUT /api/deals/:id/dual-agency — record (human-initiated) the tracker.
  // Only writes operator-provided values; performs no generation or signing.
  const dualAgencySchema = z.object({
    dualAgencySide: z.enum(["seller", "buyer", "dual"]).nullable().optional(),
    // Convenience: true stamps the acknowledgement at "now", false clears it.
    disclosureAcknowledged: z.boolean().optional(),
    // Or set an explicit acknowledgement date the operator is recording.
    disclosureAcknowledgedAt: z.string().datetime().nullable().optional(),
    // A reference (URL/id) to a document the OPERATOR uploaded elsewhere.
    disclosureDocRef: z.string().max(2048).nullable().optional(),
  });

  api.put("/api/deals/:id/dual-agency", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res) => {
    try {
      const orgId = getOrganizationId(req);
      const dealId = parseInt(routeParam(req.params.id), 10);
      if (!Number.isInteger(dealId)) return Errors.badRequest(res, "Invalid deal id");
      const parsed = dualAgencySchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      const deal = await storage.getDeal(orgId, dealId);
      if (!deal) return Errors.notFound(res, "Deal");

      const body = parsed.data;
      const updates: Partial<InsertDeal> = {};
      if (body.dualAgencySide !== undefined) updates.dualAgencySide = body.dualAgencySide;
      if (body.disclosureDocRef !== undefined) updates.disclosureDocRef = body.disclosureDocRef;
      // Explicit date wins; otherwise the boolean toggles the acknowledgement.
      if (body.disclosureAcknowledgedAt !== undefined) {
        updates.disclosureAcknowledgedAt = body.disclosureAcknowledgedAt
          ? new Date(body.disclosureAcknowledgedAt)
          : null;
      } else if (body.disclosureAcknowledged !== undefined) {
        updates.disclosureAcknowledgedAt = body.disclosureAcknowledged ? clock.now() : null;
      }

      const updated = await storage.updateDeal(dealId, updates, undefined, orgId);
      res.json({
        dealId: updated.id,
        dualAgencySide: updated.dualAgencySide ?? null,
        disclosureAcknowledgedAt: updated.disclosureAcknowledgedAt ?? null,
        disclosureDocRef: updated.disclosureDocRef ?? null,
        recordOnly: true,
        notice: RECORD_ONLY_NOTICE,
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // =========================================================================
  // Deal-to-agent assignment + client/own-book tag (agent_investor item 3,
  // server half; columns from migration 0226)
  // -------------------------------------------------------------------------
  // The dedicated, disciplined writer for `deals.assignedTo` and
  // `deals.dealBook`. Before this route the only writers were the generic
  // deal create/update schemas, which accepted any integer assignee and any
  // string book tag with no org check (those paths now run the same
  // validation — see dealAssignmentRefusal). Here the deal is read within
  // the caller's org (404 hides a foreign deal's existence, same as the
  // dual-agency tracker above) and a non-null assignee must be an active
  // team member of THIS org, so a cross-org assignment cannot be written.
  //
  // Money discipline: this moves NO money and records NO commission. It only
  // sets the two fields the existing deal-close seam reads — at close, a
  // commission is recorded only when the deal has an assigned agent, its
  // book is not 'own_investment', AND the org has saved its own commission
  // rates (hasCommissionConfig). AcreOS stays a records tool.
  // =========================================================================
  const ASSIGNMENT_NOTICE =
    "Records only. Assigning a deal and tagging its book records no commission and moves no money — " +
    "a commission is recorded when the deal closes, only if your workspace has saved its own commission rates.";

  const dealAssignmentSchema = z
    .object({
      // A team_members.id of this org, or null to unassign.
      assignedTo: z.number().int().positive().nullable().optional(),
      // 'client' = a brokerage transaction; 'own_investment' = the agent's
      // own buy/sell (never a commission); null clears the tag (legacy rows
      // with a null book are read as client deals).
      dealBook: z.enum(["client", "own_investment"]).nullable().optional(),
    })
    .refine((b) => b.assignedTo !== undefined || b.dealBook !== undefined, {
      message: "Nothing to update: send assignedTo, dealBook, or both.",
    });

  // PUT /api/deals/:id/assignment — assign/unassign the deal's agent and/or
  // tag its book. Either field may be sent alone.
  api.put("/api/deals/:id/assignment", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res) => {
    try {
      const orgId = getOrganizationId(req);
      const dealId = parseInt(routeParam(req.params.id), 10);
      if (!Number.isInteger(dealId) || dealId <= 0) return Errors.badRequest(res, "Invalid deal id");
      const parsed = dealAssignmentSchema.safeParse(req.body);
      if (!parsed.success) return Errors.validationFailed(res, parsed.error.issues);
      const deal = await storage.getDeal(orgId, dealId);
      if (!deal) return Errors.notFound(res, "Deal");

      const body = parsed.data;
      const refusal = await dealAssignmentRefusal(body.assignedTo, body.dealBook, orgId);
      if (refusal) return Errors.badRequest(res, refusal);

      const updates: Partial<InsertDeal> = {};
      if (body.assignedTo !== undefined) updates.assignedTo = body.assignedTo;
      if (body.dealBook !== undefined) updates.dealBook = body.dealBook;

      const updated = await storage.updateDeal(dealId, updates, undefined, orgId);

      // Audit trail — the same entry shape the deal-create route writes.
      // The write has committed; an audit failure is logged, never hidden,
      // and never turns the committed assignment into a false failure.
      try {
        await storage.createAuditLogEntry({
          organizationId: orgId,
          userId: req.user?.id,
          action: "update",
          entityType: "deal",
          entityId: dealId,
          changes: {
            before: { assignedTo: deal.assignedTo ?? null, dealBook: deal.dealBook ?? null },
            after: { assignedTo: updated.assignedTo ?? null, dealBook: updated.dealBook ?? null },
            fields: Object.keys(updates),
          },
          ipAddress: req.ip || req.socket?.remoteAddress,
          userAgent: req.headers["user-agent"],
        });
      } catch (auditErr) {
        logger.warn("deal assignment audit log failed (non-fatal)", {
          metadata: { dealId, error: auditErr instanceof Error ? auditErr.message : String(auditErr) },
        });
      }

      res.json({
        dealId: updated.id,
        assignedTo: updated.assignedTo ?? null,
        dealBook: updated.dealBook ?? null,
        recordsOnly: true,
        notice: ASSIGNMENT_NOTICE,
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

}
