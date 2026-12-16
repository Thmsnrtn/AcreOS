import type { Express, Request, Response, NextFunction } from "express";
import { limitsTierFor } from "@shared/billing/tier-limits";
import { type AuthenticatedRequest, getUserId } from "./types/request";
import express from "express";
import type { Server } from "http";
import crypto from "crypto";
import { storage, db } from "./storage";
import { LeadsAreDistinctParcelsError, MergeLeadNotFoundError } from "./storage/leadMergeErrors";
import { assertPurpose, PURPOSE_CODES, PurposeRequiredError, recordPurpose, type PurposeEntry } from "./services/purposeLedger";
import { LegalHoldViolationError } from "./services/legalHold";

// Auth imports
import { clerkMiddleware, isAuthenticated, registerAuthRoutes, requireFounder } from "./auth";
import { primaryAuthorizedParties } from "./auth/tokenClaims";
import { e2eTestAuthEnabled, e2eTokenAuthEnabled } from "./auth/testAuth";

// Feature routes (Router-based)
import { registerAIOperationsRoutes } from "./routes-ai-operations";
import marketplaceRouter from "./routes-marketplace";
import landCreditRouter from "./routes-land-credit";
import acquisitionRadarRouter from "./routes-acquisition-radar";
import customerLetterRouter from "./routes-customer-letter";
import portfolioOptimizerRouter from "./routes-portfolio-optimizer";
import avmRouter from "./routes-avm";
import cashFlowRouter from "./routes-cash-flow";
// Deal Hunter retired 2026-06-08 — sourcing role lives in /deals/discover (dealFeedEngine).
// Academy retired 2026-06-08 — education + AI tutor module removed.
// Satellite/Vision AI deleted 2026-08-01 (deletion-ledger row: Satellite / Vision AI, founder-authorized drop).
import capitalMarketsRouter from "./routes-capital-markets";
import documentIntelligenceRouter from "./routes-document-intelligence";
import marketIntelligenceRouter from "./routes-market-intelligence";
import complianceRouter from "./routes-compliance";
import taxResearcherRouter from "./routes-tax-researcher";
import dealUnderwritingRouter from "./routes-deal-underwriting";

// Phase 2-4 new feature routes
import voiceLearningRouter from "./routes-voice-learning";
import whiteLabelRouter from "./routes-white-label";
import realtimeRouter from "./routes-realtime";
import paxInsightsRouter from "./routes-pax-insights";
import paxControlsRouter from "./routes-pax-controls";
import todayRouter from "./routes-today";
import todayBriefsRouter from "./routes-today-briefs";
import parcelAlertsRouter from "./routes-parcel-alerts";
import parcelBiographyRouter from "./routes-parcel-biography";
// Voice AI deleted 2026-08-01 (deletion-ledger row: Voice / AI voice, founder-authorized drop).
import regulatoryRouter from "./routes-regulatory";
import notificationsRouter from "./routes-notifications";
import marketWatchlistRouter from "./routes-market-watchlist";

// Wave 8: New service routes (T141-T160)
import dispositionRouter from "./routes-disposition";
import sellerIntentRouter from "./routes-seller-intent";
import portfolioSentinelRouter from "./routes-portfolio-sentinel";
import portfolioPnlRouter from "./routes-portfolio-pnl";
// Commission routes are the direct, zod-validated, admin-scoped handlers in
// routes-organization.ts (client/src/pages/commissions.tsx calls GET /config,
// GET /summaries, POST /:id/pay and GET /statement/:teamMemberId; GET / and
// POST / were deleted 2026-11-06, W2-AGENT, with no caller). The former standalone
// routes-commissions.ts router was a duplicate mount at the same base with a
// swapped-argument recordDealCommission bug and un-called paths (/agents,
// /deal, /:id/payment); removed 2026-08 (Wave 2 pass C) so there is a single
// source of truth.
import certificationRouter from "./routes-certification";
import buyerQualificationRouter from "./routes-buyer-qualification";
import dueDiligenceRouter from "./routes-due-diligence";
import dealPatternsRouter from "./routes-deal-patterns";
import priceOptimizerRouter from "./routes-price-optimizer";

// Phase 5-6 new routes
import investorVerificationRouter from "./routes-investor-verification";
import buyerNetworkRouter from "./routes-buyer-network";
import dealRoomsRouter from "./routes-deal-rooms";
import dataApiRouter from "./routes-data-api";
import apiDocsRouter, { registerApiDocsApp } from "./routes-api-docs";
import portfolioHealthRouter from "./routes-portfolio-health";
import gdprRouter from "./routes-gdpr";
import metricsRouter, { recordRequestWithMetrics } from "./routes-metrics";
import bulkRouter from "./routes-bulk";
import leadEnrichmentRouter from "./routes-lead-enrichment";
import skipTracingRouter from "./routes-skip-tracing";
import territoriesRouter from "./routes-territories";
import zoningRouter from "./routes-zoning";
import titleSearchRouter from "./routes-title-search";
import propertyEnrichmentRouter from "./routes-property-enrichment";
import decisionsRouter from "./routes-decisions";
import opportunitiesRouter from "./routes-opportunities";
import scenariosRouter from "./routes-scenarios";
import flipDecisionRouter from "./routes-flip-decision";
import creativeFinanceDecisionRouter from "./routes-creative-finance-decision";
import buyAndHoldUnderwritingRouter from "./routes-buy-and-hold-underwriting";
import wholesaleBuyBoxRouter from "./routes-wholesale-buy-box";
import wholesaleUnderwritingRouter from "./routes-wholesale-underwriting";
import wholesaleDispositionRouter from "./routes-wholesale-disposition";
import noteUnderwritingRouter from "./routes-note-underwriting";
import taxUnderwritingRouter from "./routes-tax-underwriting";
import commercialUnderwritingRouter from "./routes-commercial-underwriting";
import strUnderwritingRouter from "./routes-str-underwriting";
import mobileHomeUnderwritingRouter from "./routes-mobile-home-underwriting";
import agentOwnBookDecisionRouter from "./routes-agent-own-book-decision";
import multifamilyUnderwritingRouter from "./routes-multifamily-underwriting";
import exchange1031Router from "./routes-exchange-1031";
import dunningRouter from "./routes-dunning";
import onboardingRouter from "./routes-onboarding";
import preferencesRouter from "./routes-preferences";
import tenantThemeRouter from "./routes-tenant-theme";
import uiStateRouter from "./routes-ui-state";
import byokRouter from "./routes-byok";
import mailboxRouter from "./routes-mailbox";
import personaRouter from "./routes-persona";
import needsOnboardingRouter from "./routes-needs-onboarding";
import acquisitionUtmRouter from "./routes-acquisition-utm";
import { registerPublicHealthRoutes } from "./routes-health";
import { registerMarketingTouchRoutes } from "./routes-marketing-touch";
import publicParcelCheckRouter from "./routes-public-parcel-check";
import publicParcelReportRouter, { registerPublicParcelReportPages } from "./routes-public-parcel-report";
import { registerPublicLandRoutes } from "./routes-public-land";
import { registerAcquisitionOfferRoutes, registerPublicOfferRoutes } from "./routes-acquisition-offers";
import { registerFounderCreatorRoutes } from "./routes-founder-creators";
import aiDisclosureRouter from "./routes-ai-disclosure";
import paxDisclosureRouter from "./routes-pax-disclosure";
import featureFlagsRouter from "./routes-feature-flags";
import epicServicesRouter from "./routes-epic-services";
import dataIntelligenceRouter from "./routes-data-intelligence";
import taxDelinquentRouter from "./routes-tax-delinquent";
import matchingRouter from "./routes-matching";
import kpisRouter from "./routes-kpis";
import cohortAnalysisRouter from "./routes-cohort-analysis";
import propertyTaxRouter from "./routes-property-tax";
import recordingFeesRouter from "./routes-recording-fees";
import bookkeepingRouter from "./routes-bookkeeping";
import accountingRouter from "./routes-accounting";
import evalRouter from "./routes-eval";
import abTestsRouter from "./routes-ab-tests";
import doddFrankRouter from "./routes-dodd-frank";
import fieldScoutRouter from "./routes-field-scout";
import dealFeedRouter from "./routes-deal-feed";
import commentsRouter from "./routes-comments";

// Phase 1: Communication features
import { registerInboundEmailRoutes, registerInboundEmailWebhookRoute } from "./routes-inbound-email";
import { registerSendGridEventRoutes } from "./routes-sendgrid-events";
import { registerSesEventRoutes } from "./routes-ses-events";
// Eleonora deliverability — Phase 1 §10 / Week 7-8.
import { registerDeliverabilityRoutes } from "./routes-deliverability";

// Rate limiting middleware
import { webhookLimiter } from "./middleware/rateLimit";
import { mountIdentityRateLimiters } from "./middleware/identityRateLimiters";
import { aiRateLimit } from "./middleware/aiRateLimit";
import { paxChatGuard, compsGuard } from "./middleware/expensiveEndpointGuard";


// White-label domain middleware
import { whiteLabelDomainMiddleware } from "./middleware/white-label-domain";
import { correlationIdMiddleware } from "./middleware/correlationId";

// Feature flag gate middleware
import { featureGate, requireLadderFlag } from "./middleware/featureGate";

// MCP handler
import { mcpHandler } from "./mcp-server";
// MCP Streamable HTTP endpoint (Tahoe E12) — AcreOS as a tool server for
// external AI agents. Bearer-API-key authed, org-scoped, read-mostly subset
// of the App Intent registry.
import { mcpStreamableHttpHandler } from "./mcp/streamableHttp";

// Org middleware
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { requirePermission } from "./utils/permissions";
import { z } from "zod";
// F-A04-1: Prompt injection guard
import { promptInjectionMiddleware } from "./middleware/promptInjection";
// SEC-004: CSRF protection for state-changing requests
import { csrfProtection } from "./middleware/csrf";
// Phase 4: Request timeout middleware (30s timeout → 504)
import { requestTimeout } from "./middleware/security";
// R4: Clerk-native MFA enforcement (replaces broken in-house require2FA).
// See server/middleware/requireClerkMFA.ts for the decision matrix.
import { requireClerkMFA } from "./middleware/requireClerkMFA";
import { createClerkProxyHandler } from "./middleware/clerkProxy";

// Domain route modules
import { registerDashboardRoutes } from "./routes-dashboard";
import { registerJobHealthRoutes } from "./routes-job-health";
import { registerAdminAuditLogRoutes } from "./routes-admin-audit";
import { registerCustomerAuditRoutes } from "./routes-customer-audit";
import { registerAdminComplianceRoutes } from "./routes-admin-compliance";
import { registerTransparencyRoutes } from "./routes-transparency";
import { registerPaxAppealRoutes } from "./routes-pax-appeals";
import { registerFounderAppealRoutes } from "./routes-founder-appeals";
import { registerFounderRecourseRoutes } from "./routes-founder-recourse";
import { registerOrganizationRoutes } from "./routes-organization";
import { registerTeamReadinessRoutes } from "./routes-team-readiness";
import { registerLeadRoutes } from "./routes-leads";
import { registerUnderwritingDefaultsRoutes } from "./routes-underwriting-defaults";
import { registerPropertyRoutes } from "./routes-properties";
import { registerDealRoutes } from "./routes-deals";
import { registerFinanceRoutes } from "./routes-finance";
import { registerDocumentRoutes } from "./routes-documents";
import { registerCampaignRoutes } from "./routes-campaigns";
import { registerOutreachMailRoutes } from "./routes-outreach-mail";
import { registerEddmRoutes } from "./routes-eddm";
import { registerAIRoutes } from "./routes-ai";
import aiDraftRouter from "./routes-ai-draft";
import { registerBillingRoutes, registerStripeConnectWebhookRoute } from "./routes-billing";
import { registerSubscriptionRoutes } from "./routes-subscription";
import { registerBorrowerRoutes } from "./routes-borrower";
import { registerNoteRoutes } from "./routes-notes";
import { registerNoteAcquisitionRoutes } from "./routes-note-acquisitions";
import { registerNoteTapeRoutes } from "./routes-note-tape";
import { registerNoteRecordRoutes } from "./routes-note-record";
import { registerNoteWorkoutRoutes } from "./routes-note-workout";
import { registerNoteDelinquencyRoutes } from "./routes-note-delinquency";
import { registerNoteOriginationRoutes } from "./routes-note-origination";
import { registerServicerRoutes } from "./routes-servicer";
import { registerTaxCertificateRoutes } from "./routes-tax-certificates";
import { registerTaxRuleRoutes } from "./routes-tax-rules";
import { registerTaxWatchRoutes } from "./routes-tax-watches";
import { registerTaxProcedureRoutes } from "./routes-tax-procedures";
import { registerQuietTitleRoutes } from "./routes-quiet-title";
import { registerWholesalerRuleRoutes } from "./routes-wholesaler-rules";
import { registerEarnestMoneyRoutes } from "./routes-earnest-money";
import { registerDoubleCloseRoutes } from "./routes-double-close";
import { registerBuyerBlastRoutes } from "./routes-buyer-blasts";
import { registerWholesalerDashboardRoutes } from "./routes-wholesaler-dashboard";
import { registerBuyerAnalyticsRoutes } from "./routes-buyer-analytics";
import { registerSubdivisionRoutes } from "./routes-subdivisions";
import { registerPermitTrackerRoutes } from "./routes-permit-tracker";
import { registerLotBasisRoutes } from "./routes-lot-basis";
import { registerLotPricingRoutes } from "./routes-lot-pricing";
import { registerCountyTimelineRoutes } from "./routes-county-timelines";
import { registerSubdivisionPlanRoutes } from "./routes-subdivision-plans";
import { registerSubdivisionScreenRoutes } from "./routes-subdivision-screen";
import { registerSubdivisionDecisionRoutes } from "./routes-subdivision-decision";
import { registerCcrTemplateRoutes } from "./routes-ccr-templates";
import { registerRehabRoutes } from "./routes-rehabs";
import { registerRehabPhotoRoutes } from "./routes-rehab-photos";
import { registerObjectDocumentRoutes } from "./routes-object-documents";
import { registerDriveModeRoutes } from "./routes-drive-mode";
import { registerContractorRoutes } from "./routes-contractors";
import { registerArvRoutes } from "./routes-arv";
import { registerFlipAnalyzerRoutes } from "./routes-flip-analyzer";
import { registerBidEstimateRoutes } from "./routes-bid-estimates";
import { registerConstructionDrawRoutes } from "./routes-construction-draws";
import { registerRentalRoutes } from "./routes-rentals";
import { registerRentLedgerRoutes } from "./routes-rent-ledger";
import { registerPropertyExpenseRoutes } from "./routes-property-expenses";
import { registerAccountSecurityRoutes } from "./routes-account-security";
import { registerFounderLetterRoutes } from "./routes-founder-letters";
import { registerFeedbackRoutes } from "./routes-feedback";
import { registerRosyRiverRoutes } from "./routes-rosy-river";
import { registerAgentPrereqsRoute } from "./routes-agent-prereqs";
import { registerPublicTrustRoutes } from "./routes-public-trust";
import { registerDataSourcesRoutes } from "./routes-data-sources";
import { registerIncidentRoutes } from "./routes-incidents";
import { registerErrorBudgetRoute } from "./routes-error-budget";
import { registerWorkerHeartbeatRoute } from "./routes-worker-heartbeat";
import { registerCohortRetentionRoutes } from "./routes-cohort-retention";
import { registerCustomerHealthRoutes } from "./routes-customer-health";
import { registerCohortLtvRoutes } from "./routes-cohort-ltv";
import { registerPaxQualityRoutes } from "./routes-pax-quality";
import { registerPaxTracesRoutes } from "./routes-pax-traces";
import { registerPaxCalibrationRoutes } from "./routes-pax-calibration";
import { registerFounderCustomersRoutes } from "./routes-founder-customers";
import { registerFounderPulseRoutes } from "./routes-founder-pulse";
import { registerFounderCoverageRoutes } from "./routes-founder-coverage";
import { registerFounderCountySupplyRoutes } from "./routes-founder-county-supply";
import { registerFounderPaidDataEvalRoutes } from "./routes-founder-paid-data-eval";
import { registerCountyCoverageRoutes } from "./routes-county-coverage";
import { registerLandDataRoutes } from "./routes-land-data";
import { registerFounderCostRoutes } from "./routes-founder-cost";
import { registerOpsRoutes } from "./routes-ops";
import { registerLedgerRoutes } from "./routes-ledger";
import { registerKillSwitchRoutes } from "./routes-killswitches";
import { registerFounderAuditRoutes } from "./routes-founder-audit";
import { registerFounderLifeCockpitRoutes } from "./routes-founder-life-cockpit";
import { registerPublicDealRoomRoute } from "./routes-deal-rooms";
import { registerFounderFinancialsRoutes } from "./routes-founder-financials";
import { registerLifecycleRoutes } from "./routes-lifecycle";
import { registerApiContractRoutes, registerApiVersionHeader } from "./routes-api-contract";
import { registerPrivacyDsarRoutes } from "./routes-privacy-dsar";
import { registerPaxAuditRoutes } from "./routes-pax-audit";
import { registerSoleneAuditRoutes } from "./routes-solene-audit";
import { registerSolenePageRoutes } from "./routes-solene-page";
import { registerMorningPulseRoutes } from "./routes-morning-pulse";
import { registerAutopilotRoutes } from "./routes-autopilot";
import { registerSoleneChatRoutes } from "./routes-solene-chat";
import { registerFounderMoneyRoutes } from "./routes-founder-money";
import { registerFounderForecastingRoutes } from "./routes-founder-forecasting";
import { registerPublicOwnerOptOutRoutes } from "./routes-owner-optout";
import { registerFounderOwnerOptOutRoutes } from "./routes-founder-owner-optout";
import { registerGivingRoutes } from "./routes-giving";
import { registerTrustCheckRoutes } from "./routes-trust-checks";
import { registerFounderCustomerOutcomeRoutes } from "./routes-founder-customer-outcomes";
import { registerGrowthRoutes } from "./routes-growth";
import { registerAgentClaimsRoutes } from "./routes-agent-claims";
import { registerDispatchRoutes } from "./routes-dispatch";
import { registerErrorBoundaryRoutes } from "./routes-error-boundary";
import { registerErrorBoundaryAggregatorRoutes } from "./routes-error-boundary-aggregator";
import { registerIrisPerfRoutes } from "./routes-iris-perf";
import { registerSorenSeoRoutes } from "./routes-soren-seo";
import { registerBeatriceRegWatchRoutes } from "./routes-beatrice-regwatch";
import { registerExternalWatchRoutes } from "./routes-external-watch";
import { registerTeamImprovementRoutes } from "./routes-team-improvement";
import { registerTeamSystemAuditRoutes } from "./routes-team-system-audit";
import { registerFounderComplianceRoutes } from "./routes-founder-compliance";
import { registerMoveInspectionRoutes } from "./routes-move-inspections";
import { registerRentRollImportRoutes } from "./routes-rent-roll-import";
import { registerPlanProposalRoutes } from "./routes-plan-proposals";
import { registerFounderBypassRoutes } from "./routes-founder-bypass";
import { registerFounderCollabRoutes } from "./routes-founder-collab";
import { registerOnboardingFunnelRoutes } from "./routes-onboarding-funnel";
import { registerPaxContextRoutes } from "./routes-pax-context";
import { registerMaintenanceTicketRoutes } from "./routes-maintenance-tickets";
import { registerInvestorAnalyticsRoutes } from "./routes-investor-analytics";
import { registerAdminRoutes } from "./routes-admin";
import { registerAdminRecoveryRoutes } from "./routes-admin-recovery";
import { registerDsarRoutes } from "./routes-dsar";
import { registerLegalHoldRoutes } from "./routes-legal-holds";
import { registerSubProcessorRoutes } from "./routes-sub-processors";
import { registerActivationRoutes } from "./routes-activation";
import { registerMlSnapshotsRoutes } from "./routes-ml-snapshots";
import { registerEtlRoutes } from "./routes-etl";
import { registerPromptVersionsRoutes } from "./routes-prompt-versions";
import { registerEliteFeatureRoutes, registerMetaLeadAdsWebhookRoutes } from "./routes-elite-features";
import { registerSyndicationRoutes } from "./routes-syndication";
import { registerCoreAIRoutes } from "./routes-core-ai";
import { registerAutonomousAgentRoutes } from "./routes-autonomous-agent";
import { registerIntegrationRoutes } from "./routes-integrations";
import { registerCRMExtrasRoutes } from "./routes-crm-extras";
import { registerImportExportRoutes } from "./routes-import-export";
import { registerReferralRoutes } from "./routes-referral";
import { registerTeamMessagingRoutes } from "./routes-team-messaging";
import { registerDocSystemRoutes } from "./routes-doc-system";
// Wave D2 — accepted offer → merged state-specific contract → the existing
// e-sign rail. Lives inside the Deals door; creates drafts only, never sends.
import { registerContractChainRoutes } from "./routes-contract-chain";
import { registerAnalyticsRoutes } from "./routes-analytics";
import { registerCommunicationRoutes } from "./routes-communications";
import { registerVAEngineRoutes } from "./routes-va-engine";
import { registerMiscRoutes, registerTwilioWebhookRoutes } from "./routes-misc";
import { registerSupportTicketRoutes } from "./routes-support-tickets";
import { registerKnowledgeBaseRoutes } from "./routes-kb";
import { registerMicroFeatureRoutes } from "./routes-micro-features";
import { registerClosingRoutes } from "./routes-closing";
import { registerPlatformFeatureRoutes } from "./routes-platform-features";
// FW-7: routes-leases + routes-maintenance deleted. The legacy /api/leases
// and /api/maintenance handlers were superseded by BH-2 (routes-rentals.ts:
// /api/leases against rental_leases) and BH-6 (routes-maintenance-tickets.ts:
// /api/maintenance-tickets). The legacy `leases` and `maintenance_requests`
// tables remain on disk for any data migration but no application code
// reads or writes them.

import { logger } from "./utils/logger";
import { Errors, sendError } from "./utils/errors";
import { answerDealWriteRefusal } from "./utils/dealWriteRefusal";
import { organizations, leads, properties, deals, npsResponses, feedbackSubmissions, churnRiskScores } from "@shared/schema";
import { monthlyRevenueCentsFor } from "@shared/billing/tier-pricing";
import { count, isNull } from "drizzle-orm";

// ============================================
// JOB LOCKING FOR MULTI-INSTANCE DEPLOYMENT
// ============================================
// `instanceId` + `withJobLock` are defined ONCE in server/utils/jobRuntime.ts
// and shared between the app process (this file) and the worker process
// (server/worker.ts -> server/jobs/runScheduledJobs.ts). A previous local
// copy in this file used a different per-import instanceId, which meant
// `storage.releaseJobLock(name, instanceId)` could never release a lock
// held by the jobRuntime path during graceful shutdown.
import { secretEquals } from "./utils/secretEquals";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";

// The job-locks janitor (clean_expired_job_locks) and the borrower-session
// cleanup (clean_borrower_sessions) are registered from
// server/jobs/scheduledJobsBoot.ts (`startJobLockJanitorJobs`, started by runScheduledJobs), NOT here. A
// module-scope registration in this file fired in EVERY process that imports
// routes — the app (index) and the worker (its IIFE calls registerRoutes) — so
// each janitor ticked twice. runScheduledJobs runs under the placement rule
// (server/jobs/jobPlacement.ts), which gives exactly one registration.

export async function registerRoutes(
  httpServer: Server,
  app: Express
): Promise<Server> {

  // Clerk proxy — the browser reaches Clerk's Frontend API through /__clerk on
  // our own host (registered proxy_url https://acreos.io/__clerk); the handler
  // relays to clerk.acreos.io (see the origin note there). Handler is
  // extracted to server/middleware/clerkProxy.ts so its double-send guards and
  // 10s upstream timeout are unit-testable in isolation.
  app.use("/__clerk", express.urlencoded({ extended: false }), express.json(), createClerkProxyHandler());



  // PERF: HTTP Cache-Control for safe-GET /api/ responses. Registered
  // BEFORE any route definitions — Express only applies middleware to
  // routes registered after it. Earlier placements were silently
  // bypassed because /api/status, /api/changelog, /api/config/features,
  // etc. were defined before the middleware chain.
  const { httpCacheHeaders: _httpCacheHeaders } = await import("./middleware/httpCacheHeaders");
  app.use("/api", _httpCacheHeaders);

  // FW-9: API telemetry — counts 2xx/4xx/5xx + p50/p95 per route.
  // Surfaced via GET /api/admin/telemetry (founder-gated below).
  const { apiTelemetry } = await import("./middleware/apiTelemetry");
  app.use("/api", apiTelemetry());

  // Public feature flags endpoint — needed before Clerk middleware for sidebar rendering
  app.get("/api/config/features", async (_req, res) => {
    try {
      const { featureFlagService } = await import("./services/featureFlags");
      const flags = await featureFlagService.getAll();
      // enabled* keeps its historical semantics ('on' === enabled boolean).
      // disabled* is the explicit deny-list: a flag whose state is 'off' is
      // off for every audience, so the client can hide its routes even when
      // ALL flags are off (previously indistinguishable from "flags unused",
      // which made a full module freeze un-hideable in the nav). Tier/beta/
      // founder-only states are deliberately in neither list — this endpoint
      // has no user context to resolve them.
      const enabledKeys = flags.filter((f) => f.state === "on").map((f) => f.key);
      const enabledRoutes = flags
        .filter((f) => f.state === "on")
        .flatMap((f) => f.controlledRoutes);
      const disabledKeys = flags.filter((f) => f.state === "off").map((f) => f.key);
      // FROZEN routes (shared/feature-freeze.ts, deletion-ledger verdicts)
      // are merged into the deny-list on BOTH paths so their hiding never
      // depends on the flags table being seeded — the client also enforces
      // this list locally, but older cached bundles get it from here.
      const { FROZEN_ROUTES } = await import("@shared/feature-freeze");
      const disabledRoutes = [
        ...new Set([
          ...flags.filter((f) => f.state === "off").flatMap((f) => f.controlledRoutes),
          ...FROZEN_ROUTES,
        ]),
      ];
      // EVERY key/route any flag governs, whatever its state. Without these the
      // client had to read "not in the enabled list" as "denied", which is
      // wrong for a route no flag governs at all — and that mattered the moment
      // ANY flag was switched on, because a non-empty enabled list then hid
      // every route missing from it, including all five customer doors.
      const controlledKeys = flags.map((f) => f.key);
      const controlledRoutes = [...new Set(flags.flatMap((f) => f.controlledRoutes))];
      res.json({
        enabledKeys,
        enabledRoutes,
        disabledKeys,
        disabledRoutes,
        controlledKeys,
        controlledRoutes,
      });
    } catch {
      // On error, return all routes enabled so the sidebar shows every REAL
      // feature — but frozen doors stay denied even on this path.
      const { FROZEN_ROUTES } = await import("@shared/feature-freeze");
      res.json({
        enabledKeys: [],
        enabledRoutes: [],
        disabledKeys: [],
        disabledRoutes: [...FROZEN_ROUTES],
        // Nothing is known to be governed, so nothing is hidden by rule 4.
        // Frozen doors still are, by the deny-list above.
        controlledKeys: [],
        controlledRoutes: [],
      });
    }
  });

  // Public changelog endpoint
  app.get("/api/changelog", async (_req, res) => {
    try {
      const fs = await import("fs/promises");
      const path = await import("path");
      const content = await fs.readFile(path.join(process.cwd(), "CHANGELOG.md"), "utf-8");
      const entries: { version: string; date: string; sections: { title: string; items: string[] }[] }[] = [];
      let current: typeof entries[0] | null = null;
      let currentSection: { title: string; items: string[] } | null = null;
      for (const line of content.split("\n")) {
        const versionMatch = line.match(/^## \[?([\d.]+)\]?\s*[-–—]?\s*(.+)?/);
        if (versionMatch) { if (current) entries.push(current); current = { version: versionMatch[1], date: (versionMatch[2] || "").trim(), sections: [] }; currentSection = null; continue; }
        const sectionMatch = line.match(/^### (.+)/);
        if (sectionMatch && current) { currentSection = { title: sectionMatch[1], items: [] }; current.sections.push(currentSection); continue; }
        if (line.startsWith("- ") && currentSection) currentSection.items.push(line.slice(2).trim());
      }
      if (current) entries.push(current);
      res.json({ entries });
    } catch { res.json({ entries: [] }); }
  });

  // Public status endpoint for customers
  app.get("/api/status", async (_req, res) => {
    try {
      const { healthCheckService } = await import("./services/healthCheck");
      const result = healthCheckService.getLastResults() || await healthCheckService.checkAll();
      // "unconfigured" is NOT "operational" — see services/publicStatus.ts.
      const { projectPublicStatus } = await import("./services/publicStatus");
      const { status, services } = projectPublicStatus(result.services || []);
      res.json({ status, services, lastChecked: result.timestamp });
    } catch {
      res.json({ status: "unknown", services: [], lastChecked: clock.now() });
    }
  });

  // ============================================
  // HEALTH CHECKS (Public, no rate limiting, no middleware)
  // Mounted BEFORE WhiteLabel/Clerk middleware so health probes never fail
  // due to domain resolution or auth issues.
  //
  // /api/healthz — tiny liveness probe, returns 200 with no upstream fan-out.
  //   Safe target for Fly/uptime monitors.
  // /api/health  — cached service snapshot (refreshed by startPeriodicChecks).
  //   Previously synchronously hit Stripe + OpenAI on every request from a
  //   public endpoint, giving 500–660ms TTFB and a DoS-amplification
  //   surface for any unauth caller. Caught 2026-05-10.
  // /api/health/live — explicit opt-in to the live fan-out, for cases where
  //   you genuinely need a fresh check (e.g. CI deploy verification).
  // ============================================
  app.get("/api/healthz", (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({ ok: true, uptime: process.uptime() });
  });

  // /api/health/auth-config — secret-free Clerk-config self-diagnostic
  // (server/services/authConfigDiagnostic.ts). MUST live in this pre-Clerk,
  // pre-auth block: it exists to explain the "every authenticated call 401s"
  // outage, so it can never sit behind the very session verification it
  // diagnoses. It was first registered in routes-enhancements.ts, where the
  // GET /api/health/:service wildcard (registered earlier) shadowed it into a
  // 404 — the same trap that bit /api/health/deep on 2026-05-11.
  // Gated on the presence of a Clerk session cookie: a signed-in operator
  // whose session the server can't verify still carries __session*, so they
  // get the report; an anonymous scanner gets nothing.
  app.get("/api/health/auth-config", async (req: Request, res: Response) => {
    try {
      res.setHeader("Cache-Control", "no-store");
      const cookieHeader = req.headers.cookie ?? "";
      const hasClerkCookie = /(?:^|;\s*)__session(?:_[A-Za-z0-9_-]+)?=/.test(cookieHeader);
      if (!hasClerkCookie) {
        return res.json({ available: false });
      }
      const { computeAuthConfigReport } = await import("./services/authConfigDiagnostic");
      res.json({ available: true, ...computeAuthConfigReport() });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // /api/health/uptime-probe — external uptime probe ingest (gold-standard
  // outside-in reachability). A free GitHub Actions cron POSTs here every ~5min
  // with a shared token; each call records an external uptime sample. Dormant
  // until UPTIME_PROBE_TOKEN is set (returns 401 otherwise), so it's safe to
  // ship off. Token-gated, not session-gated — it's called from CI, not a user.
  app.post("/api/health/uptime-probe", async (req: Request, res: Response) => {
    const configured = process.env.UPTIME_PROBE_TOKEN;
    const provided = req.header("x-probe-token");
    if (!secretEquals(provided, configured)) {
      return Errors.unauthorized(res);
    }
    try {
      const { recordUptimeSample } = await import("./services/autopilot/uptime");
      await recordUptimeSample("external");
      return res.json({ ok: true });
    } catch (err) {
      return Errors.internal(res, err);
    }
  });

  // /api/version — tiny endpoint for the client's stale-build self-heal.
  // Returns the deployed git SHA so the running tab can detect when its
  // bundled SHA no longer matches production and reload itself. Must be
  // no-store so neither browsers nor Cloudflare ever serve a stale answer
  // (which would defeat the entire mechanism). See client/src/lib/version-check.ts.
  app.get("/api/version", (_req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    res.setHeader("Pragma", "no-cache");
    res.status(200).json({ sha: process.env.VITE_GIT_SHA || "unknown" });
  });

  // /api/health and /api/health/live — status only. See server/routes-health.ts.
  registerPublicHealthRoutes(app);
  // Tess #5 — auth-free worker liveness for the external uptime eye. MUST be
  // registered before GET /api/health/:service (founder-only, below), which
  // would otherwise answer /api/health/worker-heartbeat itself.
  registerWorkerHeartbeatRoute(app);

  // Adjacent verticals waitlist — public, no auth
  app.post("/api/waitlist", async (req: Request, res: Response) => {
    try {
      const { email, vertical } = req.body;
      if (!email || !vertical) {
        return Errors.badRequest(res, "Email and vertical are required");
      }
      const { adjacentVerticalsWaitlist } = await import("../shared/schema");
      await db.insert(adjacentVerticalsWaitlist).values({ email, vertical });
      res.json({ success: true });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // Marketing-touch ingest — public, no auth. The write path for the
  // acquisition event substrate (docs/internal/marketing-os/03-analytics.md).
  // Keyed by a 1st-party anonymous_id cookie; user_id/org_id backfilled on
  // signup. See server/routes-marketing-touch.ts.
  registerMarketingTouchRoutes(app);

  // Public parcel-check — no auth. Renders the free open-data moat (FEMA /
  // USDA / USGS / USFWS / Census) for any address so a stranger can see the
  // free-tier promise work before signing up. Hard-capped to free providers,
  // rate-limited by session/parcel NOT raw IP. See routes-public-parcel-check.ts.
  app.use("/api/public/parcel-check", publicParcelCheckRouter);

  // Tier 3A — public parcel reports with the partial Land Credit Score.
  // Saved /p/:state/:county/:apn permalinks: free/government data only
  // (structurally pinned to maxTier:"free" — paid providers unreachable),
  // session-keyed rate limits, daily cap + alert-spine tripwire. The page
  // routes (HTML head injection / OG image / sitemap) are read-only and
  // registered here so they win over the SPA-shell catch-all.
  app.use("/api/public/parcel-report", publicParcelReportRouter);
  registerPublicParcelReportPages(app);

  // W3 acquisition engine — the free landlocked checker, county guides (only
  // where AcreOS keeps parcels), the land sitemaps and /llms.txt. Read-only,
  // rate-limited, registered here so the page routes win over the SPA shell.
  registerPublicLandRoutes(app);
  // The founding-member offer's public availability (no price while unset).
  registerPublicOfferRoutes(app);
  // W5a — a property owner's opt-out / deletion request (no sign-in).
  registerPublicOwnerOptOutRoutes(app);

  // /api/health/cached (Fly's health-check target) is registered by
  // registerPublicHealthRoutes above, with the same status-only body.

  // White-label domain middleware — runs before auth so custom domains are resolved early
  app.use(whiteLabelDomainMiddleware);
  app.use(correlationIdMiddleware);

  // ── PUBLIC TRUST SURFACE — Pillar D / D8 ──────────────────────────────
  // Mount /api/trust/* BEFORE Clerk middleware so prospective customers
  // (no signed-in session) can view the sub-processor list without hitting
  // 401. The vertical maturity registry (Pillar H / H1) that this comment
  // also advertised was RETIRED 2026-08-17 — zero callers, and it published
  // raw maturity outside the demotion map. See routes-public-trust.ts. Same pattern as /api/healthz
  // above. The registerPublicTrustRoutes call later (after Clerk) becomes
  // a no-op since these handlers are already bound.
  registerPublicTrustRoutes(app);
  // Quinn item #5 — public "How AcreOS sources data" disclosure. Mounted here
  // (before Clerk) so prospective customers can read our sourcing posture
  // without a session, same as the other /api/trust/* endpoints.
  registerDataSourcesRoutes(app);

  // Apply Clerk middleware globally — parses JWT tokens and installs req.auth
  // (a CALLABLE in @clerk/express 2.x: read it only via getClerkAuth(req)).
  // Pass publishableKey explicitly — Fly.io stores it as VITE_CLERK_PUBLISHABLE_KEY
  // but @clerk/express expects CLERK_PUBLISHABLE_KEY by default.
  const clerkPK = process.env.CLERK_PUBLISHABLE_KEY || process.env.VITE_CLERK_PUBLISHABLE_KEY;
  // azp: with AUTH_TOKEN_CLAIM_CHECKS on and CLERK_AUTHORIZED_PARTIES set,
  // clerkMiddleware rejects a token issued for another origin. Off (the
  // default), the key is absent and the options are what they always were.
  // server/auth/tokenClaims.ts.
  const authorizedParties = primaryAuthorizedParties();
  const clerkMw = clerkMiddleware({
    publishableKey: clerkPK,
    jwtKey: process.env.CLERK_JWT_KEY,
    proxyUrl: process.env.APP_URL ? `${process.env.APP_URL}/__clerk` : undefined,
    ...(authorizedParties ? { authorizedParties } : {}),
  });
  // F-D38 (2026-05-22): a malformed __session cookie value (e.g. "a.b.c") makes
  // clerkMiddleware throw synchronously, which bubbled out as 500 — letting
  // anonymous attackers burn CPU + fill logs by spamming junk cookies. Wrap
  // so any auth-parse failure leaves req.auth undefined and downstream
  // handlers cleanly return 401 via the normal path.
  app.use((req: Request, res: Response, next: NextFunction) => {
    // E2E test-auth: skip Clerk entirely. clerk-express auto-issues a
    // dev-browser handshake redirect (307 → /__clerk/v1/client/handshake) for
    // dev-instance keys when no session is found, which CI can't complete and
    // which blanks the page. The isAuthenticated bypass populates req.auth
    // itself. Never active on Fly — see server/auth/testAuth.ts.
    if (e2eTestAuthEnabled() || e2eTokenAuthEnabled(req)) return next();
    try {
      clerkMw(req, res, (err?: unknown) => {
        if (err) {
          logger.debug(`[clerkMiddleware] auth attempt failed: ${(err as Error)?.message || err}`);
          return next();
        }
        next();
      });
    } catch (err) {
      logger.debug(`[clerkMiddleware] sync throw: ${(err as Error)?.message || err}`);
      next();
    }
  });

  // Per-user rate limits: here and nowhere earlier, because this is the first
  // point at which req.auth exists (DEFECT-0062; identityRateLimiters.ts).
  mountIdentityRateLimiters(app);

  // Register auth routes (/api/auth/user, /api/auth/attribution)
  registerAuthRoutes(app);

  // R4: In-house 2FA routes deleted — MFA is now managed via Clerk's
  // hosted UserProfile. Enrollment / verification / disable all flow
  // through Clerk's frontend SDK; the server only enforces (see
  // requireClerkMFA below).

  // Legacy Google/Microsoft login OAuth (server/auth/oauth.ts) was RETIRED —
  // Clerk owns all login + OAuth now, so the standalone social-login routes
  // were redundant. (Removed 2026-07-15.)

  // /api/health/deep and /api/health/replica are registered later by
  // routes-enhancements.ts. The wildcard /api/health/:service below would
  // otherwise shadow them (Express picks the first match), so we special-case
  // both to delegate. deep was caught 2026-05-11 via endpoint health probe;
  // replica had been silently 404ing the same way ever since it shipped
  // (caught 2026-07-17 while diagnosing the identically-shadowed
  // /api/health/auth-config, which now lives in the pre-Clerk probe block).
  // Founder-only (2026-10-07): one named service's live status and failure
  // detail is the vendor inventory one row at a time. deep/replica delegate
  // with next() and carry their own founder gate in routes-enhancements.ts.
  app.get("/api/health/:service", isAuthenticated, getOrCreateOrg, requireFounder, async (req: AuthenticatedRequest, res: Response, next) => {
    if (routeParam(req.params.service) === "deep" || routeParam(req.params.service) === "replica") return next();
    const { healthCheckService } = await import("./services/healthCheck");
    const service = await healthCheckService.checkService(routeParam(req.params.service));
    if (!service) {
      return Errors.notFound(res, "service");
    }
    res.json(service);
  });

  // ── SECOND FACTOR ON THE FOUNDER PLANE ───────────────────────────────────
  //
  // requireClerkMFA was mounted on exactly ONE prefix — /api/admin, at the
  // app.use further down this file. /api/founder/* is the far larger
  // namespace and had no second factor at all. It holds
  // DELETE /api/founder/pricing/:tier/promo — a PRICING CHANGE, one of the
  // four hard-stops CLAUDE.md declares founder-only forever — plus
  // /api/founder/finance, the Meta ad-spend surface, and the v10-v14
  // sovereign control plane (versions/:id/deploy, versions/:codename/rollback,
  // trust/promote). Founder identity is asserted by email or Clerk user id, so
  // a single compromised founder session reached every hard-stop with nothing
  // else in the way.
  //
  // ORDER IS LOAD-BEARING, AND THIS IS WHY IT SITS HERE RATHER THAN BESIDE
  // THE /api/admin MOUNT. Express evaluates middleware in REGISTRATION order.
  // The admin gate is ~1,050 lines below; the first /api/founder handler is
  // the readiness route immediately after this comment, and the
  // prompt-injection mounts for /api/founder/v10..v12 follow shortly after.
  // Registering this next to the admin gate would leave every one of them
  // reaching its handler first — precisely the bug the comment on that mount
  // records them fixing once already, which had silently skipped the second
  // factor on five of seven admin surfaces.
  //
  // NO LOCKOUT. requireClerkMFA's matrix passes a user through when they have
  // no factor enrolled and the path is not high-trust; it only demands that a
  // founder who HAS enrolled completed the second factor in this session.
  // Requiring MFA to be SET UP on the money paths means adding them to
  // HIGH_TRUST_PATH_PREFIXES, which would lock out a founder who has not
  // enrolled — that is a founder's call to make and to time, and it is
  // recorded in docs/company/elite-bar-review-2026-09-04.md rather than taken
  // here.
  app.use("/api/founder", isAuthenticated, requireClerkMFA);

  // ============================================
  // PRE-LAUNCH READINESS CHECK (founder only)
  // Surfaces the exact gaps between current state and production-ready.
  // Hit GET /api/founder/readiness to get a structured checklist.
  // ============================================
  app.get("/api/founder/readiness", isAuthenticated, getOrCreateOrg, requireFounder, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const checks: Array<{ name: string; status: "pass" | "warn" | "fail"; detail: string }> = [];
      const env = process.env;

      // ── Core infrastructure ──────────────────────────────────────────────
      checks.push({
        name: "Database connection",
        status: env.DATABASE_URL ? "pass" : "fail",
        detail: env.DATABASE_URL ? "DATABASE_URL is set" : "DATABASE_URL is missing — app will not start",
      });

      checks.push({
        name: "Session secret strength",
        status: !env.SESSION_SECRET ? "fail"
          : env.SESSION_SECRET.length < 64 ? "warn"
          : "pass",
        detail: !env.SESSION_SECRET ? "SESSION_SECRET is missing"
          : env.SESSION_SECRET.length < 64 ? `SESSION_SECRET is only ${env.SESSION_SECRET.length} chars (need ≥64)`
          : "SESSION_SECRET is set and strong",
      });

      checks.push({
        name: "Redis (job queue + real-time)",
        status: env.REDIS_URL ? "pass" : "warn",
        detail: env.REDIS_URL ? "REDIS_URL is set" : "REDIS_URL missing — background jobs and WebSocket pub/sub will not work in multi-instance mode",
      });

      // ── AI provider ──────────────────────────────────────────────────────
      checks.push({
        name: "AI provider (OpenRouter)",
        status: env.AI_INTEGRATIONS_OPENROUTER_API_KEY ? "pass" : "warn",
        detail: env.AI_INTEGRATIONS_OPENROUTER_API_KEY
          ? "OpenRouter API key is set (primary AI provider)"
          : "AI_INTEGRATIONS_OPENROUTER_API_KEY missing — all AI features will be unavailable",
      });

      const hasAnyAI = env.AI_INTEGRATIONS_OPENROUTER_API_KEY || env.AI_INTEGRATIONS_OPENAI_API_KEY || env.OPENAI_API_KEY;
      checks.push({
        name: "AI fallback provider",
        status: hasAnyAI ? "pass" : "fail",
        detail: hasAnyAI ? "At least one AI API key configured" : "No AI API keys found — platform is non-functional without AI",
      });

      // ── Payments ─────────────────────────────────────────────────────────
      checks.push({
        name: "Stripe secret key",
        status: env.STRIPE_SECRET_KEY ? "pass" : "warn",
        detail: env.STRIPE_SECRET_KEY
          ? (env.STRIPE_SECRET_KEY.startsWith("sk_live_") ? "Stripe LIVE key configured" : "Stripe TEST key configured — switch to live key before charging real users")
          : "STRIPE_SECRET_KEY missing — billing is disabled",
      });

      checks.push({
        name: "Stripe in live mode",
        status: !env.STRIPE_SECRET_KEY ? "warn"
          : env.STRIPE_SECRET_KEY.startsWith("sk_live_") ? "pass"
          : "warn",
        detail: env.STRIPE_SECRET_KEY?.startsWith("sk_live_")
          ? "Stripe is in LIVE mode — real payments will be processed"
          : "Stripe is in TEST mode — no real charges will occur",
      });

      checks.push({
        name: "Stripe webhook secret",
        status: env.STRIPE_WEBHOOK_SECRET ? "pass" : "warn",
        detail: env.STRIPE_WEBHOOK_SECRET ? "Webhook secret configured" : "STRIPE_WEBHOOK_SECRET missing — subscription events will not be verified",
      });

      // ── Email delivery ───────────────────────────────────────────────────
      // These are exactly the vars getPlatformCredentials() requires to send.
      // Region is NOT required (it defaults to us-east-1 in the send path), so
      // it is not gated here. AWS_SES_FROM_EMAIL *is* required and must be
      // reported by name so the founder knows precisely what's missing.
      const missingEmailVars: string[] = [];
      if (!env.AWS_ACCESS_KEY_ID) missingEmailVars.push("AWS_ACCESS_KEY_ID");
      if (!env.AWS_SECRET_ACCESS_KEY) missingEmailVars.push("AWS_SECRET_ACCESS_KEY");
      if (!env.AWS_SES_FROM_EMAIL) missingEmailVars.push("AWS_SES_FROM_EMAIL");
      const hasEmail = missingEmailVars.length === 0;
      checks.push({
        name: "Email delivery (AWS SES)",
        status: hasEmail ? "pass" : "warn",
        detail: hasEmail
          ? `AWS SES configured — transactional + campaign sends active (region: ${env.AWS_SES_REGION || env.AWS_REGION || "us-east-1 default"})`
          : `AWS SES not configured — transactional emails (signup confirmation, password reset) will not send. Missing: ${missingEmailVars.join(", ")}`,
      });

      // ── Security ─────────────────────────────────────────────────────────
      checks.push({
        name: "Field encryption key",
        status: !env.FIELD_ENCRYPTION_KEY ? "warn"
          : env.FIELD_ENCRYPTION_KEY.length < 64 ? "fail"
          : "pass",
        detail: !env.FIELD_ENCRYPTION_KEY ? "FIELD_ENCRYPTION_KEY missing — PII stored unencrypted"
          : env.FIELD_ENCRYPTION_KEY.length < 64 ? "FIELD_ENCRYPTION_KEY too short — must be 64 hex chars (32 bytes)"
          : "AES-256 field encryption active",
      });

      checks.push({
        name: "Sentry error tracking",
        status: env.SENTRY_DSN ? "pass" : "warn",
        detail: env.SENTRY_DSN ? "Sentry configured — errors will be captured" : "SENTRY_DSN missing — production errors will not be tracked",
      });

      // ── Rate limit abuse ─────────────────────────────────────────────────
      const { getRateLimitHitStats } = await import("./middleware/rateLimit");
      const rateLimitAbusers = getRateLimitHitStats();
      checks.push({
        name: "Rate limit abuse",
        status: rateLimitAbusers.length === 0 ? "pass" : "warn",
        detail: rateLimitAbusers.length === 0
          ? "No keys hitting sustained rate limits"
          : `${rateLimitAbusers.length} key(s) hitting rate limits repeatedly: ${rateLimitAbusers.slice(0, 3).map(r => `${r.key}(${r.count}×)`).join(", ")}`,
      });

      // ── Legal pages ──────────────────────────────────────────────────────
      checks.push({
        name: "Terms of Service page",
        status: "pass",
        detail: "Terms of Service page exists at /terms",
      });
      checks.push({
        name: "Privacy Policy page",
        status: "pass",
        detail: "Privacy Policy page exists at /privacy",
      });
      checks.push({
        name: "Cookie consent banner",
        status: "pass",
        detail: "GDPR cookie consent banner implemented",
      });

      // ── NODE_ENV ─────────────────────────────────────────────────────────
      checks.push({
        name: "Production mode",
        status: env.NODE_ENV === "production" ? "pass" : "warn",
        detail: env.NODE_ENV === "production"
          ? "NODE_ENV=production — secure defaults active"
          : `NODE_ENV=${env.NODE_ENV || "unset"} — set to 'production' before launch`,
      });

      const pass = checks.filter(c => c.status === "pass").length;
      const warn = checks.filter(c => c.status === "warn").length;
      const fail = checks.filter(c => c.status === "fail").length;
      const overall = fail > 0 ? "not-ready" : warn > 0 ? "ready-with-warnings" : "launch-ready";

      res.json({
        overall,
        summary: { pass, warn, fail, total: checks.length },
        checks,
        generatedAt: clock.now().toISOString(),
      });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================
  // T4 — FULL-TEXT SEARCH
  // Cross-entity search across leads, properties, deals.
  // Uses PostgreSQL tsvector with ILIKE fallback.
  // ============================================
  app.get("/api/search", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const org = req.organization;
      const query = (req.query.q as string) || "";
      const limit = Math.min(parseInt((req.query.limit as string) || "20", 10), 50);

      if (!query || query.trim().length < 2) {
        return res.json({ results: [], query });
      }

      const { fullTextSearch } = await import("./services/fullTextSearch");
      const results = await fullTextSearch.search(org.id, query, limit);
      res.json({ results, query, total: results.length });
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ============================================
  // F-A04-1: Prompt injection guard on all AI-touching paths
  // ============================================
  app.use("/api/ai", promptInjectionMiddleware);
  app.use("/api/atlas", promptInjectionMiddleware);
  app.use("/api/chat", promptInjectionMiddleware);
  app.use("/api/executive", promptInjectionMiddleware);
  app.use("/api/pax", promptInjectionMiddleware);
  // v6/v7/v8 routers were deleted (audit F-17-1); their prefix guards go too.
  app.use("/api/founder/v10", promptInjectionMiddleware);
  app.use("/api/founder/v12", promptInjectionMiddleware);
  app.use("/api/founder/v14", promptInjectionMiddleware);
  app.use("/api/founder/v11", promptInjectionMiddleware);
  app.use("/api/founder/agent-collaboration", promptInjectionMiddleware);
  app.use("/api/support", promptInjectionMiddleware);
  // Unit 115: three chat surfaces that take `req.body.message` straight into a
  // model and had no guard, while twelve siblings above did. The list was
  // maintained by hand, so a new chat surface joined it only if someone
  // remembered — which is the same shape as the expansion ladder being enforced
  // on one router and defeated on another (unit 113).
  //
  //   /api/realtime           POST /ask        — command-palette AI, CUSTOMER-facing
  //   /api/founder/chat       POST /stream     — founder only
  //   /api/founder/intelligence POST /agent-chat — founder only
  //
  // `promptInjectionCoverage.test.ts` now DERIVES the required set from the code
  // (any mounted router that reads a body text field and reaches an LLM), so the
  // next one is caught on the commit that writes it rather than the audit that
  // finds it.
  app.use("/api/realtime", promptInjectionMiddleware);
  app.use("/api/founder/chat", promptInjectionMiddleware);
  app.use("/api/founder/intelligence", promptInjectionMiddleware);

  // ============================================
  // SEC-004: CSRF protection for state-changing requests
  // Skips GET/HEAD/OPTIONS, webhooks, and Bearer-token API clients
  // ============================================
  app.use("/api", csrfProtection);
  // (httpCacheHeaders registered earlier — before any route definitions,
  // since Express middleware has to be installed before the routes it
  // should wrap.)

  // ============================================
  // RATE LIMITING MIDDLEWARE (excludes health check)
  // ============================================
  // The per-user limiters (auth, AI, export, general API) are mounted by
  // mountIdentityRateLimiters() directly after Clerk, above; the per-IP floor
  // and the import limiter are in server/index.ts. This block used to mount a
  // second, same-named set here (aiLimiter, authLimiter, importLimiter, and a
  // 1000/min IP floor) keyed on req.user, which no global mount can see — so
  // they keyed on IP, and the /api/auth one reached no handler at all
  // (DEFECT-0062).
  // Phase 3 Week 9: per-organization rate limit (60/min, 600/hr) — distinct
  // from the per-user AI limiter. See server/middleware/aiRateLimit.ts.
  app.use("/api/ai", aiRateLimit);
  app.use("/api/stripe/connect/webhook", webhookLimiter);
  app.use("/webhook", webhookLimiter);

  // ============================================
  // REQUEST TIMEOUT MIDDLEWARE (30s → 504 Gateway Timeout)
  // Applied to all /api routes except health checks
  // ============================================
  app.use("/api", (req: Request, res: Response, next: NextFunction) => {
    if (req.path.startsWith("/health")) {
      return next();
    }
    return requestTimeout(req, res, next);
  });

  // ============================================
  // HTTP REQUEST LOGGING MIDDLEWARE
  // ============================================
  app.use("/api", (req: Request, res: Response, next: NextFunction) => {
    const requestId = crypto.randomUUID();
    const startTime = clock.nowMs();
    // @ts-expect-error -- requestId is added at runtime for request tracing
    req.requestId = requestId;
    logger.info("HTTP Request", {
      requestId,
      source: "http",
      metadata: { method: req.method, path: req.path, ip: req.ip || req.socket.remoteAddress },
    });
    res.on("finish", () => {
      const duration = clock.nowMs() - startTime;
      logger.info("HTTP Response", {
        requestId,
        source: "http",
        metadata: { method: req.method, path: req.path, statusCode: res.statusCode, durationMs: duration },
      });
      // Task #145: Record request metrics for Prometheus scrape endpoint
      recordRequestWithMetrics({
        path: req.path,
        method: req.method,
        statusCode: res.statusCode,
        durationMs: duration,
        timestamp: clock.nowMs(),
      });
    });
    next();
  });

  // Protected API routes - all require authentication
  const api = app;

  // ============================================
  // DASHBOARD
  // ============================================

  // simple in-memory cache per org for dashboard stats (30s TTL)
  const statsCache: Map<number, { ts: number; data: any }> = new Map();

  api.get("/api/dashboard/stats", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    const org = req.organization;
    const key = org.id as number;
    const now = clock.nowMs();
    const cached = statsCache.get(key);
    if (cached && now - cached.ts < 30_000) {
      return res.json(cached.data);
    }
    const stats = await storage.getDashboardStats(org.id);
    statsCache.set(key, { ts: now, data: stats });
    res.json(stats);
  });

  // Preview leads that will be affected by bulk delete
  app.post("/api/leads/bulk-delete/preview", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const org = req.organization;
      const { ids } = req.body;
      
      if (!Array.isArray(ids) || ids.length === 0) {
        return Errors.badRequest(res, "ids must be a non-empty array");
      }
      
      const leadsToDelete = await storage.getLeadsByIds(org.id, ids);
      
      res.json({
        count: leadsToDelete.length,
        leads: leadsToDelete.map(lead => ({
          id: lead.id,
          firstName: lead.firstName,
          lastName: lead.lastName,
          email: lead.email,
          phone: lead.phone,
          status: lead.status,
          createdAt: lead.createdAt,
        })),
      });
    } catch (error) {
      logger.error("Bulk delete preview error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

    // Mark a lead as contacted (updates lastContactedAt timestamp)
  app.post("/api/leads/:id/mark-contacted", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const org = req.organization;
      const leadId = Number(routeParam(req.params.id));
      
      if (isNaN(leadId)) {
        return Errors.badRequest(res, "Invalid lead ID");
      }
      
      const existingLead = await storage.getLead(org.id, leadId);
      if (!existingLead) {
        return Errors.notFound(res, "lead");
      }
      
      const now = clock.now();
      const lead = await storage.updateLead(leadId, { lastContactedAt: now }, org.id);
      
      // Log the action
      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "update",
        entityType: "lead",
        entityId: leadId,
        changes: { 
          before: { lastContactedAt: existingLead.lastContactedAt },
          after: { lastContactedAt: now },
          fields: ["lastContactedAt"] 
        },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });
      
      res.json({
        success: true,
        message: "Lead marked as contacted",
        lead,
      });
    } catch (err) {
      logger.error("Mark contacted error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

    // Merge two leads
  app.post("/api/leads/merge", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const org = req.organization;
      // Validation ported 2026-08-27 from the DEAD twin of this route in
      // routes-leads.ts (shadowed by this one; now deleted). The old bare
      // truthiness check let a string id or primaryId===duplicateId through to
      // storage.mergeLeads.
      const mergeSchema = z
        .object({
          primaryId: z.number().int().positive("primaryId must be a positive integer"),
          duplicateId: z.number().int().positive("duplicateId must be a positive integer"),
          // Checked against PURPOSE_CODES below, so a missing or unknown code
          // gets the purpose refusal rather than a schema error.
          purposeCode: z.string().optional(),
        })
        .refine((d) => d.primaryId !== d.duplicateId, {
          message: "primaryId and duplicateId must be different",
        });
      const parsed = mergeSchema.safeParse(req.body);
      if (!parsed.success) {
        return Errors.validationFailed(res, parsed.error.issues);
      }
      const { primaryId, duplicateId, purposeCode } = parsed.data;

      // LEDGERED (founder ruling 2026-12-15, 1(c)): the merge reads both
      // leads' contact fields and returns the merged row, so it records who
      // merged and why BEFORE anything is read. No purpose, no merge; a ledger
      // write that fails throws to the outer catch, and nothing is merged.
      const ledgerEntry: PurposeEntry = {
        organizationId: org.id,
        actorUserId: getUserId(req),
        surface: "lead_contact_read",
        purposeCode: purposeCode ?? null,
        leadId: primaryId,
        metadata: { action: "lead_merge", duplicateId },
      };
      try {
        assertPurpose(ledgerEntry);
      } catch (purposeErr) {
        if (purposeErr instanceof PurposeRequiredError) {
          return Errors.badRequest(
            res,
            "Choose the purpose for this merge. Merging reads both leads' contact details, so the purpose is recorded first. Nothing was merged.",
            { code: "PURPOSE_REQUIRED", purposes: PURPOSE_CODES },
          );
        }
        throw purposeErr;
      }
      await recordPurpose(ledgerEntry);

      let merged;
      try {
        merged = await storage.mergeLeads(org.id, primaryId, duplicateId);
      } catch (mergeErr) {
        // Each refusal by class, in this route's words; anything else is a
        // fault for the outer catch.
        if (mergeErr instanceof LeadsAreDistinctParcelsError) {
          return Errors.badRequest(
            res,
            "These leads are different parcels (different APN or county), not duplicates. Merging would delete one, so they were not merged.",
          );
        }
        if (mergeErr instanceof MergeLeadNotFoundError) return Errors.notFound(res, "Lead");
        if (mergeErr instanceof LegalHoldViolationError) {
          return Errors.legalHoldActive(res, "The duplicate lead is under a legal hold, so it can't be merged away. Nothing was changed.", {
            holdId: mergeErr.hold.id,
            caseRef: mergeErr.hold.caseRef,
            resourceType: mergeErr.resourceType,
            resourceId: mergeErr.resourceId,
          });
        }
        throw mergeErr;
      }
      
      res.json({
        success: true,
        message: "Leads merged successfully",
        lead: merged,
      });
    } catch (err) {
      logger.error("Merge leads error", err instanceof Error ? err : undefined);
      Errors.internal(res, err);
    }
  });

  // Record contact (marks lead as contacted now)
  app.post("/api/leads/:id/record-contact", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const org = req.organization;
      const leadId = Number(routeParam(req.params.id));
      
      if (isNaN(leadId)) {
        return Errors.badRequest(res, "Invalid lead ID");
      }
      
      const existingLead = await storage.getLead(org.id, leadId);
      if (!existingLead) {
        return Errors.notFound(res, "lead");
      }
      
      const contactMethod = req.body.method || "manual"; // call, email, sms, manual
      const notes = req.body.notes || null;
      const now = clock.now();
      
      // Update last contacted timestamp
      const updated = await storage.updateLead(leadId, {
        lastContactedAt: now,
      }, org.id);
      
      // Record activity event
      await storage.createActivityEvent({
        organizationId: org.id,
        entityType: "lead",
        entityId: leadId,
        eventType: "contact_recorded",
        description: `Contact recorded via ${contactMethod}`,
      });
      
      // Audit log
      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "record_contact",
        entityType: "lead",
        entityId: leadId,
        changes: { after: { method: contactMethod, timestamp: now.toISOString() } },
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });
      
      res.json({
        success: true,
        lead: updated,
        contactedAt: now.toISOString(),
      });
    } catch (error) {
      logger.error("Record contact error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // POST /api/leads/bulk-delete was DEFINED HERE and is DELETED (2026-08-27).
  // routes-leads.ts owns the single registration now — the copy that always
  // carried attachPermissionContext() + refuseBulkLeadWrite() and zod id
  // validation. THIS copy is the one that shipped the assigned-only bypass
  // (d1e8b053): it lacked the gate until the hotfix, and keeping two copies of
  // a destructive handler is how that class of hole happens. The richer
  // response ({deletedCount, recoverable, message}) and the named-leads audit
  // row moved to the surviving handler. Do not re-add it here.

  
  // Get deleted/trashed leads
  app.get("/api/leads/deleted", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const org = req.organization;
      const deletedLeads = await storage.getDeletedLeads(org.id);
      res.json(deletedLeads);
    } catch (error) {
      logger.error("Get deleted leads error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });
  
  // Restore soft-deleted leads
  app.post("/api/leads/restore", isAuthenticated, getOrCreateOrg, requirePermission("canDeleteLeads"), async (req: AuthenticatedRequest, res: Response) => {
    try {
      const org = req.organization;
      const { ids } = req.body;
      
      if (!Array.isArray(ids) || ids.length === 0) {
        return Errors.badRequest(res, "ids must be a non-empty array");
      }
      
      const user = req.user;
      const userId = user?.id || user?.id;
      
      const restoredCount = await storage.restoreLeads(org.id, ids);
      
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "bulk_restore",
        entityType: "lead",
        entityId: 0,
        changes: { after: { ids, count: restoredCount } } as any,
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });

      res.json({ restoredCount });
    } catch (error) {
      logger.error("Restore leads error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });
  
  // Permanently delete leads (empty trash)
  app.post("/api/leads/permanent-delete", isAuthenticated, getOrCreateOrg, requirePermission("canDeleteLeads"), async (req: AuthenticatedRequest, res: Response) => {
    try {
      const org = req.organization;
      const { ids } = req.body;
      
      if (!Array.isArray(ids) || ids.length === 0) {
        return Errors.badRequest(res, "ids must be a non-empty array");
      }
      
      const user = req.user;
      const userId = user?.id || user?.id;
      
      const deletedCount = await storage.permanentlyDeleteLeads(org.id, ids);
      
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "bulk_permanent_delete",
        entityType: "lead",
        entityId: 0,
        changes: { after: { ids, count: deletedCount, permanent: true } } as any,
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });
      
      res.json({ deletedCount });
    } catch (error) {
      logger.error("Permanent delete leads error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });


  // ============================================
  // ROUTER-BASED FEATURE ROUTES
  // ============================================
  // requireLadderFlag, not featureGate: the marketplace is gated by the
  // approved expansion ladder ("no marketplace before ~25 customers"), which is
  // a founder decision. featureGate lets an enterprise-tier org bypass the flag
  // and fails OPEN when the flag store errors — reasonable for a product flag,
  // wrong for a governance gate. See tests/unit/expansionLadder.test.ts.
  app.use('/api/marketplace', isAuthenticated, getOrCreateOrg, requireLadderFlag("feature_marketplace"), marketplaceRouter);
  app.use('/api/land-credit', isAuthenticated, getOrCreateOrg, landCreditRouter);
  app.use('/api/radar', isAuthenticated, getOrCreateOrg, acquisitionRadarRouter);
  app.use('/api/my-letter', isAuthenticated, getOrCreateOrg, customerLetterRouter);
  app.use('/api/portfolio-optimizer', isAuthenticated, getOrCreateOrg, portfolioOptimizerRouter);
  app.use('/api/avm', isAuthenticated, getOrCreateOrg, avmRouter);
  // /api/negotiation deleted 2026-08-13 (deletion-ledger row: standalone negotiation copilot).
  app.use('/api/cash-flow', isAuthenticated, getOrCreateOrg, cashFlowRouter);
  // /api/deal-hunter retired 2026-06-08 — superseded by /api/deal-feed (dealFeedEngine).
  // /api/academy retired 2026-06-08 — Academy module removed.
  // /api/vision-ai deleted 2026-08-01 (deletion-ledger row: Satellite / Vision AI).
  // FREEZE — "reactivate when note securitization is a real revenue line (H4)".
  // A deletion-ledger verdict is a founder decision, so it takes the strict
  // gate: featureGate lets an enterprise-tier org bypass the flag entirely and
  // fails OPEN when the flag store errors, which would reactivate a frozen
  // surface on a transient database blip.
  app.use('/api/capital-markets', isAuthenticated, getOrCreateOrg, requireLadderFlag("feature_capital_markets"), capitalMarketsRouter);
  app.use('/api/document-intelligence', isAuthenticated, getOrCreateOrg, documentIntelligenceRouter);
  app.use('/api/market-intelligence', isAuthenticated, marketIntelligenceRouter);
  app.use('/api/compliance', isAuthenticated, getOrCreateOrg, complianceRouter);
  app.use('/api/tax-researcher', isAuthenticated, getOrCreateOrg, taxResearcherRouter);
  app.use('/api/deal-underwriting', isAuthenticated, getOrCreateOrg, dealUnderwritingRouter);

  // Phase 2-4: Voice Learning, Context Profile, White-Label, Real-Time
  app.use('/api/intelligence', isAuthenticated, getOrCreateOrg, voiceLearningRouter);
  // GET /config answers BEFORE the feature gate (WS1 sweep, 2026-07-07):
  // useWhiteLabel() fetches it on every authed page load, and with the
  // white-label flag frozen the gate 404'd it — a guaranteed failed request
  // per page view for every customer, polluting telemetry with noise. An
  // honest "no white-label config" is a 200, not a 404; the mutating/admin
  // routes stay behind the gate.
  app.get('/api/white-label/config', isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res, next) => {
    try {
      const { featureFlagService, buildFlagContext } = await import("./services/featureFlags");
      const enabled = await featureFlagService.isEnabled("feature_white_label", buildFlagContext(req));
      if (!enabled) return res.json({ config: null });
    } catch {
      return res.json({ config: null });
    }
    // Enabled (or founder bypass) — fall through to the gated mount below.
    next();
  });
  // WHITE-LABEL KEEPS featureGate, DELIBERATELY — do not "tighten" this to
  // requireLadderFlag to match its neighbours.
  //
  // featureGate's enterprise-tier bypass exists, per its own header, "for
  // legacy reseller / white-label routes that … are part of the enterprise
  // contract", and the deletion ledger's reactivation criterion for white-label
  // is "the first enterprise/white-label contract". The bypass IS that
  // criterion, encoded. Removing it would delete a deliberate decision in the
  // name of consistency — the failure mode the founder-bypass note in
  // requireLadderFlag guards against on the other side.
  app.use('/api/white-label', isAuthenticated, getOrCreateOrg, featureGate("feature_white_label"), whiteLabelRouter);
  app.use('/api/realtime', isAuthenticated, getOrCreateOrg, realtimeRouter);
  // Phase 0 hardening — per-user 60s sliding cap + per-org daily USD budget
  // gate on the four expensive endpoint families (Anthropic / OpenAI fan-out).
  // Stacks AFTER the per-user AI limiter (identityRateLimiters.ts) and BEFORE the actual handlers —
  // soft-degrades to a structured LimitExceeded payload on cap exceeded
  // instead of silently failing or relying solely on usageLimitGate.
  // Settings → Pax (customer autonomy clarity program, 2026-09-02): the
  // controls / pause / resume / receipts routes. Mounted BEFORE the guarded
  // insights router so a Settings page read never spends the per-org AI
  // budget that paxChatGuard meters — these routes call no model. Same org
  // resolution (isAuthenticated + getOrCreateOrg). The pre-program
  // /api/me/autonomy surface (routes-autonomy.ts) is gone; its org-pause read
  // is GET /api/pax/controls now.
  app.use('/api/pax', isAuthenticated, getOrCreateOrg, paxControlsRouter);
  app.use('/api/pax', isAuthenticated, getOrCreateOrg, paxChatGuard, paxInsightsRouter);
  // Consolidated Today-screen payload (queue + cash + meta) — one round-trip
  // replacing the ~6 parallel fetches the Today page used to fan out.
  // The morning brief archive (E2 slice 1 leg 2) — AHEAD of /api/today and
  // without todayGuard: it calls no model, so the AI budget must not be able
  // to refuse a dismissal (routes-today-briefs.ts header).
  app.use('/api/today/briefs', isAuthenticated, getOrCreateOrg, todayBriefsRouter);
  // todayGuard (the 10-a-minute burst cap + the per-org AI budget) is NOT on
  // this mount. It sits on the one route it was sized for — the consolidated
  // read, GET /api/today, inside routes-today.ts. Mounted here it also
  // metered everything else under the prefix: the first-deal, first-offer and
  // first-value reads (routes-growth.ts, no model) and every queue resolve, so one visit
  // spent three of the ten and clearing a queue of ten decisions refused the
  // operator half-way through (staging walk, 2026-12-05).
  app.use('/api/today', isAuthenticated, getOrCreateOrg, todayRouter);
  // Iyari #5 — Parcel alerts (owner-change / tax-status deltas) surfaced behind
  // the Today door. Detector writes them; this router is read + mark-read only.
  app.use('/api/parcel-alerts', isAuthenticated, getOrCreateOrg, parcelAlertsRouter);
  // Iyari #1 — Parcel Biography: read-only longitudinal series + derived metrics
  // mined from parcel_observations. SELECT-only; the observation-log writer and
  // delta detector remain the sole writers.
  app.use('/api/parcel-biography', isAuthenticated, getOrCreateOrg, parcelBiographyRouter);
  app.post('/api/mcp/execute', isAuthenticated, mcpHandler);
  // Tahoe E12: spec-compliant MCP Streamable HTTP endpoint for EXTERNAL AI
  // agents. Auth is the public API key (Authorization: Bearer ak_...),
  // resolved inside the handler — NOT session auth — so no isAuthenticated /
  // getOrCreateOrg middleware here. JSON-RPC: initialize / tools/list /
  // tools/call against the safe, org-scoped intent subset.
  app.post('/api/mcp', mcpStreamableHttpHandler);

  // Voice pipeline deleted 2026-08-01 (deletion-ledger row: Voice / AI voice).
  // The two formerly-ungated Twilio webhooks are stubbed to 410 Gone per the
  // ledger's execution rule, so a still-configured Twilio account gets a clean
  // permanent-failure signal instead of a 404 that looks like a routing bug.
  app.post('/webhook/twilio/recording-complete', (_req, res) => Errors.gone(res, "Voice pipeline removed"));
  app.post('/webhook/disclosure', (_req, res) => Errors.gone(res, "Voice pipeline removed"));

  // Regulatory intelligence: state profiles, alerts, checklists, risk assessment
  app.use('/api/regulatory', regulatoryRouter);

  // Notification preferences
  app.use('/api/notifications', isAuthenticated, notificationsRouter);

  // Market watchlist and alerts
  app.use('/api/market/watchlist', isAuthenticated, getOrCreateOrg, marketWatchlistRouter);

  // Wave 8: New service routes (T141-T160)
  app.use('/api/disposition', isAuthenticated, getOrCreateOrg, dispositionRouter);
  app.use('/api/seller-intent', isAuthenticated, getOrCreateOrg, sellerIntentRouter);
  app.use('/api/portfolio-sentinel', isAuthenticated, getOrCreateOrg, portfolioSentinelRouter);
  app.use('/api/portfolio-pnl', isAuthenticated, getOrCreateOrg, portfolioPnlRouter);
  // /api/commissions is served by the direct routes in routes-organization.ts
  // (registerOrganizationRoutes) — the single, validated, admin-scoped source
  // of truth. The duplicate standalone commissionsRouter mount was removed
  // 2026-08 (Wave 2 pass C).
  // KILL — the Academy stump. The constitution's adjacency-risk trap says
  // education revenue stays dead, so an enterprise-tier bypass on it is a
  // subscription tier buying past a founder decision.
  app.use('/api/certification', isAuthenticated, requireLadderFlag("feature_academy"), certificationRouter);
  app.use('/api/buyer-qualification', isAuthenticated, getOrCreateOrg, buyerQualificationRouter);
  app.use('/api/due-diligence', isAuthenticated, getOrCreateOrg, dueDiligenceRouter);
  app.use('/api/deal-patterns', isAuthenticated, getOrCreateOrg, dealPatternsRouter);
  app.use('/api/deal-feed', dealFeedRouter);
  // vision-scan sub-routes on /api/properties deleted 2026-08-01 (Satellite / Vision AI kill).
  app.use('/api/comments', commentsRouter);
  app.use('/api/price-optimizer', isAuthenticated, getOrCreateOrg, priceOptimizerRouter);
  app.use('/api/portfolio-health', isAuthenticated, getOrCreateOrg, portfolioHealthRouter);
  // gdprRouter is the legacy /api/privacy/{export,delete,status} shim.
  // Mounted WITHOUT a prefix-level isAuthenticated so /api/privacy/dsar
  // (the panel-300 #26 public intake, registered later by
  // registerPrivacyDsarRoutes) remains reachable without a session.
  // The router applies isAuthenticated per-route internally.
  app.use('/api/privacy', gdprRouter);
  app.use('/api/metrics', isAuthenticated, metricsRouter);
  app.use('/api/bulk', isAuthenticated, getOrCreateOrg, bulkRouter);
  app.use('/api/leads', isAuthenticated, getOrCreateOrg, leadEnrichmentRouter);
  app.use('/api/skip-tracing', isAuthenticated, getOrCreateOrg, skipTracingRouter);
  app.use('/api/territories', isAuthenticated, getOrCreateOrg, featureGate("feature_territories"), territoriesRouter);
  app.use('/api/zoning', isAuthenticated, zoningRouter);
  app.use('/api/title-search', isAuthenticated, getOrCreateOrg, titleSearchRouter);
  app.use('/api/properties', isAuthenticated, getOrCreateOrg, propertyEnrichmentRouter);
  // Decision Memory (Master Audit BI20) — record/read frozen investment
  // decisions. API surface only; no new customer nav entry.
  app.use('/api/decisions', isAuthenticated, getOrCreateOrg, decisionsRouter);
  // Reality Graph — Opportunity, the pre-commitment object a Deal follows.
  // Mounted BEFORE nothing in particular, but it must exist: POST /api/decisions
  // already accepts an `opportunity` subject, and without a way to create one
  // that subject type could only ever refuse. API surface only; no new customer
  // nav entry.
  app.use('/api/opportunities', isAuthenticated, getOrCreateOrg, opportunitiesRouter);
  // Economics layer (Master Audit BI12/BK24) — compute/read versioned
  // deterministic scenarios. API surface only; no new customer nav entry.
  app.use('/api/scenarios', isAuthenticated, getOrCreateOrg, scenariosRouter);
  // Vertical underwriting desks (decision-memos/2026-10-04-vertical-program.md).
  app.use('/api/fix-and-flip', isAuthenticated, getOrCreateOrg, flipDecisionRouter);
  app.use('/api/creative-finance', isAuthenticated, getOrCreateOrg, creativeFinanceDecisionRouter);
  app.use('/api/buy-and-hold', isAuthenticated, getOrCreateOrg, buyAndHoldUnderwritingRouter);
  // Wholesale Leg 2 — the operator's versioned buy box and candidate triage.
  app.use('/api/wholesale', isAuthenticated, getOrCreateOrg, wholesaleBuyBoxRouter);
  app.use('/api/wholesale', isAuthenticated, getOrCreateOrg, wholesaleUnderwritingRouter);
  app.use('/api/wholesale', isAuthenticated, getOrCreateOrg, wholesaleDispositionRouter);
  app.use('/api/note-investor', isAuthenticated, getOrCreateOrg, noteUnderwritingRouter);
  app.use('/api/tax-lien', isAuthenticated, getOrCreateOrg, taxUnderwritingRouter);
  app.use('/api/commercial', isAuthenticated, getOrCreateOrg, commercialUnderwritingRouter);
  app.use('/api/short-term-rental', isAuthenticated, getOrCreateOrg, strUnderwritingRouter);
  app.use('/api/mobile-home', isAuthenticated, getOrCreateOrg, mobileHomeUnderwritingRouter);
  app.use('/api/agent-investor', isAuthenticated, getOrCreateOrg, agentOwnBookDecisionRouter);
  app.use('/api/multifamily', isAuthenticated, getOrCreateOrg, multifamilyUnderwritingRouter);
  app.use('/api/exchange-1031', isAuthenticated, getOrCreateOrg, exchange1031Router);
  // FOUNDER-ONLY, and it was not. `client/src/App.tsx` gates the Dunning
  // Manager page behind FounderProtectedRoute with the note "the dunning API is
  // founder-only (requireFounder on the whole router, P1-5)" — that was false.
  // The router carried `isAuthenticated` and nothing else, so a client route
  // guard was the only thing standing in front of AcreOS's own billing console:
  // every organization's failed subscription payments, the total amount at risk
  // across the platform, and POST /:id/{retry,cancel,resolve} — which charge a
  // Stripe invoice and mutate another org's dunning state.
  //
  // Founder-only is the right verdict, not org-scoping: dunning chases
  // subscription payments TO AcreOS, the one flow AcreOS is a party to
  // ("be the rail, not the provider"). No org owns this queue.
  app.use('/api/dunning', isAuthenticated, requireFounder, dunningRouter);
  app.use('/api/onboarding', isAuthenticated, getOrCreateOrg, onboardingRouter);
  // User-scoped appearance preferences (theme/mode/font/density/motion).
  // No org context needed — preferences are user-level.
  app.use('/api/me/preferences', isAuthenticated, preferencesRouter);
  // Tahoe E5 — per-org first-party theming (accent/logo/density). Needs org
  // context; reads open to members, writes gated to admin+ inside the router.
  app.use('/api/tenant-theme', isAuthenticated, getOrCreateOrg, tenantThemeRouter);
  // Tahoe E6 — server-backed per-user UI state (collapsed panels, view
  // toggles, dismissed banners). Org context keys each row to (org, user).
  app.use('/api/ui-state', isAuthenticated, getOrCreateOrg, uiStateRouter);
  app.use('/api/byok', isAuthenticated, getOrCreateOrg, byokRouter);
  // R1c native inbox — mailbox connect/callback/list/disconnect. Same auth
  // posture as byok; env-gated per provider (inert until the OAuth app is set).
  app.use('/api/mailbox', isAuthenticated, getOrCreateOrg, mailboxRouter);
  // Persona setter — drives vocabulary swaps, default surfaces, onboarding
  // path per VERTICAL-EXPANSION-PLAN.md. User-scoped, no org context needed.
  app.use('/api/me/persona', isAuthenticated, personaRouter);
  // Canonical "should this user be force-routed through onboarding?"
  // endpoint. Replaces the prior client-side multi-signal OR.
  app.use('/api/me/needs-onboarding', isAuthenticated, getOrCreateOrg, needsOnboardingRouter);
  // Wave 3 Workstream E (distribution telemetry). One-shot idempotent
  // sink for the UTM snapshot the browser captured pre-signup. User-
  // scoped, no org context needed — attribution is per-user.
  app.use('/api/me/acquisition-utm', isAuthenticated, acquisitionUtmRouter);
  // Constitution §7 + Colorado SB 24-205 — auditable AI-disclosure consent.
  // No org context needed (disclosure is per-user, not per-org).
  app.use('/api/me/ai-disclosure', isAuthenticated, aiDisclosureRouter);
  // Phase Zero-Three gate (Beatrice audit 2026-06-01) — auditable record of
  // the customer's acknowledgement on first /pax visit. Replaces the prior
  // localStorage greeting-dismissed key (not auditable).
  app.use('/api/pax', isAuthenticated, paxDisclosureRouter);
  // Feature flags — read endpoint accessible to authenticated users (returns
  // their resolved view); admin endpoints inside the router enforce founder.
  app.use('/api/feature-flags', isAuthenticated, getOrCreateOrg, featureFlagsRouter);

  // Swagger UI + OpenAPI spec — no auth required so external integrators
  // can consume the spec before signing up. Registered BEFORE the
  // catch-all `app.use('/api', isAuthenticated, …, epicServicesRouter)`
  // below; otherwise that middleware chain 401s the docs endpoint even
  // though the router itself is open.
  app.use('/api/docs', apiDocsRouter);

  // Public e-sign endpoints — external signers (no AcreOS account)
  // authenticate via an HMAC token in the URL, not Clerk. Must register
  // BEFORE the app.use('/api', isAuthenticated, …) catch-all below, or
  // the catch-all 401s them. See server/services/signingTokens.ts.
  const { registerPublicSignRoutes } = await import("./routes-public-sign");
  registerPublicSignRoutes(app);

  // Public transparency report JSON (/api/transparency + /schema) — anonymous
  // by design (linked from the public page + external auditors). Moved here
  // from the tail of this function (2026-07-08): registered after the
  // '/api' isAuthenticated catch-all below, the catch-all 401'd anonymous
  // visitors before the handler ever ran — the exact trap this comment
  // block documents for /api/docs and the e-sign routes.
  registerTransparencyRoutes(app);

  // Twilio callbacks (inbound SMS incl. STOP, delivery status, recording
  // status). Twilio carries no session and each route verifies Twilio's own
  // signature, fail closed — so they must register BEFORE the catch-all below,
  // or it 401s every delivery before the signature check runs (and, under E2E
  // test auth, resolves an org inside the provider's callback).
  // tests/unit/inboundWebhooksReachAnonymously.test.ts boots the app to pin it.
  await registerTwilioWebhookRoutes(app);

  // The other provider callbacks, for the same reason. Each authenticates the
  // provider itself, fail closed, before it reads or writes anything:
  //   Lob          — HMAC over timestamp + raw body (LOB_WEBHOOK_SECRET)
  //   Stripe Connect — Stripe signature over the raw body (STRIPE_CONNECT_WEBHOOK_SECRET)
  //   SES events   — pinned SNS topic + SNS message signature
  //   SendGrid     — Ed25519 signed event webhook
  //   inbound email — pinned SNS topic + SNS signature, or HMAC fallback
  //   title orders — partner API key + HMAC with that partner's own secret
  //   Meta lead ads — hub.verify_token (GET) + X-Hub-Signature-256 over the
  //                  raw body (POST); leads land in the founder's own org via
  //                  resolveFounderOrganization(), or are refused — never guessed
  const { registerLobWebhookRoutes } = await import("./routes/lob-webhooks");
  registerLobWebhookRoutes(app);
  registerStripeConnectWebhookRoute(app);
  registerSesEventRoutes(app);
  registerSendGridEventRoutes(app);
  registerInboundEmailWebhookRoute(app);
  const { registerTitleOrderStatusWebhookRoute } = await import("./routes-title-partners");
  registerTitleOrderStatusWebhookRoute(app);
  registerMetaLeadAdsWebhookRoutes(app);

  // Borrower portal — PUBLIC by design (borrowers have no AcreOS account;
  // they authenticate via accessToken+email / signed session cookies inside
  // each handler). Must register BEFORE the '/api' isAuthenticated catch-all
  // below, or the catch-all 401s every anonymous borrower before the handler
  // runs — the same trap documented above for /api/docs, e-sign routes, and
  // the transparency report. Every mutating borrower route carries its own
  // per-route gate (validateBorrowerSession / isAuthenticated); only the
  // credential-exchange and cookie-gated statement routes are anonymous.
  registerBorrowerRoutes(app);

  // Ops service API — machine-readable operations for the AI COO.
  // Bearer-token auth (OPS_SERVICE_TOKEN), no Clerk session — so these must
  // register BEFORE the '/api' isAuthenticated catch-all below, or the
  // catch-all 401s every ops call before the handlers run (the same trap as
  // the borrower portal above; while these sat at the tail of this function
  // the ops ledger never accepted a write and the ledger-backed kill
  // switches were unreachable). See routes-ops.ts, routes-ledger.ts,
  // routes-killswitches.ts.
  registerOpsRoutes(app);
  registerLedgerRoutes(app);
  registerKillSwitchRoutes(app);

  // EPIC Services: Seller Motivation, County Opportunity, Title Chain, Investor Network, Financial OS, Developer API
  app.use('/api', isAuthenticated, getOrCreateOrg, epicServicesRouter);

  // Data Intelligence: USDA NASS, Census, Parcel Fusion, Blind Offer Calculator, Freedom Meter
  app.use('/api/data-intel', isAuthenticated, getOrCreateOrg, dataIntelligenceRouter);

  // Epic A: Evening Review Dashboard
  {
    const nightCapRouter = (await import("./routes-night-cap")).default;
    app.use('/api/night-cap', isAuthenticated, getOrCreateOrg, nightCapRouter);
  }

    // Bulk stage update for deals with undo support
  app.post("/api/deals/bulk-stage-update", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const org = req.organization;
      const { ids, newStage, confirmed } = req.body;
      
      // Validate required fields
      if (!Array.isArray(ids) || ids.length === 0) {
        return Errors.badRequest(res, "ids must be a non-empty array");
      }
      
      if (!newStage || typeof newStage !== "string") {
        return Errors.badRequest(res, "newStage is required");
      }
      
      // Validate stage against the shared vocabulary (W3.4 — this route
      // used to carry its own duplicated list and NO transition check,
      // letting a bulk drag jump negotiating → closed around the state
      // machine the single-deal routes enforce).
      const { DEAL_STATUSES, validateDealTransition } = await import("@shared/lifecycle/pipeline-status");
      if (!(DEAL_STATUSES as readonly string[]).includes(newStage)) {
        return Errors.badRequest(res, `Invalid stage. Must be one of: ${DEAL_STATUSES.join(", ")}`, { validStages: DEAL_STATUSES });
      }

      // Get the current state of all deals for safety/undo
      const existingDeals = await storage.getDealsByIds(org.id, ids);

      // Check if any deals weren't found
      const foundIds = existingDeals.map(d => d.id);
      const missingIds = ids.filter((id: number) => !foundIds.includes(id));

      if (missingIds.length > 0) {
        return sendError(res, 404, "NOT_FOUND", `Some deals not found: ${missingIds.join(", ")}`, { missingIds });
      }

      // Filter out deals that are already in the target stage
      const dealsToUpdate = existingDeals.filter(d => d.status !== newStage);
      const alreadyInStage = existingDeals.filter(d => d.status === newStage);

      // Enforce the same per-deal transition rules as PUT /api/deals/:id.
      const blocked = dealsToUpdate
        .map(d => ({ id: d.id, error: validateDealTransition(d.status, newStage) }))
        .filter((b): b is { id: number; error: string } => b.error !== null);
      if (blocked.length > 0) {
        return Errors.badRequest(
          res,
          `${blocked.length} deal(s) cannot move to "${newStage}": ${blocked[0].error}`,
          { blocked },
        );
      }
      
      if (dealsToUpdate.length === 0) {
        return res.status(200).json({
          message: "No deals needed updating - all are already in the target stage",
          updatedCount: 0,
          skippedCount: alreadyInStage.length,
          previousStates: [],
        });
      }
      
      // If not confirmed, return preview for confirmation
      if (!confirmed) {
        const stageTransitions = dealsToUpdate.map(d => ({
          id: d.id,
          propertyId: d.propertyId,
          currentStage: d.status,
          newStage,
        }));
        
        return res.status(200).json({
          requiresConfirmation: true,
          message: `This will update ${dealsToUpdate.length} deal(s) to stage "${newStage}"`,
          dealsToUpdate: stageTransitions,
          skippedCount: alreadyInStage.length,
        });
      }
      
      // Perform the bulk update
      const idsToUpdate = dealsToUpdate.map(d => d.id);
      const updatedCount = await storage.bulkUpdateDeals(org.id, idsToUpdate, { status: newStage }, { actorUserId: req.user?.id ?? null });

      // A bulk stage move is N real transitions. This route emitted no
      // deal.stage_changed for workflows (audit of e3debe0); `dealsToUpdate`
      // is the real pre-image of each row. (The transition's evidence is
      // recorded by the repository's bulkUpdateDeals.)
      const { emitDealStageChanged } = await import("./services/dealEvents");
      for (const before of dealsToUpdate) {
        emitDealStageChanged(org.id, before, { ...before, status: newStage });
      }
      
      // Save previous states for undo capability
      const previousStates = dealsToUpdate.map(d => ({
        id: d.id,
        previousStage: d.status,
      }));
      
      // Create audit log entry
      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "bulk_stage_update",
        entityType: "deal",
        entityId: 0,
        changes: { after: { ids: idsToUpdate, newStage, previousStates, count: updatedCount } } as any,
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });
      
      res.json({
        success: true,
        message: `Successfully updated ${updatedCount} deal(s) to stage "${newStage}"`,
        updatedCount,
        skippedCount: alreadyInStage.length,
        previousStates,
        undoAvailable: true,
      });
    } catch (error) {
      // A deal changed stage after this request read it: nothing was written
      // (the repository's move is all or nothing) and the answer is 409.
      if (answerDealWriteRefusal(res, error)) return;
      logger.error("Bulk stage update deals error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });
  
  // Undo bulk stage update
  app.post("/api/deals/bulk-stage-undo", isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const org = req.organization;
      const { previousStates } = req.body;
      
      if (!Array.isArray(previousStates) || previousStates.length === 0) {
        return Errors.badRequest(res, "previousStates must be a non-empty array");
      }
      
      // Validate structure of previousStates
      for (const state of previousStates) {
        if (!state.id || !state.previousStage) {
          return Errors.badRequest(res, "Each previousState must have id and previousStage properties");
        }
      }
      
      // What may be undone is what a recorded bulk move changed, not what the
      // client says it changed (audit of 7cc7345: this took any {id,
      // previousStage}, so it could set any stage on any deal — a deleted one
      // included — around the state machine the bulk move itself enforces).
      // The server's own record: the bulk_stage_update audit entries of the
      // last 24 hours, newest first.
      const recentMoves = await storage.getAuditLogs(org.id, {
        action: "bulk_stage_update",
        entityType: "deal",
        startDate: new Date(clock.nowMs() - 24 * 60 * 60 * 1000),
        limit: 200,
      });
      const recordedMove = new Map<number, { previousStage: string; newStage: string }>();
      for (const entry of recentMoves) {
        const after = (entry.changes as { after?: { newStage?: string; previousStates?: Array<{ id: number; previousStage: string }> } } | null)?.after;
        for (const ps of after?.previousStates ?? []) {
          if (!recordedMove.has(ps.id) && after?.newStage) {
            recordedMove.set(ps.id, { previousStage: ps.previousStage, newStage: after.newStage });
          }
        }
      }

      // Restore each deal to its previous state
      let restoredCount = 0;
      const errors: Array<{ id: number; error: string }> = [];
      
      for (const state of previousStates) {
        try {
          const deal = await storage.getDeal(org.id, state.id);
          if (!deal) {
            errors.push({ id: state.id, error: "Deal not found" });
            continue;
          }
          const move = recordedMove.get(Number(state.id));
          if (!move || move.previousStage !== state.previousStage || move.newStage !== deal.status) {
            errors.push({ id: state.id, error: "No recent bulk move of this deal to undo" });
            continue;
          }
          // The restored stage must be a real deal stage (this took any
          // client string). An undo may move backwards — that is its purpose —
          // so it is not held to the forward-only table; the repository
          // records the transition's evidence (a closed deal un-done is a
          // retracted sale) and workflows see the stage change.
          const { isDealStatus } = await import("@shared/lifecycle/pipeline-status");
          if (!isDealStatus(state.previousStage)) {
            errors.push({ id: state.id, error: `Not a deal stage: ${String(state.previousStage)}` });
            continue;
          }
          const restored = await storage.updateDeal(state.id, { status: state.previousStage }, undefined, org.id, { backwardUndo: true, actorUserId: req.user?.id ?? null });
          const { emitDealStageChanged } = await import("./services/dealEvents");
          emitDealStageChanged(org.id, deal, restored);
          restoredCount++;
        } catch (err: any) {
          errors.push({ id: state.id, error: err.message || "Unknown error" });
        }
      }
      
      // Create audit log entry for the undo
      const user = req.user;
      const userId = user?.id || user?.id;
      await storage.createAuditLogEntry({
        organizationId: org.id,
        userId,
        action: "bulk_stage_undo",
        entityType: "deal",
        entityId: 0,
        changes: { after: { previousStates, restoredCount, errors: errors.length > 0 ? errors : undefined } } as any,
        ipAddress: req.ip || req.socket?.remoteAddress,
        userAgent: req.headers["user-agent"],
      });
      
      if (errors.length > 0) {
        return res.status(207).json({
          success: false,
          message: `Partially restored ${restoredCount} of ${previousStates.length} deals`,
          restoredCount,
          errors,
        });
      }
      
      res.json({
        success: true,
        message: `Successfully restored ${restoredCount} deal(s) to their previous stages`,
        restoredCount,
      });
    } catch (error) {
      logger.error("Bulk stage undo error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  
  // F-D32 (2026-05-21): every /api/founder/* and /api/admin/* mount below
  // was previously `isAuthenticated` only — any signed-in CUSTOMER could hit
  // founder-only endpoints (vendor status, critical alerts, support tools,
  // setup wizard, intelligence platform, etc.). Adding `requireFounder` at
  // the mount layer is the canonical gate; the middleware 404s non-founders
  // to hide existence.
  //
  // Founder Intelligence API — passive monitoring & platform analytics
  {
    const founderIntelRouter = (await import("./routes-founder-intelligence")).default;
    app.use('/api/founder/intelligence', isAuthenticated, requireFounder, founderIntelRouter);
  }

  // Pillar S — one canonical founder inbox.
  {
    const founderNowRouter = (await import("./routes-founder-now")).default;
    app.use('/api/founder/now', isAuthenticated, requireFounder, founderNowRouter);
  }

  // Founder cockpit — the monthly check-in surface composing 13 fragmented summary endpoints.
  {
    const founderCockpitRouter = (await import("./routes-founder-cockpit")).default;
    app.use('/api/founder/cockpit', isAuthenticated, requireFounder, founderCockpitRouter);
  }

  // Founder Bridge — single-shot data endpoint for /founder/bridge. Returns
  // hero metric + 3 telemetry tiles + agents + action queue in one read.
  {
    const founderBridgeRouter = (await import("./routes-founder-bridge")).default;
    app.use('/api/founder/bridge', isAuthenticated, requireFounder, founderBridgeRouter);
  }

  // Founder Finance — buckets/MRR/contribution-margin/cost-mix/triggers/recovery
  // transfers. Read-side aggregation of `financial_ledger` + write-side recovery
  // controls. Weaves into /founder (Now) tiles + /founder/steering sections
  // per the founder-side integration map; no new top-level /founder/finance
  // route. See server/routes-finance-ledger.ts.
  {
    const financeLedgerRouter = (await import("./routes-finance-ledger")).default;
    app.use('/api/founder/finance', isAuthenticated, getOrCreateOrg, requireFounder, financeLedgerRouter);
  }

  // R4: Clerk-native MFA enforcement on every /api/admin/* route. Users
  // with MFA enabled in Clerk must have completed second-factor in this
  // session; high-trust paths (admin recovery, ownership transfer)
  // additionally require MFA *be set up*. See requireClerkMFA for the
  // full decision matrix.
  //
  // ORDER IS LOAD-BEARING. Express evaluates middleware in REGISTRATION
  // order, so this app.use MUST precede every /api/admin/* handler. It used
  // to sit ~700 lines below, which left /api/admin/finance,
  // /api/admin/support/saved-replies, /api/admin/support/customer-context,
  // /api/admin/feature-flags, /api/admin/audit-log/verify[-all],
  // /api/admin/deployments and /api/admin/dr-drills reaching their handlers
  // and returning BEFORE the gate ever ran — second factor silently skipped
  // on five of the seven admin surfaces. (They were still behind
  // isAuthenticated + requireFounder, so this was a missing second factor,
  // not an open door — but customer-context reads any org's MRR and audit
  // trail, which is exactly what a second factor is for.)
  // tests/unit/adminMfaOrdering.test.ts now fails the build if any
  // /api/admin route is registered above this line.
  app.use("/api/admin", isAuthenticated, requireClerkMFA);

  // Admin Finance — Tahoe L6 system-of-record + reserve floor compliance.
  // Platform-level (not org-scoped); founder-gated. Mounted distinct from
  // /api/founder/finance because the surface is "platform admin" — reserve
  // floor + system-of-record posture probes are not customer-facing.
  {
    const adminFinanceRouter = (await import("./routes-admin-finance")).default;
    app.use('/api/admin/finance', isAuthenticated, getOrCreateOrg, requireFounder, adminFinanceRouter);
  }

  // Pillar R — founder admin for trust-graduation tiers.
  {
    const founderGraduationRouter = (await import("./routes-founder-graduation")).default;
    app.use('/api/founder/graduation', isAuthenticated, requireFounder, founderGraduationRouter);
  }

  // Founder Chat (Atlas) — chat-spine SSE stream + thread management.
  // Phase B of the founder-chat plan; mounts the only new founder-side
  // HTTP surface (the 40 tools live behind this endpoint). Importing
  // the routes module side-effect-registers the tool inventory.
  //
  // DEPRECATED 2026-06-05 (wave B1 audit): the canonical founder chat
  // surface is the Solene chat (registerSoleneChatRoutes). This route
  // is still mounted because the existing client hooks under
  // client/src/hooks/use-founder-chat*.ts + components/founder-chat/*
  // + components/modals/quick-offer-modal.tsx (POST /api/atlas/analyze)
  // continue to hit it. Migrate those callers, then drop this mount and
  // the routes-founder-chat.ts file in a follow-up cleanup.
  {
    app.use("/api/founder/chat", (req, _res, next) => {
      logger.warn("[founder-chat] legacy route hit — should migrate to Solene chat", {
        metadata: { path: req.path },
      });
      next();
    });
    const { registerFounderChatRoutes } = await import("./routes-founder-chat");
    registerFounderChatRoutes(app);
  }

  // Founder Vendor Status — aggregated Statuspage feeds for /founder-home tile
  {
    const vendorStatusRouter = (await import("./routes-founder-vendor-status")).default;
    app.use('/api/founder/vendor-status', isAuthenticated, requireFounder, vendorStatusRouter);
  }

  // Founder Critical Alerts — P0/P1 ack-timer + escalation banner backing
  {
    const criticalAlertsRouter = (await import("./routes-founder-critical-alerts")).default;
    app.use('/api/founder/critical-alerts', isAuthenticated, requireFounder, criticalAlertsRouter);
  }

  // Support — saved replies (operator pre-canned responses)
  {
    const savedRepliesRouter = (await import("./routes-support-saved-replies")).default;
    app.use('/api/admin/support/saved-replies', isAuthenticated, requireFounder, savedRepliesRouter);
  }

  // Support — customer-context sidebar feed (org details + recent activity + open tickets)
  {
    const customerContextRouter = (await import("./routes-support-customer-context")).default;
    app.use('/api/admin/support/customer-context', isAuthenticated, requireFounder, customerContextRouter);
  }

  // Founder Setup API — interactive credential wizard
  {
    const setupRouter = (await import("./routes-setup")).default;
    app.use('/api/founder/setup', isAuthenticated, requireFounder, setupRouter);
  }

  // ============================================
  // ADMIN FEATURE FLAGS (founder-only)
  // ============================================
  app.get("/api/admin/feature-flags", isAuthenticated, getOrCreateOrg, requireFounder, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { platformFeatureFlags } = await import("@shared/schema");
      const flags = await db.select().from(platformFeatureFlags).limit(1000);
      res.json(flags);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // Delegates to featureFlagService, and that is the whole point of this handler.
  //
  // It used to write `enabled` DIRECTLY — and `enabled` is the back-compat
  // column. `state` is canonical: `rowToFlag` reads `state` and only falls back
  // to `enabled` when `state` is NULL, which no row written since the migration
  // is. So a founder flipped a flag here, got a 200 showing `enabled: true`, and
  // `/api/config/features`, `requireLadderFlag` and every other consumer went on
  // reading `state` — unchanged.
  //
  // The dangerous direction is the other one: setting `enabled: false` on a flag
  // whose `state` is "on" left the feature ON for every customer while the
  // console reported it off. `feature_marketplace` and `feature_capital_markets`
  // are governance flags behind `requireLadderFlag`, so that is a founder
  // believing they closed an expansion gate that is still open.
  //
  // `featureFlagService.setFlag` writes BOTH columns from either input. It is
  // the single owner; see tests/unit/featureFlagSingleWriter.ts.
  app.patch("/api/admin/feature-flags/:key", isAuthenticated, getOrCreateOrg, requireFounder, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { featureFlagService } = await import("./services/featureFlags");
      const { enabled } = req.body;
      if (typeof enabled !== "boolean") {
        return Errors.badRequest(res, "enabled (boolean) is required");
      }
      const updated = await featureFlagService.setFlag(
        routeParam(req.params.key),
        { enabled },
        req.user?.id,
      );
      if (!updated) {
        return Errors.notFound(res, "feature flag");
      }
      res.json(updated);
    } catch (err) {
      const { RetiredFeatureFlagError } = await import("./services/featureFlags");
      if (err instanceof RetiredFeatureFlagError) {
        return Errors.notFound(res, "feature flag");
      }
      Errors.internal(res, err);
    }
  });

  // Sovereign Company Protocol routes — ALL require authentication + org context
  // DEFECT-0001: Previously used Router() with `as any` casting which silently
  // bypassed auth middleware. Now each path prefix explicitly enforces auth.
  {
    // F-D32: every /api/founder/v*/ surface also needs requireFounder before
    // the per-route handlers run. Without it any customer can hit Sovereign
    // Company Protocol endpoints (constitution, evolution, costs, briefing,
    // etc.). /api/notifications stays customer-reachable.
    // v6/v7/v8 routers were deleted (audit F-17-1); their auth guards go too.
    app.use('/api/founder/v10', isAuthenticated, getOrCreateOrg, requireFounder);
    app.use('/api/founder/v11', isAuthenticated, getOrCreateOrg, requireFounder);
    app.use('/api/founder/v12', isAuthenticated, getOrCreateOrg, requireFounder);
      app.use('/api/founder/v14', isAuthenticated, getOrCreateOrg, requireFounder);
    app.use('/api/founder/job-health', isAuthenticated, getOrCreateOrg, requireFounder);
    app.use('/api/founder/agent-collaboration', isAuthenticated, getOrCreateOrg, requireFounder);
    // F-D32 (2026-05-21): /api/scp/v2/* registered all 16 routes with ZERO
    // middleware. Anyone on the internet could POST /api/scp/v2/evolution/rollback,
    // /trust/demote, or /trust/promote — anonymous attackers could roll back the
    // company's agent evolution. Gate every SCPv2 surface at the mount layer.
    app.use('/api/scp/v2', isAuthenticated, getOrCreateOrg, requireFounder);
    app.use('/api/notifications', isAuthenticated, getOrCreateOrg);

    // V6–V8 founder-narrative routers (sovereign-company / learning-company /
    // living-organization) were deleted 2026-08-06 (audit F-17-1): their only
    // client consumers were the retired founder narrative components (WarRoom,
    // ScenarioEngine, StrategicCompass, …), all long-unmounted. The underlying
    // services they fronted stay live via ceoCommandBridge and the worker jobs;
    // only the dead HTTP facade + the three services it solely owned were removed.
    const { registerFounderV10Routes } = await import("./routes-founder-conscious-organization");
    registerFounderV10Routes(app);
    const { registerFounderV11Routes } = await import("./routes-founder-anticipatory-enterprise");
    registerFounderV11Routes(app);
    const { registerFounderV12Routes } = await import("./routes-founder-real-runtime");
    registerFounderV12Routes(app);
    // /api/founder/v13 (sentient-enterprise) RETIRED 2026-08-29 — stage-4
    // turn 18, founder Decision F (OD-10): all ~68 routes removed with their
    // tower; V13 tables await the OD-8 drop batch.
    const { registerFounderV14Routes } = await import("./routes-founder-self-running-company");
    registerFounderV14Routes(app);
    // CMO ad engine — native ad generation, founder approval, broadcast.
    const { registerCmoRoutes } = await import("./routes-cmo");
    registerCmoRoutes(app);
    // Founder studio (Phase C of founder redesign) — every dial in one API.
    const { registerFounderStudioRoutes } = await import("./routes-founder-studio");
    registerFounderStudioRoutes(app);
    // Founder studio dial sub-surfaces (allocation, credits, triggers,
    // routing, BYOK, infra) — each writes through the same settings service
    // so the legacy dial catalog reflects every change automatically.
    const { registerFounderStudioDialRoutes } = await import("./routes-founder-studio-dials");
    registerFounderStudioDialRoutes(app);
    // Founder inspector (Phase D) — provenance lens for agents / decisions / audit.
    const { registerFounderInspectorRoutes } = await import("./routes-founder-inspector");
    registerFounderInspectorRoutes(app);
    // Founder inspector finance enrichments — Cost tab for /org/:id, per-event
    // provenance, per-provider audit, and emergency channel overrides.
    const { registerFounderInspectorFinanceRoutes } = await import(
      "./routes-founder-inspector-finance"
    );
    registerFounderInspectorFinanceRoutes(app);
    // SCP v2 routes — golden-suite, briefing, evolution/dashboard, evolution/status,
    // costs, constitution, trust/promotions. File was orphaned from this
    // registration block; 7 GET endpoints were 404ing in production. Caught
    // 2026-05-11 via the endpoint health probe.
    const { registerSCPv2Routes } = await import("./routes-scp-v2");
    registerSCPv2Routes(app);
    const { registerSovereignIntegrationRoutes } = await import("./routes-sovereign-integration");
    registerSovereignIntegrationRoutes(app);
    const { registerFounderIntegrationsRoutes } = await import("./routes-founder-integrations");
    registerFounderIntegrationsRoutes(app);
    // Platform Connections — native connect-an-account infra: founder-entered
    // credentials (encrypted, DB-first with env fallback), live verify, and
    // the prewired OAuth flows for ad accounts.
    const { registerConnectionsRoutes } = await import("./routes-connections");
    registerConnectionsRoutes(app);
    // Free-distribution: per-route server-rendered <head> for the public
    // content surfaces (field-notes / compare / learn) — social cards and
    // first-pass crawlers stop seeing the homepage head on every URL.
    const { registerSeoHeadRoutes } = await import("./routes-seo-head");
    registerSeoHeadRoutes(app);
    // Phase 7 Months 7: Hartwell title-partner API — POST /title-orders +
    // ALTA Pillar 2 wire instructions + partner registry. (Its inbound status
    // webhook registers before the /api catch-all.)
    const { registerTitlePartnerRoutes } = await import("./routes-title-partners");
    registerTitlePartnerRoutes(app);
    // Phase 3 Week 9: AI cost ceiling + founder cost dashboard endpoints.
    const { registerAiCostRoutes } = await import("./routes-ai-cost");
    registerAiCostRoutes(app);
    // Sentry cost tuning: founder-only observability cost dashboard.
    const { registerObservabilityCostRoutes } = await import("./routes-observability-cost");
    registerObservabilityCostRoutes(app);
    // Wave 10: Self-tuning cost optimiser — founder dashboard + apply endpoint.
    const { registerCostOptimizerRoutes } = await import("./routes-cost-optimizer");
    registerCostOptimizerRoutes(app);
    // Wave 10: Per-customer unit economics + profit-margin dashboard.
    const { registerUnitEconomicsRoutes } = await import("./routes-unit-economics");
    registerUnitEconomicsRoutes(app);
  }

  // Executive Revenue Dashboard — Founder-only aggregate metrics
  app.get('/api/founder/executive-dashboard', isAuthenticated, getOrCreateOrg, requireFounder, async (req: AuthenticatedRequest, res: Response) => {
    try {
      logger.info("[ExecutiveDashboard] Fetching metrics");

      // Active organizations and subscription breakdown
      const allOrgs = await db.select().from(organizations).limit(10000);
      const activeOrgs = allOrgs.filter(o => o.subscriptionStatus === "active");
      const thirtyDaysAgo = new Date(clock.nowMs() - 30 * 24 * 60 * 60 * 1000);
      const orgsCreatedLast30 = allOrgs.filter(o => o.createdAt && new Date(o.createdAt) >= thirtyDaysAgo).length;

      // MRR calculation — pulls prices from the canonical
      // shared/billing/tier-pricing.ts so this surface can never drift
      // from the pricing page or Stripe checkout amounts again.
      // Yearly subscriptions are normalised to a per-month figure.
      const mrr = activeOrgs.reduce((total, org) => {
        const interval = (org.billingInterval === "yearly" ? "yearly" : "monthly") as "monthly" | "yearly";
        return total + monthlyRevenueCentsFor(org.subscriptionTier, interval) / 100;
      }, 0);

      // FW-MARISOL-1 (push-forward 2026-05-08): customer-concentration alert.
      // Marisol/Ashok/Harlowe converged: any single org contributing >20% of
      // total MRR is a Series-A diligence red flag. Surface the top 5 with
      // their MRR share so the founder can see the concentration shape at a
      // glance. Threshold is 20% (a common diligence trip-wire).
      const orgMrrCents = activeOrgs.map((org) => {
        const interval = (org.billingInterval === "yearly" ? "yearly" : "monthly") as "monthly" | "yearly";
        return {
          orgId: org.id,
          name: org.name,
          slug: org.slug,
          mrrCents: monthlyRevenueCentsFor(org.subscriptionTier, interval),
          tier: org.subscriptionTier,
        };
      })
        .filter((row) => row.mrrCents > 0)
        .sort((a, b) => b.mrrCents - a.mrrCents);
      const totalMrrCents = orgMrrCents.reduce((s, r) => s + r.mrrCents, 0);
      const top5 = orgMrrCents.slice(0, 5).map((row) => ({
        orgId: row.orgId,
        name: row.name,
        slug: row.slug,
        tier: row.tier,
        mrrCents: row.mrrCents,
        sharePct: totalMrrCents > 0
          ? Math.round((row.mrrCents / totalMrrCents) * 10000) / 100
          : 0,
      }));
      const concentrationFlag = top5.length > 0 && top5[0].sharePct > 20;
      const concentration = {
        threshold: 20,
        flag: concentrationFlag,
        top1SharePct: top5[0]?.sharePct ?? 0,
        top5,
        totalMrrCents,
      };

      // Churn: orgs that cancelled or downgraded in last 30 days
      const churnedOrgs = allOrgs.filter(o =>
        o.subscriptionStatus !== "active" &&
        o.updatedAt && new Date(o.updatedAt) >= thirtyDaysAgo
      ).length;
      const churnRate = activeOrgs.length > 0 ? churnedOrgs / activeOrgs.length : 0;

      // ARPU
      const arpu = activeOrgs.length > 0 ? mrr / activeOrgs.length : 0;

      // Tier breakdown
      const tierBreakdown = activeOrgs.reduce((acc, org) => {
        const tier = limitsTierFor(org.subscriptionTier);
        acc[tier] = (acc[tier] || 0) + 1;
        return acc;
      }, {} as Record<string, number>);

      // Platform-wide usage stats
      const [leadCount] = await db.select({ count: count() }).from(leads).where(isNull(leads.deletedAt));
      const [propertyCount] = await db.select({ count: count() }).from(properties);
      const [dealCount] = await db.select({ count: count() }).from(deals);

      // NPS metrics — last 90 days only so the score reflects recent
      // sentiment, not all-time. Earlier this endpoint pulled all rows; the
      // 90d window prevents one cohort from anchoring NPS forever.
      const ninetyDaysAgo = new Date(clock.nowMs() - 90 * 24 * 60 * 60 * 1000);
      const npsRows = await db.select().from(npsResponses).limit(50000);
      const recentNps = npsRows.filter(r => r.createdAt && new Date(r.createdAt) >= ninetyDaysAgo);
      const npsCount = recentNps.length;
      const npsAvg = npsCount > 0 ? recentNps.reduce((sum, r) => sum + r.score, 0) / npsCount : 0;
      const promoters = recentNps.filter(r => r.score >= 9).length;
      const detractors = recentNps.filter(r => r.score <= 6).length;
      const passives = npsCount - promoters - detractors;
      const npsScore = npsCount > 0 ? Math.round(((promoters - detractors) / npsCount) * 100) : 0;

      // Forward-looking churn risk — last scored row per active org.
      // The 30-day backward churnRate above only catches orgs that already
      // left; this surface gives the founder time to intervene before they
      // do. Each active org's most recent churn_risk_scores row counts.
      const allRiskRows = await db.select().from(churnRiskScores).limit(50000);
      const latestByOrg = new Map<number, typeof allRiskRows[number]>();
      for (const row of allRiskRows) {
        const existing = latestByOrg.get(row.organizationId);
        if (!existing || (row.scoredAt && existing.scoredAt && new Date(row.scoredAt) > new Date(existing.scoredAt))) {
          latestByOrg.set(row.organizationId, row);
        }
      }
      const activeOrgIds = new Set(activeOrgs.map(o => o.id));
      const activeRiskRows = Array.from(latestByOrg.values()).filter(r => activeOrgIds.has(r.organizationId));
      const riskBands = { critical: 0, red: 0, yellow: 0, green: 0 } as Record<string, number>;
      for (const r of activeRiskRows) {
        if (r.riskBand in riskBands) riskBands[r.riskBand]++;
      }
      const riskScoreSum = activeRiskRows.reduce((sum, r) => sum + (r.riskScore ?? 0), 0);
      const riskScoreAvg = activeRiskRows.length > 0 ? Math.round(riskScoreSum / activeRiskRows.length) : 0;
      // Project forward: orgs in critical+red bands are the at-risk cohort
      // most likely to churn next. % of active orgs lets the founder read
      // it as a forward analog to the 30-day backward churnRate.
      const atRiskOrgs = riskBands.critical + riskBands.red;
      const projectedChurnRate = activeOrgs.length > 0
        ? Math.round((atRiskOrgs / activeOrgs.length) * 10000) / 100
        : 0;

      const metrics = {
        mrr,
        activeOrganizations: activeOrgs.length,
        totalOrganizations: allOrgs.length,
        newOrgsLast30Days: orgsCreatedLast30,
        churnRate: Math.round(churnRate * 10000) / 100, // percent with 2 decimals
        churnedOrgsLast30Days: churnedOrgs,
        arpu: Math.round(arpu * 100) / 100,
        tierBreakdown,
        platformUsage: {
          totalLeads: Number(leadCount.count),
          totalProperties: Number(propertyCount.count),
          totalDeals: Number(dealCount.count),
        },
        nps: {
          score: npsScore,
          average: Math.round(npsAvg * 100) / 100,
          responseCount: npsCount,
          promoters,
          passives,
          detractors,
        },
        churnRisk: {
          // Forward-looking: distribution of active orgs across risk bands +
          // % at risk (critical+red). Founder uses this to decide when to
          // intervene; the 30-day churnRate above is post-mortem.
          bands: riskBands,
          atRiskOrgs,
          projectedChurnRate,
          averageRiskScore: riskScoreAvg,
          scoredOrgs: activeRiskRows.length,
        },
        concentration,
      };

      logger.info("[ExecutiveDashboard] Metrics fetched successfully", { mrr, activeOrgs: activeOrgs.length });
      res.json(metrics);
    } catch (err: any) {
      logger.error("[ExecutiveDashboard] Error", { message: err?.message });
      // Return empty metrics so page still renders
      res.json({
        totalOrgs: 0, activeOrgs: 0, newOrgsLast30: 0,
        mrr: 0, arr: 0, mrrChange: 0,
        tierBreakdown: { free: 0, sprout: 0, starter: 0, pro: 0 },
        totalLeads: 0, totalProperties: 0, totalDeals: 0, totalNotes: 0,
        newLeadsLast7: 0, newDealsLast7: 0,
        recentSignups: [],
      });
    }
  });

  // Epic H: Auto-Delinquent Scraper route
  app.post('/api/import/auto-delinquent', isAuthenticated, getOrCreateOrg, async (req: AuthenticatedRequest, res: Response) => {
    const { county, state } = req.body as { county: string; state: string };
    if (!county || !state) return Errors.badRequest(res, "county and state are required");
    const { findAutoScrapeSource, scrapeCountyDelinquentList } = await import("./services/delinquentListScraper");
    const source = findAutoScrapeSource(county, state);
    if (!source) {
      return sendError(
        res,
        404,
        "NOT_FOUND",
        `Auto-scraping not yet available for ${county}, ${state}. Use manual CSV upload instead.`,
        { manualUploadUrl: "/api/import/tax-delinquent" },
      );
    }
    const result = await scrapeCountyDelinquentList(source);
    res.json(result);
  });

  app.use('/api/tax-delinquent', isAuthenticated, getOrCreateOrg, taxDelinquentRouter);
  // BEHIND THE MARKETPLACE LADDER FLAG, like its three siblings.
  //
  // This mount had `isAuthenticated, getOrCreateOrg` and nothing else, while
  // /api/marketplace, /api/buyer-network and /api/investor-verification all
  // carry requireLadderFlag("feature_marketplace") — the standing founder
  // decision that there is no marketplace before ~25 customers. Buyer matching
  // IS the marketplace, reached through an ungated door.
  //
  // It was not theoretical. GET /api/matching/:propertyId/buyers called
  // matchmaking.findBuyersForListing, which reads EVERY investor_profiles row
  // on the platform with no organization predicate — display name, bio,
  // location, investment range (a competitor's buying budget) and
  // verification_documents — and returned them to any authenticated member of
  // any org. Surfaced 2026-09-04 when the org-scope lint was widened to
  // Drizzle's relational query API, which it had never read.
  //
  // The flag fails closed, so this is the exposure closed and the ladder
  // enforced by the same line. Scoping findBuyersForListing itself is still
  // owed and is held in the widening register.
  app.use('/api/matching', isAuthenticated, getOrCreateOrg, requireLadderFlag("feature_marketplace"), matchingRouter);
  app.use('/api/kpis', isAuthenticated, getOrCreateOrg, kpisRouter);
  app.use('/api/analytics/cohorts', isAuthenticated, getOrCreateOrg, cohortAnalysisRouter);
  app.use('/api/property-tax', isAuthenticated, getOrCreateOrg, propertyTaxRouter);
  app.use('/api/recording-fees', isAuthenticated, recordingFeesRouter);
  app.use('/api/bookkeeping', isAuthenticated, getOrCreateOrg, bookkeepingRouter);
  // Lavender Week 10 — monthly-close + Olympia 1099 batch generator. Founder-
  // gated inside the router until the role-based permission check ships.
  app.use('/api/accounting', isAuthenticated, getOrCreateOrg, accountingRouter);
  // Wave: cost — eval suites are CPU-heavy; routed to worker via outbox.
  app.use('/api/eval', isAuthenticated, evalRouter);
  // OUTREACH A/B engine (outreach_ab_tests, string ids) — moved OFF /api/ab-tests
  // on 2026-08-27. Two different A/B engines collided on that one prefix: this
  // router registered first and shadowed the campaign-model handlers in
  // routes-integrations.ts (ab_tests table, numeric ids, {test,variants} shape)
  // — which are what the ENTIRE UI was written against. The UI's engine was the
  // dead one; every A/B surface read the wrong engine's empty list. This prefix
  // move makes the campaign engine live at /api/ab-tests and gives the outreach
  // engine its own honest namespace.
  app.use('/api/outreach-ab-tests', isAuthenticated, getOrCreateOrg, abTestsRouter);
  app.use('/api/dodd-frank', isAuthenticated, doddFrankRouter);

  // Field Scout: parcel lookup, voice transcription, photo uploads, visits, reports
  app.use('/api', isAuthenticated, getOrCreateOrg, fieldScoutRouter);

  // Phase 5-6 routes
  //
  // investor-verification and buyer-network are MARKETPLACE SATELLITES — the
  // deletion ledger's Marketplace row names them alongside matchmaking and
  // deal-rooms under a single FREEZE verdict. `/api/marketplace` itself moved
  // to the strict ladder gate (no enterprise bypass, fails closed) when
  // `expansion.marketplace-25-api-50` became a real ratchet; these two were
  // mounted with auth and nothing else, so the front door was gated while two
  // side doors stood open. Same verdict, same flag, same gate.
  app.use('/api/investor-verification', isAuthenticated, getOrCreateOrg, requireLadderFlag("feature_marketplace"), investorVerificationRouter);
  // routes-transaction-fees deleted 2026-07-29 (founder ruling "be the rail, not
  // the provider"): a platform escrow / take-a-cut / manual-payout console over
  // AcreOS's own balance. Every handler was a stub, and POST /fees/payouts/trigger
  // returned 202 "processing" while doing nothing. Custody is not AcreOS's to hold.
  // /api/call-routing deleted 2026-08-01 (Voice / AI voice kill): every handler
  // returned a hardcoded stub config presented as real — honesty gate applies.
  app.use('/api/buyer-network', isAuthenticated, getOrCreateOrg, requireLadderFlag("feature_marketplace"), buyerNetworkRouter);
  // routes-tax-optimization deleted 2026-07-29 (Nothing-lies wave A): 10 of 11
  // endpoints returned 501 and no client consumed the mount. The real tax
  // optimizer API is /api/tax-optimizer/* in routes-misc.ts.
  // FREEZE — a marketplace satellite, named in the same ledger row as
  // buyer-network and investor-verification, both of which took this gate.
  app.use('/api/deal-rooms', isAuthenticated, getOrCreateOrg, requireLadderFlag("feature_deal_rooms"), dealRoomsRouter);
  app.use('/api/data-api', dataApiRouter); // API key auth handled internally
  // (/api/docs registered above, before the /api catch-all auth middleware)

  // ============================================
  // DOMAIN ROUTE MODULES
  // ============================================
  registerDashboardRoutes(app);
  registerJobHealthRoutes(app);
  // Kareem §1: admin endpoints to verify the audit_log hash chain. Founder-
  // only; emits its own audit_event for every verification run.
  registerAdminAuditLogRoutes(app);
  // Tahoe / Beatrice: customer-readable security activity log (org-scoped).
  // GET /api/audit/log — surfaced behind Settings → Security activity.
  registerCustomerAuditRoutes(app);
  // Kareem §5 + §7: change-management ledger (deployments) and DR drill
  // ledger (dr_drills). GitHub Actions deploy.yml writes deploys here; the
  // founder records DR drills here after each quarterly run.
  registerAdminComplianceRoutes(app);
  // Quinn (Chief of Alignment) — public transparency endpoints are
  // registered EARLIER (before the '/api' isAuthenticated catch-all) so
  // anonymous visitors reach them; see the block above epicServicesRouter.
  // Quinn + Rafe — "appeal the AI" recourse loop. Customer surface
  // (see a refusal-with-reason + file an appeal) and the founder review
  // surface (uphold/reverse with rationale, close the loop back to the
  // customer). EU AI Act Art. 86.
  registerPaxAppealRoutes(app);
  registerFounderAppealRoutes(app);
  // Rafe — the Recourse Loop: every negative customer signal becomes a drafted,
  // personal, same-hour human reply in one founder queue, edit-and-send,
  // persisted back (auditable). Distinct from /founder/appeals.
  registerFounderRecourseRoutes(app);
  registerOrganizationRoutes(app);
  // Phase 5 §5 — team-readiness endpoints (per-seat pricing, lead-assignment
  // rules, manager dashboard, Slack/Teams webhooks, offer-approval queue).
  registerTeamReadinessRoutes(app);
  registerLeadRoutes(app);
  registerUnderwritingDefaultsRoutes(app);
  registerPropertyRoutes(app);
  registerDealRoutes(app);
  registerFinanceRoutes(app);
  registerDocumentRoutes(app);
  registerCampaignRoutes(app);
  // Pillar 3 — customer-facing /outreach/mail composer + in-flight tracker.
  registerOutreachMailRoutes(app);
  // Pillar 3 Tab 4 — EDDM map endpoints (routes / parcels / queue).
  registerEddmRoutes(app);
  registerAIRoutes(app);
  // Pax inbox drafted-reply (product-call #10) — uses the standard AI
  // router under /api/ai. Mounted after registerAIRoutes so its routes
  // take precedence on the same prefix; isAuthenticated + getOrCreateOrg
  // gate access.
  app.use('/api/ai', isAuthenticated, getOrCreateOrg, aiDraftRouter);
  registerBillingRoutes(app);
  registerSubscriptionRoutes(app);
  // Note Investor vertical (Phase 5 §5) — acquired-notes + payments + amort.
  registerNoteRoutes(app);
  // Deal document store (autonomy gap §8 slice 5) — the customer's own PDFs on
  // a deal, a property or an acquired note. Registered AFTER the deal/property/
  // note route files: every path here has the literal segment `documents` after
  // :objectId, so nothing earlier can swallow it and it swallows nothing.
  registerObjectDocumentRoutes(app);
  // Note Investor vertical (Phase 5 §5) — pre-book diligence pipeline.
  registerNoteAcquisitionRoutes(app);
  registerNoteTapeRoutes(app);
  registerNoteRecordRoutes(app);
  registerNoteWorkoutRoutes(app);
  registerNoteDelinquencyRoutes(app);
  registerNoteOriginationRoutes(app);
  // Note Servicer (Pillar K — Ursa) — owners-of-record, remittances, licenses.
  registerServicerRoutes(app);
  // Tax-Delinquent vertical TD-2 — redemption-clock surface.
  registerTaxCertificateRoutes(app);
  // Tax-Delinquent vertical TD-3 — per-state rules database.
  registerTaxRuleRoutes(app);
  // V-Tax-1 T1 — county watches + triage against the ignorance map.
  registerTaxWatchRoutes(app);
  // V-Tax-1 T2a — sourced, dated, versioned county procedure objects.
  registerTaxProcedureRoutes(app);
  // Tax-Delinquent vertical TD-6 — quiet-title workflow.
  registerQuietTitleRoutes(app);
  // Wholesaler vertical W-1 — per-state assignment-legality rules.
  registerWholesalerRuleRoutes(app);
  // Wholesaler vertical W-2 — EMD inspection-period state machine.
  registerEarnestMoneyRoutes(app);
  // Wholesaler vertical W-3 — double-close primitive (A→B + B→C).
  registerDoubleCloseRoutes(app);
  // Wholesaler vertical W-4 — push-to-buyer-list one-click blast.
  registerBuyerBlastRoutes(app);
  // Wholesaler vertical W-5 — wholesaler dashboard endpoint (real data).
  registerWholesalerDashboardRoutes(app);
  // Wholesaler vertical W-6 — buyer match analytics + freshness.
  registerBuyerAnalyticsRoutes(app);
  // Subdivider vertical SD-2 — parent/child pipeline + rollup metrics.
  registerSubdivisionRoutes(app);
  // Subdivider vertical SD-3 — permit-tracker workflow.
  registerPermitTrackerRoutes(app);
  // Subdivider vertical SD-4 — cost-basis allocation engine.
  registerLotBasisRoutes(app);
  // Subdivider vertical SD-5 — lot-pricing rules editor.
  registerLotPricingRoutes(app);
  // Subdivider vertical SD-6 — county-timeline + carry-cost projector.
  registerCountyTimelineRoutes(app);
  // Subdivider vertical SD-7 — subdivision plans (GeoJSON storage + A/B).
  registerSubdivisionPlanRoutes(app);
  // Subdivision V1 Leg 1 — the buildability screen (append-only runs, migration 0304).
  registerSubdivisionScreenRoutes(app);
  // Subdivision V1 Leg 4 — the decision desk (pursue/pass through the kit; read model).
  registerSubdivisionDecisionRoutes(app);
  // Subdivider vertical SD-8 — CC&R / covenant template library.
  registerCcrTemplateRoutes(app);
  // Fix-and-flip vertical FF-2 — rehab budget builder.
  registerRehabRoutes(app);
  // Fix-and-flip vertical FF-3 — contractor management + 1099-NEC.
  registerContractorRoutes(app);
  // Fix-and-flip vertical FF-4 — ARV calculator (distinct from AVM).
  registerArvRoutes(app);
  // Flip analyzer — assembles the chain the ARV calculator dead-ended in:
  // ATTOM comps → ARV → 70%-rule MAO (was dead code) → draft offer, driven by
  // the org's own underwriting rules.
  registerFlipAnalyzerRoutes(app);
  // Fix-and-flip vertical FF-5 — bid comparison (side-by-side).
  registerBidEstimateRoutes(app);
  // Fix-and-flip vertical FF-6 — construction draws + holding-cost meter.
  registerConstructionDrawRoutes(app);
  // Fix-and-flip vertical FF-7 — rehab photo evidence (before/during/after,
  // defect, lender_draw, tax basis).
  registerRehabPhotoRoutes(app);
  // Drive Mode — POST /api/field-scout/quick-add (one-tap curb capture). The
  // client DriveMode surface (linked from PersonaMapStrip for wholesaler/
  // fix_flipper personas + the today.tsx CTA) calls this; it shipped in
  // W5-10 but registerDriveModeRoutes was never wired, so quick-add 404'd in
  // prod. Caught by the 3E route-manifest orphan test. (Its old 501 photo-
  // stub was dropped — fieldScoutRouter already serves /api/leads/:id/photos.)
  registerDriveModeRoutes(app);
  // Buy-and-hold vertical BH-2 — tenant + lease CRUD.
  registerRentalRoutes(app);
  // Buy-and-hold vertical BH-3 — rent ledger + state late-fee engine.
  registerRentLedgerRoutes(app);
  // Wave 3 (multifamily → core) — property-expense ledger (the operating-cost
  // axis NOI needs). Write paths only; the NOI wiring that reads it is a later
  // stage.
  registerPropertyExpenseRoutes(app);
  // RS-4 (post-may1-resweep): customer-side /account/security surface.
  registerAccountSecurityRoutes(app);
  // FW-DIEGO-1 (push-forward 2026-05-08): founder-letter infrastructure.
  registerFounderLetterRoutes(app);
  // 2026-05-11: public feedback/support form + founder triage inbox.
  // Replaces dead thomas@acreos.io mailto links across landing surfaces.
  registerFeedbackRoutes(app);
  // 2026-05-12 — Rosy River C4 server side: founder agent-queue endpoints.
  // Powers /founder/agent-queue (C4 client UI shipped separately) + the
  // /founder/notifications feed for continuous agent-event visibility.
  registerRosyRiverRoutes(app);
  // 2026-05-12 — Agent-loop prerequisite health check (gh auth, git, db,
  // OpenRouter, seeded rules). Founder hits it post-deploy.
  registerAgentPrereqsRoute(app);
  // 2026-05-13 — Pillar D customer-facing trust surface — registered EARLIER
  // (before Clerk middleware) so the public endpoints don't 401. This call
  // is intentionally left as a no-op safety net.
  // registerPublicTrustRoutes(app);  // moved above clerkMiddleware
  // 2026-05-13 — Pillar D / D9 incident tracking + post-mortem routes.
  registerIncidentRoutes(app);
  // 2026-05-13 — Pillar D / D6 error-budget endpoint.
  registerErrorBudgetRoute(app);
  // Tess #5 — the auth-free worker liveness endpoint is registered in the
  // pre-Clerk health block above (next to registerPublicHealthRoutes): here it
  // sat behind GET /api/health/:service, which answered it (404, later 401).
  // 2026-05-13 — Pillar E / E3 cohort retention endpoint.
  registerCohortRetentionRoutes(app);
  // 2026-05-13 — Pillar E / E4+E9 customer health endpoints.
  registerCustomerHealthRoutes(app);
  // 2026-05-13 — Pillar E / E10 cohort LTV endpoint.
  registerCohortLtvRoutes(app);
  // 2026-05-13 — Pillar F / F2 Pax quality (CSAT + resolution + cost).
  registerPaxQualityRoutes(app);
  // Workstream A (Honesty) — founder-only Pax trace viewer at
  // /api/founder/pax-traces. Read-only audit of every Pax LLM call.
  registerPaxTracesRoutes(app);
  // Workstream A (Honesty) wave 2 — founder-only Pax calibration plot at
  // /api/founder/pax-calibration. Bucketed predicted-vs-realized accept-rate.
  registerPaxCalibrationRoutes(app);
  // Wave 3 Workstream E (distribution telemetry) — founder-only
  // acquisition truth surface at /api/founder/customers. Paid / trial /
  // churned counts + top UTM sources + recent signup names. Companion to
  // the qualitative customers.md tracker at the repo root.
  registerFounderCustomersRoutes(app);
  // Pulse home — /api/founder/pulse. Solene's daily one-line as structured
  // data: SHA, health, commits, Autonomy Horizon, capital, phase, decisions.
  registerFounderPulseRoutes(app);
  // County coverage ledger — /api/founder/coverage. Coverage % of the counties
  // customers actually touch + the demand-ranked discovery queue (crawl order).
  registerFounderCoverageRoutes(app);
  // County Supply Board — /api/founder/county-supply. Ranks all dossiered
  // counties by usability and drives their onboarding (founder-only).
  registerFounderCountySupplyRoutes(app);
  // Paid-data eval harness — /api/founder/paid-data-eval. Runs the persisted
  // free LIS corpus against a paid provider (mock today) and reports field
  // divergence + decision-flip rate so a paid-data trial is bought surgically.
  registerFounderPaidDataEvalRoutes(app);
  // Customer county-coverage request — /api/county-coverage/* — the "request
  // this county" CTA (maps surface) that demand-drives discovery-on-miss.
  registerCountyCoverageRoutes(app);
  registerLandDataRoutes(app);
  // W3 — the founding-member yearly offer and the per-parcel due-diligence
  // report. Both ship with the price unset and refuse until the founder sets
  // it. Mounted after csrfProtection: both carry signed-in POSTs.
  registerAcquisitionOfferRoutes(app);
  // Cost summary — /api/founder/cost-summary. Consolidated cost view for
  // the /founder/cost screen (AI spend + infra + per-org breakdown).
  registerFounderCostRoutes(app);
  // Domain-audit cockpit — /api/founder/audit-findings — the shared
  // continuous-audit substrate's founder "is it green?" read surface +
  // acknowledge/resolve. Founder-only. Company-level (no org scope).
  registerFounderAuditRoutes(app);
  // Founder Life-Cockpit — /api/founder/life-cockpit/* — FOUNDER-SIDE personal
  // ops (taxes, encrypted document vault, income, obligations). Founder-only.
  registerFounderLifeCockpitRoutes(app);
  // FW-MIREILLE-1 (push-forward 2026-05-08): public deal-room view (growth loop).
  registerPublicDealRoomRoute(app);
  // FW-MARISOL-2: ASC 606 recognition + /founder/financials backend.
  registerFounderFinancialsRoutes(app);
  // FW-CAMILA-2/3 + FW-WYNNE-2/3 (180-day batch): NPS + pre-churn ladder
  // + retention policy + power-user dashboard.
  registerLifecycleRoutes(app);
  // Panel-300 G2: API contract layer (OpenAPI export + X-API-Version header).
  registerApiVersionHeader(app);
  registerApiContractRoutes(app);
  // Panel-300 #26: GDPR DSAR endpoint with 24h SLA.
  registerPrivacyDsarRoutes(app);
  registerPaxAuditRoutes(app);
  // Solene (COO) self-audit + capital tracker founder read endpoints.
  registerSoleneAuditRoutes(app);
  // Solene (Phase 7) — morning-pulse founder read endpoints. GET cached
  // snapshot + POST /refresh force re-compute. Backs the Today page's
  // live one-line; cron-fed by the 12:00 UTC + 30m continuous jobs.
  registerMorningPulseRoutes(app);
  // Founder Autopilot — Trust Ledger control plane: GET the ledger + POST a
  // sovereign domain-level override (pause/trust). The reversibility guarantee.
  registerAutopilotRoutes(app);
  // Solene (Phase 2) — chat backend: SSE-streaming /api/founder/solene-chat/*
  // turn runner over OpenRouter with smart routing + prompt cache + tool
  // exec. Registration was missing from Wave 2 (shipped 2026-06-04) so the
  // chat UI POSTed into a 404 for 24 hours — surfaced by the 2026-06-05
  // founder audit, this restores the route mount.
  registerSoleneChatRoutes(app);
  // Founder Money page — summary / envelopes / events. Reads
  // solene_capital_events (the AI cost ledger) + env-configurable infra
  // knobs (FLY_INFRA_MONTHLY_USD, FOUNDER_CASH_ON_HAND_USD, etc) until
  // Lena's Phase 1 capital surface lands. Without this, /founder/money
  // silently 404'd into Phase 0 placeholders.
  registerFounderMoneyRoutes(app);
  registerFounderForecastingRoutes(app);
  registerFounderOwnerOptOutRoutes(app); // W5a — Decisions door: owner requests
  registerGivingRoutes(app); // W5a — Decisions door: giving; Settings: membership panel
  registerTrustCheckRoutes(app); // W5a — Deals: fraud-check signals; Finance: collateral watch
  registerFounderCustomerOutcomeRoutes(app);
  // W3 — creator revenue share, founder-only (Controls door section).
  registerFounderCreatorRoutes(app);
  // Solene (Layer 1 cap #2) — cross-agent claims founder read endpoint.
  registerAgentClaimsRoutes(app);
  // Solene (Layer 1 cap #1) — founder HTTP surface for the dispatch queue:
  // POST /api/founder/dispatches/queue + GET /dispatches + GET /:id + POST /:id/cancel.
  registerDispatchRoutes(app);
  // Solene (COO) proactive page channel — POST /api/internal/solene/page
  // (shared-secret auth) + GET /api/founder/solene-page/recent (founder).
  registerSolenePageRoutes(app);
  // Solene — customer-surface ErrorBoundary trip endpoints:
  // POST /api/client/error-boundary-trip (open, rate-limited per-user-per-route)
  // GET  /api/founder/error-boundary-trips/recent (founder).
  registerErrorBoundaryRoutes(app);
  // Solene — customer-surface ErrorBoundary aggregator endpoints:
  // GET  /api/founder/error-boundary-trips/counts (founder)
  // GET  /api/internal/error-boundary-trips/pulse-segment (open, counts-only).
  registerErrorBoundaryAggregatorRoutes(app);
  // Iris (CTO) continuous p95 baseline — GET /api/founder/iris-perf/recent.
  registerIrisPerfRoutes(app);
  // Soren (CGO) /learn SEO rank tracker — GET /api/founder/soren-seo/recent.
  registerSorenSeoRoutes(app);
  // Beatrice (CRO) regulatory-news feed — GET /api/founder/beatrice-regwatch/recent.
  registerBeatriceRegWatchRoutes(app);
  // External-watch (Layer 1 cap #4) — Anthropic API changelog + npm vuln feed.
  //   GET /api/founder/external-watch/recent
  //   POST /api/founder/external-watch/:id/ack
  registerExternalWatchRoutes(app);
  // L2.6 plan-then-execute proposals (founder review surface).
  //   GET /api/founder/plan-proposals/:id  + POST /:id/approve  + POST /:id/reject
  registerPlanProposalRoutes(app);
  // L6.31 founder-mode bypass — Tom directly invokes any agent with full authority.
  //   POST /api/founder/bypass/dispatch + POST /:id/cancel + GET /recent
  registerFounderBypassRoutes(app);
  // L6.32 real-time founder collab — agents page Tom; Tom answers via the dashboard.
  //   GET /api/founder/asks + GET /:id + POST /:id/answer + POST /:id/supersede
  registerFounderCollabRoutes(app);
  // D2 signup-to-first-value funnel — measure + surface per-org TTFV.
  //   GET /api/founder/onboarding-funnel/summary + /orgs + /orgs/:orgId
  //   POST /api/founder/onboarding-funnel/recompute
  registerOnboardingFunnelRoutes(app);
  // Pax personalization answers — the Settings → Pax personalization card posts here.
  //   POST /api/onboarding/pax-context (capture) + GET (read) + opt-out + DELETE.
  registerPaxContextRoutes(app);
  // Team-improvement detector — GET /api/founder/team-improvement/recent + /pending.
  // Event-driven primary driver per feedback_continuous_improvement_cadence.md.
  registerTeamImprovementRoutes(app);
  // Solene v3 — TEAM-SYSTEM audit (overarching team-as-a-system elite-bar audit).
  //   GET /api/founder/team-system-audit/recent
  //   GET /api/founder/team-system-audit/findings?dimension=...&severity=...
  registerTeamSystemAuditRoutes(app);
  // Panel-300 founder compliance + ops dashboards backend.
  registerFounderComplianceRoutes(app);
  // Buy-and-hold vertical BH-4 — move-in/move-out inspections.
  registerMoveInspectionRoutes(app);
  // Buy-and-hold vertical BH-5 — rent-roll uploader on /parcels/:id.
  registerRentRollImportRoutes(app);
  // Buy-and-hold vertical BH-6 — maintenance ticketing.
  registerMaintenanceTicketRoutes(app);
  // Buy-and-hold vertical BH-7 — investor analytics (NOI/cap/DSCR).
  registerInvestorAnalyticsRoutes(app);
  registerAdminRoutes(app);
  // Coriander §1: Recovery-console endpoints (founder-gated, audit-logged).
  // Mounted alongside other /api/admin routes so the requireClerkMFA
  // middleware above also covers them.
  registerAdminRecoveryRoutes(app);
  // Phase 3 Week 11: GDPR/CCPA DSAR pipeline (public intake + founder ops)
  // and the founder-only sub-processor DPA registry.
  registerDsarRoutes(app);
  // Phase 3 Week 11: Legal-hold mechanism (Saskia/Lazlo/Margolis) — FRCP 37(e)
  // delete-blocker + retention exclusion + founder admin UI backing endpoints.
  registerLegalHoldRoutes(app);
  registerSubProcessorRoutes(app);
  // Phase 3 Week 14: Activation funnel + retention infra (Yuna §8, Konstantin §2)
  registerActivationRoutes(app);
  // Phase 3 Week 12: ML training-snapshot instrumentation (Magnus §1)
  registerMlSnapshotsRoutes(app);
  // Phase 8 Months 11: Wenzeslaus ETL orchestrator + DLQ replay UI
  registerEtlRoutes(app);
  // Phase 4 W21-22: prompt-versioning A/B harness (Nadia-AI §2.A)
  registerPromptVersionsRoutes(app);
  registerCoreAIRoutes(app);
  registerIntegrationRoutes(app);
  registerCRMExtrasRoutes(app);
  registerImportExportRoutes(app);
  registerReferralRoutes(app);
  registerTeamMessagingRoutes(app);
  registerDocSystemRoutes(app);
  registerContractChainRoutes(app);
  registerAnalyticsRoutes(app);
  registerCommunicationRoutes(app);
  await registerVAEngineRoutes(app);
  await registerMiscRoutes(app);
  registerSupportTicketRoutes(app);
  // Public KB browse — Lens 25 #3. Powers /help#kb and /help/article/:slug,
  // plus the "Learn why" deep links from server/utils/errors.ts (docsSlug).
  registerKnowledgeBaseRoutes(app);
  registerMicroFeatureRoutes(app);
  // W5b growth: outreach language, Pax language, A2P 10DLC, reversible
  // imports, offline map packs, first-deal step, customer outcome.
  registerGrowthRoutes(app);
  registerClosingRoutes(app);
  registerPlatformFeatureRoutes(app);
  // registerLeaseRoutes + registerMaintenanceRoutes removed — see import block.

  // Phase 1: Communication features (the inbound-email, SendGrid and SES
  // webhooks register before the /api catch-all — see registerRoutes' top).
  registerInboundEmailRoutes(app);
  // Pillar 9.1 — Founder DLQ inspection + retry/discard endpoints.
  (await import("./routes-founder-dlq")).registerFounderDlqRoutes(app);
  // Tier 3F — data co-op: Map-door county market heat (customer) + quarterly
  // market-report drafts (founder-gated, witnessed-publish — list/preview only).
  (await import("./routes-market-heat")).registerMarketHeatRoutes(app);
  (await import("./routes-founder-market-reports")).registerFounderMarketReportRoutes(app);
  // Eleonora deliverability — Phase 1 §10 / Week 7-8: per-org DKIM/SPF/DMARC
  // identity provisioning, one-click List-Unsubscribe handler, founder
  // deliverability dashboard.
  registerDeliverabilityRoutes(app);

  // Register AI Operations (Router-based)
  registerAIOperationsRoutes(app);

  // Register Autonomous Agent routes
  registerAutonomousAgentRoutes(app);

  // ─── Elite Features (Tax Escrow, E-Signing, DD Engine, Meta Ads, Actum, Syndication, Bookkeeping, VA) ──
  await registerEliteFeatureRoutes(app);

  // ─── Syndication channel model (D7): status, sync-all, channel toggle/sync ──
  registerSyndicationRoutes(app);

  // Enhancement routes (300 elite improvements)
  {
    const { registerEnhancementRoutes } = await import("./routes-enhancements");
    await registerEnhancementRoutes(app);
  }

  // ─── Address Verification ──────────────────────────────────────────
  const { verifyAddress } = await import("./services/addressVerification");
  app.post("/api/addresses/verify", isAuthenticated, async (req: AuthenticatedRequest, res: Response) => {
    try {
      const { address1, address2, city, state, zip } = req.body;
      if (!address1 || !city || !state) {
        return Errors.badRequest(res, "address1, city, and state are required");
      }
      const result = await verifyAddress({ address1, address2, city, state, zip });
      res.json(result);
    } catch (err) {
      Errors.internal(res, err);
    }
  });

  // ─── T7: API Versioning — /api/v1/ passthrough alias ─────────────────────
  // Allows clients to pin to /api/v1/* without breaking existing /api/* routes.
  // When a breaking v2 is needed, add a separate versioned router here.
  app.use("/api/v1/{*splat}", (req, res) => {
    const newPath = req.originalUrl.replace("/api/v1/", "/api/");
    res.redirect(307, newPath);
  });

  // The inline /api/tasks CRUD surface (GET list, dashboard-summary, GET/:id,
  // POST, PUT/:id, DELETE/:id, POST/:id/complete, POST/process-recurring) was
  // DEFINED HERE and is DELETED (2026-08-27): registerCRMExtrasRoutes(app) runs
  // earlier in this function and registers the same eight paths, so Express
  // never reached these — production has been serving routes-crm-extras.ts the
  // whole time (lint:route-shadowing found all eight). dashboard-summary, the
  // one block with no live twin, moved to routes-crm-extras.ts above /:id,
  // where the ordering actually takes effect. Do not re-add task routes here.

  // ============================================
  // FEEDBACK SUBMISSIONS — MOVED, not deleted (2026-08-27)
  // ============================================
  // POST /api/feedback was DEFINED HERE and never ran: registerFeedbackRoutes
  // (routes-feedback.ts) registers the same path earlier. Its contract was the
  // one the in-app feedback button actually sends (bug/feature_request/
  // confusion/other + allowFollowUp + signed-in identity + referer pageUrl),
  // so every press of that button 400'd against the live handler's narrower
  // enum. The contract and the founder email notification were MERGED into the
  // live handler in routes-feedback.ts, which stays deliberately public and
  // IP-rate-limited. Do not re-add a second /api/feedback.

  // Hand the fully-mounted app to the OpenAPI reflector so the
  // generated spec covers every route registered above.
  registerApiDocsApp(app);

  return httpServer;
}
