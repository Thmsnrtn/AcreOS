/**
 * founder-intelligence — extracted from the shared/schema.ts monolith on 2026-12-17
 * (DEFECT-0048, batch 3) and re-exported through that barrel, so every
 * `import { … } from "@shared/schema"` is unchanged. Theme: founder intelligence, platform telemetry and founder-controlled settings.
 * Sections, verbatim:
 *   - FEATURE REQUESTS
 *   - FOUNDER ALERTS & SYSTEM NOTIFICATIONS
 *   - PAX OBSERVATIONS (Proactive Detection)
 *   - FOUNDER AUTOPILOT — per-domain earned-autonomy (the Trust Ledger)
 *   - PASSIVE COMMAND CENTER — FOUNDER INTELLIGENCE
 *   - PLATFORM FEATURE FLAGS (Founder-controlled feature visibility)
 *   - PRICING CONFIG (Founder-controlled pricing + promotions)
 *   - AUTONOMOUS OBSERVATORY
 *   - SELF-EVOLUTION ENGINE TABLES
 *   - BETA ANALYTICS TABLES
 *   - FOUNDER BRIEFS TABLE (for agent digest/reports)
 *   - PROCESSED FEEDBACK TABLE (for AI categorization)
 *   - PLATFORM COMPLETION TABLES
 *   - PLATFORM ISSUES (Atlas CTO issue tracking)
 *   - CONTENT DRAFTS (Beacon marketing drafts)
 *   - ADJACENT VERTICALS WAITLIST
 *   - FEEDBACK SUBMISSIONS
 *   - INTEGRATION STATUS (Founder Dashboard)
 *
 * Monolith tables are imported from "../schema" and used only lazily
 * (inside references(() => …) or a table's index callback); the barrel's
 * `export *` is hoisted, so this module evaluates before the monolith's body
 * and must never read one eagerly. Nothing in the monolith reads this
 * module's tables eagerly either.
 */
import { boolean, doublePrecision, index, integer, jsonb, numeric, pgTable, primaryKey, real, serial, text, timestamp, uniqueIndex, varchar } from "drizzle-orm/pg-core";
import { createInsertSchema } from "../db/createInsertSchema";
import { z } from "zod";
import { agentBudgetEnvelopes, agentPromptEvolutions, agentSpawnProposals, boardDecisions, boardMeetings, boardVotes, constitutionalPrinciples, contractTemplates, deals, financialApprovals, leads, legalActions, metaLearningInsights, organizations, regulatoryFilingCalendar, spendAnomalies, strategicPlans, supportTickets } from "../schema";

// ============================================
// FEATURE REQUESTS
// ============================================

export const featureRequests = pgTable("feature_requests", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  userId: text("user_id").notNull(),
  title: text("title").notNull(),
  description: text("description").notNull(),
  category: text("category").notNull(), // enhancement, new_feature, integration, ux
  priority: text("priority").default("medium"), // low, medium, high
  status: text("status").default("submitted"), // submitted, under_review, planned, in_progress, completed, declined
  founderNotes: text("founder_notes"), // Internal notes from founder
  upvotes: integer("upvotes").default(0),
  aiTriage: jsonb("ai_triage").$type<{
    estimatedRevImpactCents: number;
    priorityScore: number;
    duplicateOfId: number | null;
    analysisReason: string;
    autoDisposed: boolean;
  }>(),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertFeatureRequestSchema = createInsertSchema(featureRequests).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  status: true,
  founderNotes: true,
  upvotes: true,
});
export type InsertFeatureRequest = z.infer<typeof insertFeatureRequestSchema>;
export type FeatureRequest = typeof featureRequests.$inferSelect;

// ============================================
// FOUNDER ALERTS & SYSTEM NOTIFICATIONS
// ============================================

export const systemAlerts = pgTable("system_alerts", {
  id: serial("id").primaryKey(),
  
  // Alert classification (type is the legacy column, alertType is the newer one)
  type: varchar("type", { length: 255 }).notNull(),
  alertType: text("alert_type"), // revenue_at_risk, high_churn, system_error, escalation, milestone
  severity: text("severity").notNull().default("info"), // info, warning, critical
  
  // Content
  title: text("title").notNull(),
  message: text("message").notNull(),
  
  // Context
  organizationId: integer("organization_id").references(() => organizations.id),
  relatedEntityType: text("related_entity_type"), // organization, support_case, subscription, etc.
  relatedEntityId: integer("related_entity_id"),
  
  // Status
  status: text("status").notNull().default("new"), // new, acknowledged, resolved, dismissed
  acknowledgedAt: timestamp("acknowledged_at"),
  resolvedAt: timestamp("resolved_at"),
  
  // Auto-resolution
  autoResolvable: boolean("auto_resolvable").default(false),
  autoResolveAction: text("auto_resolve_action"),
  
  // Metadata
  metadata: jsonb("metadata").$type<Record<string, any>>(),
  
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertSystemAlertSchema = createInsertSchema(systemAlerts).omit({ id: true, createdAt: true });
export type InsertSystemAlert = z.infer<typeof insertSystemAlertSchema>;
export type SystemAlert = typeof systemAlerts.$inferSelect;

// ============================================
// PAX OBSERVATIONS (Proactive Detection)
// ============================================

// Pax proactive observation types
export const PAX_OBSERVATION_TYPES = [
  'anomaly',           // Unusual patterns detected
  'performance',       // Performance degradation
  'error_pattern',     // Repeated errors
  'usage_spike',       // Unusual usage patterns
  'quota_warning',     // Approaching quota limits
  'data_issue',        // Data integrity issues
  'activity_drop',     // Sudden drop in user activity
  'service_health',    // External service issues
  'opportunity',       // Positive opportunity detected
  'optimization',      // Optimization suggestion
] as const;

export type PaxObservationType = typeof PAX_OBSERVATION_TYPES[number];

// Notification level options for organizations
export const PROACTIVE_NOTIFICATION_LEVELS = ['minimal', 'balanced', 'proactive', 'off'] as const;
export type ProactiveNotificationLevel = typeof PROACTIVE_NOTIFICATION_LEVELS[number];

// Pax observations table - graceful proactive detection
export const paxObservations = pgTable("pax_observations", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  userId: text("user_id"), // Nullable - may be org-wide observation

  // Classification
  type: text("type").notNull(), // anomaly, performance, error_pattern, usage_spike, etc.
  confidenceScore: integer("confidence_score").notNull(), // 0-100
  severity: text("severity").notNull().default("info"), // info, low, medium, high

  // Content - using soft language framing
  title: text("title").notNull(), // e.g., "Quick tip", "Something to check", "Heads up"
  description: text("description").notNull(),
  metadata: jsonb("metadata").$type<{
    // Context about the observation
    source?: string;
    relatedEntityType?: string;
    relatedEntityId?: number;
    suggestedAction?: string;
    dataPoints?: Record<string, any>;
    batchKey?: string; // For grouping similar observations
    previousOccurrences?: number;
  }>(),

  // Status tracking
  status: text("status").notNull().default("detected"), // detected, acknowledged, dismissed, escalated, auto_resolved

  // Timestamps
  detectedAt: timestamp("detected_at").defaultNow(),
  acknowledgedAt: timestamp("acknowledged_at"),
  escalatedAt: timestamp("escalated_at"),
  resolvedAt: timestamp("resolved_at"),

  // Notification tracking
  notificationSent: boolean("notification_sent").default(false),
  notificationType: text("notification_type").default("none"), // none, passive, active

  // Auto-resolution tracking
  autoResolveAttempted: boolean("auto_resolve_attempted").default(false),
  autoResolveSuccess: boolean("auto_resolve_success").default(false),
  autoResolveDetails: text("auto_resolve_details"),

  // Lens 46 — customer-facing trust loop. When a customer sees "Pax noticed X,"
  // they should be able to expand into WHY: the model's stated reason, the
  // inputs it weighed, alternatives it ruled out, and which model produced
  // the call. Description is the headline; these power the "Why Pax did this"
  // explainer card.
  reasoning: text("reasoning"),
  inputs: jsonb("inputs").$type<Record<string, unknown>>(),
  alternativesConsidered: jsonb("alternatives_considered").$type<
    Array<{ action: string; rejectedBecause: string }>
  >(),
  modelUsed: text("model_used"),

  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("pax_obs_org_idx").on(table.organizationId),
  index("pax_obs_status_idx").on(table.status),
  index("pax_obs_type_idx").on(table.type),
  index("pax_obs_detected_at_idx").on(table.detectedAt),
]);

export const insertPaxObservationSchema = createInsertSchema(paxObservations).omit({ 
  id: true, 
  createdAt: true, 
  updatedAt: true,
  detectedAt: true 
});
export type InsertPaxObservation = z.infer<typeof insertPaxObservationSchema>;
export type PaxObservation = typeof paxObservations.$inferSelect;

// ============================================================================
// FOUNDER AUTOPILOT — per-domain earned-autonomy (the Trust Ledger)
// ============================================================================
// One row per founder-ops domain (growth/support/deploy/ops/finance). Tracks
// the domain's autonomy level + clean-cycle progress toward promotion. Global
// (not org-scoped) — this is AcreOS-the-company governing its OWN operations.
export const domainAutonomyLevels = pgTable("domain_autonomy_levels", {
  id: serial("id").primaryKey(),
  domain: text("domain").notNull().unique(), // growth | support | deploy | ops | finance
  level: text("level").notNull().default("observe"), // observe | draft | execute_gated | autonomous_gated
  cleanCycleCount: integer("clean_cycle_count").notNull().default(0),
  lastPromotedAt: timestamp("last_promoted_at"),
  lastDemotedAt: timestamp("last_demoted_at"),
  lastDemotionReason: text("last_demotion_reason"),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Founder Autopilot — standing orders + intents ("Your Voice"). Durable
// natural-language policy the founder issues; the autopilot honors active
// orders in every outward action. Global (founder-level).
export const autopilotStandingOrders = pgTable("autopilot_standing_orders", {
  id: serial("id").primaryKey(),
  kind: text("kind").notNull().default("standing_order"), // standing_order | intent
  body: text("body").notNull(),
  active: boolean("active").notNull().default(true),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});
export type AutopilotStandingOrder = typeof autopilotStandingOrders.$inferSelect;

// Founder Autopilot — the Experience Log (procedural memory for the learning
// loop). One row per autopilot action; real signals accrete as they land (each
// field null until its signal genuinely arrives — never fabricated). Global.
export const autopilotExperiences = pgTable("autopilot_experiences", {
  id: serial("id").primaryKey(),
  moveKind: text("move_kind").notNull(),
  domain: text("domain").notNull(),
  playId: text("play_id"), // null for moves without a play (e.g. optimize)
  outcome: text("outcome").notNull(), // acted | escalated | suppressed
  dispatchId: integer("dispatch_id"),
  askId: integer("ask_id"),
  // Real signals — null until they land.
  dispatchSuccess: boolean("dispatch_success"),
  evalScore: numeric("eval_score"),
  founderVerdict: text("founder_verdict"), // approved | declined
  resolution: text("resolution"), // resolved | reopened
  satisfaction: integer("satisfaction"), // 1-5
  // Real downstream CONSEQUENCE signals (kernel-elevation T0.1) — set by a
  // webhook when a witnessed action's effect lands in the world, matched to this
  // row via target_ref. Null until/unless a concrete consequence is observed.
  deliveryBounced: boolean("delivery_bounced"), // an outward send hard-bounced/complained
  paymentRecovered: boolean("payment_recovered"), // a dunning action → the invoice then paid
  // The concrete business object this action targeted (e.g. "invoice:in_123",
  // "email:x@y.com"), set at witnessed execution when a hand knows its target —
  // the join key a downstream webhook uses to credit the consequence. Null when
  // no clean 1:1 target exists (→ honest abstention; no consequence attributed).
  targetRef: text("target_ref"),
  // Accountable scope (kernel-elevation T3 / #11) — "platform" (AcreOS operating
  // itself) today; an "org:N" once the kernel runs foreign tenants. Recorded NOW
  // (defaulted 'platform') because it's ruinous to retrofit onto a populated
  // learning ledger — you can't backfill which tenant a historical row belonged
  // to. Reads stay platform-wide until a second tenant exists; the column is the
  // cheap insurance that the cross-tenant split is a pure migration later.
  scope: text("scope").default("platform"),
  costUsd: numeric("cost_usd", { precision: 10, scale: 2 }),
  // Calibrated foresight: the success probability the system PREDICTED for this
  // action at act-time. Compared against the realized outcome to measure the
  // system's own calibration (Brier score). Null when no forecast was made.
  predictedSuccess: numeric("predicted_success"),
  // Glass-box: the full reasoning trace (senses → options → forecast → gate →
  // outcome + a plain-language narrative). Lets the founder reconstruct WHY.
  reasoningTrace: jsonb("reasoning_trace"),
  createdAt: timestamp("created_at").defaultNow(),
  resolvedAt: timestamp("resolved_at"),
}, (t) => ({
  playIdx: index("autopilot_experiences_play_idx").on(t.playId),
  dispatchIdx: index("autopilot_experiences_dispatch_idx").on(t.dispatchId),
  askIdx: index("autopilot_experiences_ask_idx").on(t.askId),
  targetRefIdx: index("autopilot_experiences_target_ref_idx").on(t.targetRef),
}));
export type AutopilotExperience = typeof autopilotExperiences.$inferSelect;

// autopilot_worldmodel_snapshots (kernel-elevation T1.3 / #10) — per-cycle
// snapshot of the causal world-model's edge confidences, so the model's
// confidence TRAJECTORY (the heart of THE BET) is observable + diffable, not an
// in-memory value discarded each tick. "self-improving" becomes a fact you can
// chart, with each edge badged measured (refined from real consequence) vs prior.
export const autopilotWorldmodelSnapshots = pgTable("autopilot_worldmodel_snapshots", {
  id: serial("id").primaryKey(),
  capturedAt: timestamp("captured_at").defaultNow(),
  modelVersion: integer("model_version").notNull(),
  edges: jsonb("edges").notNull(), // [{ from, to, confidence, measured }]
  measuredEdgeCount: integer("measured_edge_count").notNull(),
  edgeCount: integer("edge_count").notNull(),
}, (t) => [
  index("autopilot_worldmodel_snapshots_at_idx").on(t.capturedAt),
]);
export type AutopilotWorldmodelSnapshot = typeof autopilotWorldmodelSnapshots.$inferSelect;

// Founder Autopilot — policy-induction proposals. When the system spots a
// durable pattern (a play it keeps declining, or one it keeps approving) it
// proposes codifying it. One row per (kind, play) — proposed at most once,
// respecting the founder's answer. Global.
export const autopilotPolicyProposals = pgTable("autopilot_policy_proposals", {
  id: serial("id").primaryKey(),
  kind: text("kind").notNull(), // stop_play | trust_play | ramp_budget
  playId: text("play_id").notNull(),
  domain: text("domain").notNull(),
  reason: text("reason").notNull(),
  status: text("status").notNull().default("open"), // open | approved | declined
  askId: integer("ask_id"),
  // ramp_budget only: the proposed new monthly cap (USD) applied on approval.
  targetValueUsd: doublePrecision("target_value_usd"),
  createdAt: timestamp("created_at").defaultNow(),
  resolvedAt: timestamp("resolved_at"),
}, (t) => ({
  playKindIdx: index("autopilot_policy_proposals_play_kind_idx").on(t.playId, t.kind),
  askIdx: index("autopilot_policy_proposals_ask_idx").on(t.askId),
}));
export type AutopilotPolicyProposal = typeof autopilotPolicyProposals.$inferSelect;

// ============================================
// PASSIVE COMMAND CENTER — FOUNDER INTELLIGENCE
// ============================================

// Decisions Inbox — pre-analyzed items requiring human judgment
export const decisionsInboxItems = pgTable("decisions_inbox_items", {
  id: serial("id").primaryKey(),
  itemType: text("item_type").notNull(), // support_escalation | critical_alert | feature_request_flagged | churn_risk_intervention | dunning_recovery | deferred_interrupt (Jarvis 2.2 arbiter deferral row) | outcome_check_in (Horizon A1 outcome-ledger founder check-in card) | letter_reply_confirm (Horizon A3 letter-reply shown-back parse awaiting the founder's witnessed confirmation)
  riskLevel: text("risk_level").notNull().default("medium"), // low | medium | high | critical
  urgencyScore: integer("urgency_score").notNull().default(50), // 0-100
  estimatedImpactCents: integer("estimated_impact_cents"),
  sophieAnalysis: text("sophie_analysis").notNull(),
  sophieConfidenceScore: integer("sophie_confidence_score"),
  recommendedAction: text("recommended_action").notNull(),
  recommendedActionLabel: text("recommended_action_label").notNull(),
  actionPayload: jsonb("action_payload").$type<Record<string, any>>(),
  sourceTicketId: integer("source_ticket_id").references(() => supportTickets.id),
  sourceAlertId: integer("source_alert_id").references(() => systemAlerts.id),
  sourceFeatureRequestId: integer("source_feature_request_id").references(() => featureRequests.id),
  organizationId: integer("organization_id").references(() => organizations.id),
  status: text("status").notNull().default("pending"), // pending | approved | rejected | deferred | auto_resolved | suppressed (Class C — interrupt-arbiter audit record, never surfaced)
  deferredUntil: timestamp("deferred_until"),
  resolvedAt: timestamp("resolved_at"),
  resolvedBy: text("resolved_by"),
  founderOverrideAction: text("founder_override_action"),
  contextBundle: jsonb("context_bundle").$type<Record<string, any>>(),
  ownerAgentCodename: text("owner_agent_codename"), // company agent that owns this decision
  // Horizon A1 outcome ledger — the PREDICTION made at creation (what will
  // be true if this was the right call + when to check). Items carrying a
  // checkInDate are scored by server/services/outcomeLedger.ts at 30/90
  // days; legacy items without one keep the 3-7-day heuristic grader.
  expectedOutcome: text("expected_outcome"),
  checkInDate: timestamp("check_in_date"),
  actualOutcome: text("actual_outcome"),
  outcomeScore: integer("outcome_score"), // -2 to +2
  outcomeRecordedAt: timestamp("outcome_recorded_at"),
  founderModification: text("founder_modification"),
  // Lens 46 — pointer to the agent_action_log row that resolved this item,
  // so the /audit-log/explain endpoint can hop a single join from inbox →
  // action → llm_traces → observations.
  resolvedByActionLogId: integer("resolved_by_action_log_id"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("decisions_inbox_status_idx").on(table.status),
  index("decisions_inbox_urgency_idx").on(table.urgencyScore),
  index("decisions_inbox_org_idx").on(table.organizationId),
  index("decisions_inbox_resolved_action_idx").on(table.resolvedByActionLogId),
]);

export const insertDecisionsInboxItemSchema = createInsertSchema(decisionsInboxItems).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertDecisionsInboxItem = z.infer<typeof insertDecisionsInboxItemSchema>;
export type DecisionsInboxItem = typeof decisionsInboxItems.$inferSelect;

// Churn Risk Scores — per-org composite risk scoring
export const churnRiskScores = pgTable("churn_risk_scores", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  riskScore: integer("risk_score").notNull(), // 0-100
  riskBand: text("risk_band").notNull(), // green | yellow | red | critical
  loginFrequencyScore: integer("login_frequency_score"),    // 0-25
  featureUsageScore: integer("feature_usage_score"),        // 0-25
  supportTicketScore: integer("support_ticket_score"),      // 0-20
  dunningStateScore: integer("dunning_state_score"),        // 0-20
  engagementTrendScore: integer("engagement_trend_score"),  // 0-10
  daysSinceLastActive: integer("days_since_last_active"),
  loginsLast14d: integer("logins_last_14d"),
  ticketsLast30d: integer("tickets_last_30d"),
  dunningStage: text("dunning_stage"),
  featureUsageTrend: text("feature_usage_trend"), // increasing | stable | declining
  lastInterventionAt: timestamp("last_intervention_at"),
  lastInterventionType: text("last_intervention_type"),
  interventionCount: integer("intervention_count").default(0),
  nextInterventionAt: timestamp("next_intervention_at"),
  nextInterventionType: text("next_intervention_type"),
  scoredAt: timestamp("scored_at").defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("churn_risk_org_idx").on(table.organizationId),
  index("churn_risk_band_idx").on(table.riskBand),
  index("churn_risk_score_idx").on(table.riskScore),
]);

export const insertChurnRiskScoreSchema = createInsertSchema(churnRiskScores).omit({ id: true, createdAt: true });
export type InsertChurnRiskScore = z.infer<typeof insertChurnRiskScoreSchema>;
export type ChurnRiskScore = typeof churnRiskScores.$inferSelect;

// NPS Responses — Net Promoter Score feedback collection
export const npsResponses = pgTable("nps_responses", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  userId: text("user_id").notNull(),
  score: integer("score").notNull(), // 0-10
  feedback: text("feedback"), // Optional free-text
  trigger: text("trigger").notNull(), // "day_14", "churn", "upgrade", "quarterly"
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertNpsResponseSchema = createInsertSchema(npsResponses).omit({ id: true, createdAt: true });
export type InsertNpsResponse = z.infer<typeof insertNpsResponseSchema>;
export type NpsResponse = typeof npsResponses.$inferSelect;

// Tahoe E3 / Rafe — NPS prompt queue.
// A daily scheduler (server/jobs/runScheduledJobs.ts → startNpsPromptSchedulerJob)
// inserts one row per (org, primary_user) when the cohort gate passes:
//   - org age >= 21 days since signup
//   - no NPS response in the last 90 days
//   - no pending queue row already
// On next login, /api/nps/pending reads this queue first. When the user
// submits or dismisses, the row is marked consumed. The dialog hook in
// AppContent stays unchanged — only the source of truth shifts from
// "trigger inferred from org.createdAt" to "trigger flagged by the
// scheduler."
export const npsPromptQueue = pgTable("nps_prompt_queue", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  userId: text("user_id").notNull(),
  trigger: text("trigger").notNull(), // scheduled_21d | scheduled_quarterly | manual
  scheduledFor: timestamp("scheduled_for").notNull(),
  status: text("status").notNull().default("pending"), // pending | shown | submitted | dismissed
  shownAt: timestamp("shown_at"),
  consumedAt: timestamp("consumed_at"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  // Leading-org composite per the L3 shard-readiness lint
  // (scripts/check-org-leading-index.mjs). org_id leads + status +
  // scheduledFor covers the hot read path on login.
  index("nps_prompt_queue_org_status_scheduled_idx").on(table.organizationId, table.status, table.scheduledFor),
  index("nps_prompt_queue_user_status_idx").on(table.userId, table.status),
]);

export const insertNpsPromptQueueSchema = createInsertSchema(npsPromptQueue).omit({ id: true, createdAt: true });
export type InsertNpsPromptQueue = z.infer<typeof insertNpsPromptQueueSchema>;
export type NpsPromptQueue = typeof npsPromptQueue.$inferSelect;

// Job Health Logs — execution records for all background jobs
export const jobHealthLogs = pgTable("job_health_logs", {
  id: serial("id").primaryKey(),
  jobName: text("job_name").notNull(),
  runStartedAt: timestamp("run_started_at").notNull(),
  runCompletedAt: timestamp("run_completed_at"),
  durationMs: integer("duration_ms"),
  status: text("status").notNull(), // success | failed | timeout | skipped_lock
  errorMessage: text("error_message"),
  runMetrics: jsonb("run_metrics").$type<Record<string, any>>(),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("job_health_job_name_idx").on(table.jobName),
  index("job_health_status_idx").on(table.status),
  index("job_health_started_idx").on(table.runStartedAt),
]);

export const insertJobHealthLogSchema = createInsertSchema(jobHealthLogs).omit({ id: true, createdAt: true });
export type InsertJobHealthLog = z.infer<typeof insertJobHealthLogSchema>;
export type JobHealthLog = typeof jobHealthLogs.$inferSelect;

// ── Worker heartbeat (Tess #5) ───────────────────────────────────────────────
// The worker process runs every scheduled job AND originates every alert
// (autonomousHealthMonitor, dataSourceProbe, the burn-rate monitor). If the
// worker dies we lose background processing *and* the ability to tell anyone we
// lost it — "the watchman watches everyone but no one watches the watchman."
//
// This single-row table is the watchman's pulse: server/worker.ts bumps
// updatedAt on every outbox poll loop. An *external* eye (the Cloudflare probe,
// or any uptime monitor) reads GET /api/health/worker-heartbeat — an auth-free
// endpoint like /api/healthz — and pages if the heartbeat is stale. That is the
// only correct topology: the thing that detects "alerting is down" lives OUTSIDE
// alerting. Single row, pinned to id=1 (an UPSERT keeps it singleton).
export const workerHeartbeat = pgTable("worker_heartbeat", {
  id: integer("id").primaryKey().default(1),
  // Stable identifier of the worker process that last wrote the pulse — useful
  // when debugging which machine is (or isn't) alive.
  instanceId: text("instance_id"),
  // Build SHA the live worker is running, so a stale heartbeat after a deploy is
  // attributable to a specific release.
  gitSha: text("git_sha"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const insertWorkerHeartbeatSchema = createInsertSchema(workerHeartbeat).omit({ updatedAt: true });
export type InsertWorkerHeartbeat = z.infer<typeof insertWorkerHeartbeatSchema>;
export type WorkerHeartbeat = typeof workerHeartbeat.$inferSelect;

// Uptime samples — append-only liveness pulse (the HISTORY the single-row
// worker_heartbeat can't keep). The worker writes one row ~per minute as it
// polls; GAPS between consecutive samples are provable downtime (the worker
// wasn't running to write them). The real uptime % is derived from these gaps,
// replacing the old hard-stubbed constant. `source` distinguishes the internal
// worker pulse from an optional external probe. Pruned to ~31 days. Global.
export const uptimeSamples = pgTable("uptime_samples", {
  id: serial("id").primaryKey(),
  at: timestamp("at").notNull().defaultNow(),
  source: text("source").notNull().default("worker"), // worker | external
}, (t) => ({
  atIdx: index("uptime_samples_at_idx").on(t.at),
}));
export type UptimeSample = typeof uptimeSamples.$inferSelect;

// Founder Autopilot — runtime settings (the master switches, DB-backed so the
// founder flips them from the Control Center instead of a Fly secret). Singleton
// row (id=1). The runtime reads these with env as the fallback default, so the
// system stays safe-off until a real row says otherwise. Global.
export const autopilotSettings = pgTable("autopilot_settings", {
  id: integer("id").primaryKey().default(1),
  dispatchEnabled: boolean("dispatch_enabled"), // null → fall back to env
  publishEnabled: boolean("publish_enabled"), // null → fall back to env
  // DB-backed monthly growth-budget cap an approved ramp writes. null → the
  // env/charter default governs. Clamped to a hard ceiling at read-time.
  growthBudgetOverrideUsd: doublePrecision("growth_budget_override_usd"),
  // Master switch for the autonomous daily Operator cadence. null → env fallback (OFF).
  cognitionEnabled: boolean("cognition_enabled"),
  // Master switch for the immune system's motor half (gated self-patch PRs).
  // null → env SELF_PATCH_ENABLED fallback (OFF). Flipping it is a Control
  // Center tap, not a Fly secret + redeploy.
  selfPatchEnabled: boolean("self_patch_enabled"),
  // Stage 2 (migration 0263) — founder pause controls the tick and the hands
  // obey MECHANICALLY (not instruction-level like standing orders):
  //   paused_domains: domains whose moves are suppressed and whose queued
  //     dispatches were cancelled ("pause growth"). null/[] → none paused.
  //   ads_enabled: the ad-spend switch. false → run_ad_campaign refuses and
  //     pending ad actions are rejected ("stop spending money on ads"). null →
  //     not set (ads are still bounded by the hand's own ceiling + a tap).
  pausedDomains: jsonb("paused_domains").$type<string[]>(),
  adsEnabled: boolean("ads_enabled"),
  // What a panic stop switched off, recorded AT the stop so a resume can put
  // it back as ONE founder confirm (S10). null → nothing recorded to restore.
  preStopSnapshot: jsonb("pre_stop_snapshot").$type<{
    at: string;
    by: string;
    switches: { dispatchEnabled: boolean; publishEnabled: boolean; cognitionEnabled: boolean };
    levels: Record<string, string>;
  }>(),
  updatedAt: timestamp("updated_at").defaultNow(),
  updatedBy: text("updated_by"),
});
export type AutopilotSettings = typeof autopilotSettings.$inferSelect;

// Growth targets — the queue of WHICH county to write the next owned-content
// guide for. Seeded from the founder's buy-box counties at ignition, later
// demand-ranked from real parcel-check volume. The daily grow loop drains the
// highest-priority pending target. Global (one shared SEO surface). Migration 0181.
export const growthTargets = pgTable("growth_targets", {
  id: serial("id").primaryKey(),
  state: text("state").notNull(),
  countySlug: text("county_slug").notNull(),
  countyLabel: text("county_label").notNull(),
  source: text("source").notNull().default("seed"), // seed | demand
  demandScore: doublePrecision("demand_score").notNull().default(0),
  status: text("status").notNull().default("pending"), // pending | dispatched
  dispatchedAt: timestamp("dispatched_at"),
  lastDispatchId: integer("last_dispatch_id"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({
  stateCountyIdx: uniqueIndex("growth_targets_state_county_idx").on(t.state, t.countySlug),
  statusScoreIdx: index("growth_targets_status_score_idx").on(t.status, t.demandScore),
}));
export type GrowthTarget = typeof growthTargets.$inferSelect;

// Founder Autopilot — published marketing artifacts. The stable id every
// attribution keys against (replaces the in-memory content-brief map). One row
// per artifact the autopilot publishes to a public owned surface. Global.
export const marketingArtifacts = pgTable("marketing_artifacts", {
  id: serial("id").primaryKey(),
  dispatchId: integer("dispatch_id"),
  playId: text("play_id"),
  slug: text("slug").notNull(),
  surface: text("surface").notNull().default("field_note"),
  county: text("county"),
  state: text("state"),
  publishedAt: timestamp("published_at"),
  unpublishedAt: timestamp("unpublished_at"),
  viewCount: integer("view_count").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({
  slugIdx: index("marketing_artifacts_slug_idx").on(t.slug),
  dispatchIdx: index("marketing_artifacts_dispatch_idx").on(t.dispatchId),
}));
export type MarketingArtifact = typeof marketingArtifacts.$inferSelect;

// Founder Autopilot — the attribution ledger. A signup attributed (off the
// witnessed marketing_touch chain, never the racy UTM user blob) to a published
// artifact. A LOWER BOUND — absence of a row is absent evidence, never a
// "failure" vote. Founder-dashboard only; never fed to the learning loop in T0.
export const autopilotConversions = pgTable("autopilot_conversions", {
  id: serial("id").primaryKey(),
  artifactId: integer("artifact_id"),
  playId: text("play_id"),
  anonId: text("anon_id"),
  organizationId: integer("organization_id"),
  event: text("event").notNull(), // view | signup | first_value | paid
  attributedAt: timestamp("attributed_at").defaultNow(),
}, (t) => ({
  artifactIdx: index("autopilot_conversions_artifact_idx").on(t.artifactId),
  dedupIdx: uniqueIndex("autopilot_conversions_dedup_uq").on(t.artifactId, t.anonId, t.event),
  orgIdx: index("autopilot_conversions_org_event_idx").on(t.organizationId, t.event),
}));
export type AutopilotConversion = typeof autopilotConversions.$inferSelect;

// ── Autopilot outward perception bus (Hands roadmap P0.2) ───────────────────
// Append-only ledger of senses derived from the OUTSIDE world — the webhooks
// that already land (SendGrid deliverability, Stripe revenue/churn, inbound
// SMS opt-outs) become rows here so the brain (decide.ts) can perceive the
// market it acts on, not just AcreOS's own DB. Each row is one observation:
//   • kind  — the sense channel, e.g. "email_complaint" | "revenue_delta" |
//             "dunning_pressure" | "sms_opt_out" | "churn_signal".
//   • value — a numeric magnitude (count, cents, rate) for that observation.
//   • detail— optional structured context (never PII-bearing credential values).
// Reads aggregate the latest rows per kind within a window (perception.ts);
// writes are best-effort and MUST never break the webhook that emits them.
export const autopilotSenses = pgTable("autopilot_senses", {
  id: serial("id").primaryKey(),
  kind: text("kind").notNull(),
  value: doublePrecision("value").notNull().default(0),
  detail: jsonb("detail"),
  observedAt: timestamp("observed_at").defaultNow(),
}, (t) => ({
  kindObservedIdx: index("autopilot_senses_kind_observed_idx").on(t.kind, t.observedAt),
}));
export type AutopilotSense = typeof autopilotSenses.$inferSelect;

// ── Autopilot objectives (Hands roadmap P5) ─────────────────────────────────
// Structured goals the brain plans toward — the difference between "do sensible
// things" and "move THESE numbers." The founder declares targets in Your Voice;
// the planner weights moves by expected objective movement; the daily letter
// reports progress. `current` is refreshed from real senses (never invented).
//   • key     — stable machine id, e.g. "activated_orgs" | "trial_to_paid_rate".
//   • unit    — count | cents | rate | minutes (how to render + compare).
//   • owningDomain — which autopilot domain is accountable for moving it.
export const autopilotObjectives = pgTable("autopilot_objectives", {
  id: serial("id").primaryKey(),
  key: text("key").notNull(),
  label: text("label").notNull(),
  target: doublePrecision("target").notNull(),
  current: doublePrecision("current").notNull().default(0),
  unit: text("unit").notNull().default("count"),
  owningDomain: text("owning_domain"),
  deadline: timestamp("deadline"),
  active: boolean("active").notNull().default(true),
  createdBy: text("created_by"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (t) => ({
  keyIdx: uniqueIndex("autopilot_objectives_key_uq").on(t.key),
}));
export type AutopilotObjective = typeof autopilotObjectives.$inferSelect;

// ── Autopilot founder-scoped pending actions (Elite Vision H1 — execution seam) ─
// The witnessed-send surface for AUTOPILOT actions. When a dispatched agent
// drafts a customer-facing action (send_email, apply_refund, …) and calls the
// hand, the executor FREEZES it here instead of sending — bound to the hand name
// + frozen args + a sha256 content hash + a 24h expiry. The founder approves it
// in /decisions; approval re-verifies the hash and fires executeHandWitnessed
// exactly once (idempotent claim). This is the founder-scoped analogue of the
// org-scoped approvalKernel/pending_actions — same safety contract, different
// approver (the founder/platform, not a customer org).
export const autopilotPendingActions = pgTable("autopilot_pending_actions", {
  id: serial("id").primaryKey(),
  handName: text("hand_name").notNull(),
  args: jsonb("args").notNull(),
  contentHash: text("content_hash").notNull(),
  domain: text("domain"),
  /** Human-readable one-liner of what approval will do (for the /decisions card). */
  summary: text("summary"),
  /** The dispatch that drafted this, for the glass-box trace. */
  sourceDispatchId: integer("source_dispatch_id"),
  /**
   * Which role worker (or seam) drafted it — set by server code, never by a
   * model. NULL means nothing a WitnessGrant may release: a coding dispatch or
   * the chat drafted it, so only a founder tap sends it (migration 0264).
   */
  sourceRole: text("source_role"),
  status: text("status").notNull().default("pending"), // pending | approved | rejected | executed | expired
  expiresAt: timestamp("expires_at"),
  approvedBy: text("approved_by"),
  executedAt: timestamp("executed_at"),
  resultSummary: jsonb("result_summary"),
  createdAt: timestamp("created_at").defaultNow(),
}, (t) => ({
  statusIdx: index("autopilot_pending_actions_status_idx").on(t.status, t.createdAt),
  dedupIdx: index("autopilot_pending_actions_dedup_idx").on(t.handName, t.contentHash, t.status),
}));
export type AutopilotPendingAction = typeof autopilotPendingActions.$inferSelect;

// ── Autopilot witnessed-send audit (Elite Vision H1) ────────────────────────
// Append-only record of every autopilot action the founder approved + that
// executed. INSERT-only by contract (no UPDATE path), mirroring pax_sends.
export const autopilotSends = pgTable("autopilot_sends", {
  id: serial("id").primaryKey(),
  pendingActionId: integer("pending_action_id"),
  handName: text("hand_name").notNull(),
  domain: text("domain"),
  approvedBy: text("approved_by"),
  contentHash: text("content_hash"),
  sentAt: timestamp("sent_at").defaultNow(),
});
export type AutopilotSend = typeof autopilotSends.$inferSelect;

// ── Today decision-queue resolution state (Maren CPO #2) ────────────────────
// The /today Decision Queue is DERIVED — its items are computed each request
// from leads / deals / observations / tasks (server/routes-today.ts). There is
// no row to flip "done" on. This table is the durable resolution ledger: one
// row per (org, synthetic item id) that the operator has acted on inline, so
// the GET payload can subtract resolved/snoozed items and shrink the queue
// toward the rewarding "you're clear for today" zero-state.
//
//   • status "done"      — handled in place; hide permanently.
//   • status "dismissed" — not relevant; hide permanently.
//   • status "snoozed"   — hide until snoozedUntil, then re-surface.
//
// The item id is the SAME synthetic string the queue builder emits
// (e.g. "stale-lead-42", "priority-follow-up"). It is intentionally NOT a FK —
// the underlying entity may be a lead, deal, observation, task, or a purely
// computed priority with no row at all. Leading-org composite index keeps the
// per-tenant subtract a single index probe (Tahoe shard-readiness).
export const todayQueueState = pgTable("today_queue_state", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
  // The synthetic decision-item id from the queue builder (not a FK).
  itemId: text("item_id").notNull(),
  // "done" | "dismissed" | "snoozed"
  status: text("status").notNull(),
  // When a snoozed item should re-surface (null for done/dismissed).
  snoozedUntil: timestamp("snoozed_until"),
  resolvedBy: text("resolved_by"), // user id that acted, for audit
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  orgItemIdx: uniqueIndex("today_queue_state_org_item_idx").on(table.organizationId, table.itemId),
}));

export const insertTodayQueueStateSchema = createInsertSchema(todayQueueState).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type TodayQueueState = typeof todayQueueState.$inferSelect;
export type InsertTodayQueueState = z.infer<typeof insertTodayQueueStateSchema>;

// ── 0142 — Beatrice (CRO) — OFAC/sanctions advisory screening results ───────
// Records the outcome of an ADVISORY name-screen of a counterparty (a lead /
// borrower / seller) against an OFAC SDN-style sanctions list. This is NOT a
// legal determination and NOT a block — a `potential_match` raises a
// founder-visible flag for MANUAL review; the originating action (e.g. lead
// creation) always proceeds.
//
// One row per (counterparty × screen). The screen is fuzzy: `matchScore` is a
// 0..1 normalized-name similarity; `result` is the bucketed decision. When
// `result='potential_match'` we persist the matched SDN entry's display name +
// program so a human can adjudicate without re-running the screen. We never
// persist more counterparty PII than the screened name itself.
//
// Founder-visible flag = a row where `result='potential_match'` AND
// `reviewedAt IS NULL`. Reviewing it (clearing / confirming) stamps
// `reviewedAt` + `reviewedBy` + `reviewDisposition`.
//
// Mirrors scripts/migrate.mjs STATEMENTS + migrations/0142_sanctions_screenings.sql.
export const sanctionsScreenings = pgTable("sanctions_screenings", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .references(() => organizations.id, { onDelete: "cascade" })
    .notNull(),
  // What kind of counterparty was screened + its id in its own table.
  // Not a FK — the subject may be a lead, borrower, contact, or an ad-hoc
  // name with no row at all (e.g. a deal counterparty typed by hand).
  subjectType: text("subject_type").notNull(), // "lead" | "borrower" | "contact" | "ad_hoc"
  subjectId: text("subject_id"), // string id of the subject row, or null for ad_hoc
  // The screened name AS PRESENTED (display only). The match itself runs on a
  // normalized form; we keep the raw name so a reviewer sees what was checked.
  screenedName: text("screened_name").notNull(),
  // Bucketed advisory outcome. NOT a legal determination.
  //   "clear"           — no entry scored above the match threshold.
  //   "potential_match" — at least one entry scored above the threshold;
  //                       requires MANUAL human review.
  //   "error"           — the screen could not complete (engine/data error).
  result: text("result").notNull(),
  // 0..1 best-match similarity score (highest across all candidate entries).
  matchScore: real("match_score").notNull().default(0),
  // The matched SDN-style entry, when result='potential_match'. Display name +
  // program (e.g. "SDN", "SDGT") + the list source identifier.
  matchedEntryName: text("matched_entry_name"),
  matchedEntryProgram: text("matched_entry_program"),
  listSource: text("list_source").notNull().default("bundled-fixture"),
  // Snapshot of the engine for reproducibility / audit.
  engineVersion: text("engine_version").notNull().default("v1"),
  threshold: real("threshold").notNull(),
  // Human review of a potential match. Null until a human acts.
  reviewedAt: timestamp("reviewed_at"),
  reviewedBy: text("reviewed_by"),
  // "false_positive" | "confirmed_match" | "inconclusive"
  reviewDisposition: text("review_disposition"),
  reviewNotes: text("review_notes"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  // Lead with organization_id (Tahoe shard-readiness — leading-org composite).
  byOrgCreated: index("sanctions_screenings_org_created_idx").on(
    table.organizationId,
    table.createdAt,
  ),
  // Founder-flag lookup: open potential matches per org, newest first.
  byOrgResult: index("sanctions_screenings_org_result_idx").on(
    table.organizationId,
    table.result,
    table.reviewedAt,
  ),
}));

export const insertSanctionsScreeningSchema = createInsertSchema(sanctionsScreenings).omit({
  id: true,
  createdAt: true,
});
export type SanctionsScreening = typeof sanctionsScreenings.$inferSelect;
export type InsertSanctionsScreening = z.infer<typeof insertSanctionsScreeningSchema>;

// ── 0144 — Beatrice (CRO) — OFAC sanctions LIST ENTRIES (live cached copy) ───
// The live, cleartext OFAC reference list that BACKS the advisory fuzzy
// name-matcher (server/services/compliance/ofacScreening.ts). Refreshed daily
// from the public U.S. Treasury data files (SDN + Consolidated) by
// server/services/compliance/sanctionsListSync.ts.
//
// GLOBAL / COMPANY-WIDE reference table — intentionally NOT org-scoped (there
// is NO organization_id). It is the same public Treasury list for every org,
// so the check-org-leading-index gate exempts it (a reference/global table has
// no tenant to lead a composite index with). This is distinct from
// `sanctions_list` (the hash-only signup gate) — a fuzzy matcher needs the
// cleartext names that this table stores.
//
// ADVISORY framing: a row here is a public Treasury list entry, not a legal
// determination. The screener flags potential matches for MANUAL review and
// surfaces "list current as of `listPublishedAt`" provenance; it never blocks.
//
// Mirrors scripts/migrate.mjs STATEMENTS + migrations/0144_sanctions_list_entries.sql.
export const sanctionsListEntries = pgTable("sanctions_list_entries", {
  id: serial("id").primaryKey(),
  // Which Treasury list this row came from: "SDN" | "CONSOLIDATED".
  sourceList: text("source_list").notNull(),
  // OFAC entity classification: "individual" | "entity" | "vessel" | "aircraft".
  entityType: text("entity_type").notNull(),
  // Primary display name exactly as published by Treasury.
  primaryName: text("primary_name").notNull(),
  // Normalized form (NFKD + lowercase + sorted token set) used for matching.
  // Mirrors normalizeName() in ofacScreening.ts so indexed lookups align.
  normalizedName: text("normalized_name").notNull(),
  // AKA / alternate names (jsonb array of strings).
  aliases: jsonb("aliases").$type<string[]>().notNull().default([]),
  // OFAC program code(s), e.g. ["SDNTK","IRAN"] (jsonb array of strings).
  programs: jsonb("programs").$type<string[]>().notNull().default([]),
  // Addresses / countries associated with the entry (jsonb array of objects).
  addresses: jsonb("addresses").$type<Array<Record<string, string>>>().notNull().default([]),
  // Free-text remarks from the Treasury record.
  remarks: text("remarks"),
  // Treasury's stable unique identifier for the entry (ent_num / uid).
  ofacUid: text("ofac_uid").notNull(),
  // When the Treasury list itself was published (provenance for "current as of").
  listPublishedAt: timestamp("list_published_at"),
  // When THIS row was last upserted from the live fetch.
  fetchedAt: timestamp("fetched_at").notNull().defaultNow(),
}, (table) => ({
  // GLOBAL reference table — no organization_id, so NO org-leading composite
  // index here (exempt from scripts/check-org-leading-index.mjs by design).
  // Match path: normalized_name lookup.
  byNormalizedName: index("sanctions_list_entries_normalized_name_idx").on(
    table.normalizedName,
  ),
  // Idempotent upsert key: one row per (list, OFAC uid).
  bySourceUid: uniqueIndex("sanctions_list_entries_source_uid_idx").on(
    table.sourceList,
    table.ofacUid,
  ),
}));

export const insertSanctionsListEntrySchema = createInsertSchema(sanctionsListEntries).omit({
  id: true,
  fetchedAt: true,
});
export type SanctionsListEntry = typeof sanctionsListEntries.$inferSelect;
export type InsertSanctionsListEntry = z.infer<typeof insertSanctionsListEntrySchema>;

// ── 0195 — DNC / litigator scrub results (TCPA cold-outreach seam) ──────────
// Cached outcome of scrubbing a PHONE NUMBER against a Do-Not-Call registry
// and/or a known-TCPA-litigator list via a pluggable vendor adapter
// (server/services/compliance/dncScrub.ts). The vendor decision is a pending
// founder call (roadmap-2026-07 "Founder decisions" #1); until a vendor is
// configured the seam is INERT (gate allows, `scrubbed:false`) and this table
// simply stays empty. Once configured:
//   • `litigator`  — always blocks outbound SMS/calls, even with consent.
//   • `dnc_listed` — blocks unless the lead carries express TCPA consent
//                    (express consent lawfully overrides registry listing).
//   • scrub ERROR on a lead-matched marketing send — FAIL CLOSED (block);
//     on unmatched/transactional traffic — fail open (billing must flow).
// Rows expire (`expiresAt`) because DNC lists demand periodic re-scrub
// (the federal SAN convention is every 31 days).
//
// Mirrors scripts/migrate.mjs STATEMENTS + migrations/0195_dnc_scrub_results.sql.
export const dncScrubResults = pgTable("dnc_scrub_results", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .references(() => organizations.id, { onDelete: "cascade" })
    .notNull(),
  // Normalized digits of the scrubbed number (last 10, US-centric — matches
  // the lead-matching convention in smsService.tcpaGateForRecipient).
  phoneLast10: text("phone_last10").notNull(),
  // "clean" | "dnc_listed" | "litigator". Transient scrub ERRORS are never
  // cached — they must re-run, not poison the cache.
  status: text("status").notNull(),
  // Which vendor adapter produced the result ("fixture" | vendor name).
  provider: text("provider").notNull(),
  // Vendor's list identifier (e.g. "federal-dnc", "litigator-v3"), if given.
  listSource: text("list_source"),
  // Vendor's stated reason/detail for a listing, if given.
  reason: text("reason"),
  scrubbedAt: timestamp("scrubbed_at").notNull().defaultNow(),
  // Scrub validity window — re-scrub after this (default 30 days).
  expiresAt: timestamp("expires_at").notNull(),
}, (table) => ({
  // Lead with organization_id (Tahoe shard-readiness — leading-org composite).
  // Gate lookup path: latest un-expired scrub for (org, phone).
  byOrgPhone: index("dnc_scrub_results_org_phone_idx").on(
    table.organizationId,
    table.phoneLast10,
    table.scrubbedAt,
  ),
}));

export const insertDncScrubResultSchema = createInsertSchema(dncScrubResults).omit({
  id: true,
  scrubbedAt: true,
});
export type DncScrubResult = typeof dncScrubResults.$inferSelect;
export type InsertDncScrubResult = z.infer<typeof insertDncScrubResultSchema>;

// ── 0196 — Authority delegations (temporary authority elevations) ───────────
// "Let Sophie handle all support without asking me until Friday." Previously a
// module-level Map — on 2+ Fly machines a grant made on the app machine was
// INVISIBLE to the authority gate running on the worker (where autonomous
// execution actually happens) and vanished on every deploy. DB-backed so the
// gate reads the same truth everywhere (module-state audit, 2026-07-07).
//
// GLOBAL / founder-level table — delegations elevate PLATFORM agents
// (companyAgents), not org data, so there is intentionally no organization_id
// (exempt from the org-leading-index gate like sanctions_list_entries).
// Active = revoked_at IS NULL AND expires_at > now().
//
// Mirrors scripts/migrate.mjs STATEMENTS + migrations/0196_agent_state_persistence.sql.
export const authorityDelegations = pgTable("authority_delegations", {
  id: serial("id").primaryKey(),
  agentCodename: text("agent_codename").notNull(),
  // Actions elevated by this delegation; ["*"] means all actions.
  elevatedActions: jsonb("elevated_actions").$type<string[]>().notNull().default(["*"]),
  fromLevel: integer("from_level").notNull().default(2),
  // Elevated authority level (0 = full autonomy).
  toLevel: integer("to_level").notNull().default(0),
  reason: text("reason").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  revokedAt: timestamp("revoked_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  // Gate lookup path: active delegations for an agent.
  byAgentExpires: index("authority_delegations_agent_expires_idx").on(
    table.agentCodename,
    table.expiresAt,
  ),
}));

export type AuthorityDelegation = typeof authorityDelegations.$inferSelect;

// ── 0196 — Agent execution counts (autonomous-action rate throttle) ─────────
// Hourly action counters backing executionEngine's safety throttle
// (100/hr global, 30/hr/agent). Previously a module-level Map — each machine
// kept its own counter, so the effective cap was N× the configured cap and
// the throttle silently didn't throttle. Single-statement upsert
// (INSERT … ON CONFLICT … count+1 RETURNING) keeps it race-free across
// machines (module-state audit, 2026-07-07).
//
// GLOBAL table — the throttle caps PLATFORM agents, not org traffic; no
// organization_id by design. Rows are garbage-collected opportunistically
// (buckets older than 2h).
//
// Mirrors scripts/migrate.mjs STATEMENTS + migrations/0196_agent_state_persistence.sql.
export const agentExecutionCounts = pgTable("agent_execution_counts", {
  id: serial("id").primaryKey(),
  // "__global__" or the agent codename.
  agentKey: text("agent_key").notNull(),
  bucketStart: timestamp("bucket_start").notNull(),
  count: integer("count").notNull().default(0),
}, (table) => ({
  byKeyBucket: uniqueIndex("agent_execution_counts_key_bucket_idx").on(
    table.agentKey,
    table.bucketStart,
  ),
}));

export type AgentExecutionCount = typeof agentExecutionCounts.$inferSelect;

// Revenue Protection Interventions — automated churn/dunning outreach log
export const revenueProtectionInterventions = pgTable("revenue_protection_interventions", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  interventionType: text("intervention_type").notNull(), // checkin_email | retention_offer | dunning_recovery | founder_decision
  triggerRiskScore: integer("trigger_risk_score").notNull(),
  triggerRiskBand: text("trigger_risk_band").notNull(),
  executedBy: text("executed_by").notNull().default("sophie"),
  sophieMessageSubject: text("sophie_message_subject"),
  sophieMessageBody: text("sophie_message_body"),
  emailSentAt: timestamp("email_sent_at"),
  emailDeliveryStatus: text("email_delivery_status"),
  outcome: text("outcome"), // pending | customer_responded | payment_recovered | churned | no_response
  outcomeRecordedAt: timestamp("outcome_recorded_at"),
  revenueRecoveredCents: integer("revenue_recovered_cents"),
  decisionsInboxItemId: integer("decisions_inbox_item_id").references(() => decisionsInboxItems.id),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("rev_protection_org_idx").on(table.organizationId),
  index("rev_protection_type_idx").on(table.interventionType),
  index("rev_protection_created_idx").on(table.createdAt),
]);

export const insertRevenueProtectionInterventionSchema = createInsertSchema(revenueProtectionInterventions).omit({ id: true, createdAt: true, updatedAt: true });
export type InsertRevenueProtectionIntervention = z.infer<typeof insertRevenueProtectionInterventionSchema>;
export type RevenueProtectionIntervention = typeof revenueProtectionInterventions.$inferSelect;

// Founder Digest History — daily automated briefing records
export const founderDigestHistory = pgTable("founder_digest_history", {
  id: serial("id").primaryKey(),
  digestDate: timestamp("digest_date").notNull(),
  deliveredAt: timestamp("delivered_at"),
  deliveryStatus: text("delivery_status").notNull().default("pending"),
  revenueBullet: text("revenue_bullet"),
  systemHealthBullet: text("system_health_bullet"),
  supportActivityBullet: text("support_activity_bullet"),
  topAtRiskBullet: text("top_at_risk_bullet"),
  recommendedActionBullet: text("recommended_action_bullet"),
  dataSnapshot: jsonb("data_snapshot").$type<Record<string, any>>(),
  mrrCents: integer("mrr_cents"),
  openDecisions: integer("open_decisions"),
  sophieAutoResolved24h: integer("sophie_auto_resolved_24h"),
  jobFailures24h: integer("job_failures_24h"),
  atRiskOrgs: integer("at_risk_orgs"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("founder_digest_date_idx").on(table.digestDate),
  index("founder_digest_status_idx").on(table.deliveryStatus),
]);

export const insertFounderDigestHistorySchema = createInsertSchema(founderDigestHistory).omit({ id: true, createdAt: true });
export type InsertFounderDigestHistory = z.infer<typeof insertFounderDigestHistorySchema>;
export type FounderDigestHistory = typeof founderDigestHistory.$inferSelect;

// Agent memory notes — per-agent weekly consolidation of learned
// patterns, wins, losses, and self-recommendations. Acts as the
// long-term memory complement to Company Mind's 14-day cross-wing
// context. Each note is one LLM call summarizing the agent's recent
// activity; notes accumulate as the agent's wisdom over time.
export const agentMemoryNotes = pgTable("agent_memory_notes", {
  id: serial("id").primaryKey(),
  agentCodename: text("agent_codename").notNull(),
  weekKey: text("week_key").notNull(),
  patternsLearned: text("patterns_learned").notNull(), // short-form prose
  wins: jsonb("wins").$type<string[]>().default([]),
  losses: jsonb("losses").$type<string[]>().default([]),
  selfRecommendations: text("self_recommendations"), // what the agent advises itself to do next week
  decisionsAnalyzed: integer("decisions_analyzed").notNull().default(0),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  index("agent_memory_notes_agent_idx").on(table.agentCodename, table.createdAt),
  index("agent_memory_notes_week_idx").on(table.weekKey),
]);

export type AgentMemoryNote = typeof agentMemoryNotes.$inferSelect;

// Provider lookup log — a row per external-data call. Powers
// per-provider success-rate scoring so the registry can prefer the
// provider that's been answering this query-type well lately, within
// the same tier+cost bracket.
export const providerLookupLog = pgTable("provider_lookup_log", {
  id: serial("id").primaryKey(),
  providerName: text("provider_name").notNull(),
  category: text("category").notNull(),
  inputType: text("input_type").notNull(),
  success: boolean("success").notNull(),
  cached: boolean("cached").notNull().default(false),
  latencyMs: integer("latency_ms"),
  costCents: integer("cost_cents").default(0),
  errorCode: text("error_code"),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }),
  // Free-miss-by-county telemetry (migration 0120) — lets the paid-data buy
  // decision be data-driven: where are free misses concentrated?
  state: text("state"),
  county: text("county"),
  // Cache telemetry (migration 0152, Tier 2A) — cache hits used to early-return
  // before any telemetry write, making the hit rate (and the dollars the cache
  // saves) invisible. cacheLane names which of the four cache lanes served the
  // hit: "provider_cache" | "provider_cache_stale" | "parcel_snapshots" |
  // "cached_lookups". avoidedCostCents is the provider cost the hit avoided —
  // only when the original cost is actually KNOWN (0 otherwise; never invented).
  cacheLane: text("cache_lane"),
  avoidedCostCents: integer("avoided_cost_cents").default(0),
  // Demand events (migration 0287, D1 amendment A3). A row with an
  // organization is one DEMAND EVENT: which org asked for what (intentClass),
  // where (state/county), which layer answered (answeringLayer), how fast
  // (latencyMs), what it cost AcreOS (costCents) and how confident the served
  // answer was (confidenceServed, the provider's own 0..100). The shape is
  // shared/openData/demandEvent.ts; reads are org-scoped only.
  intentClass: text("intent_class"),
  answeringLayer: text("answering_layer"),
  confidenceServed: real("confidence_served"),
  // D2b: the dataset release an AcreOS-owned answer came from (null = a
  // pre-release lane; never the current pointer guessed onto an older row).
  servedReleaseId: text("served_release_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  index("provider_lookup_provider_idx").on(table.providerName, table.createdAt),
  index("provider_lookup_org_demand_idx").on(table.organizationId, table.createdAt),
  index("provider_lookup_category_idx").on(table.category, table.createdAt),
  index("provider_lookup_created_idx").on(table.createdAt),
  index("provider_lookup_county_idx").on(table.state, table.county, table.category),
  index("provider_lookup_cache_lane_idx").on(table.cacheLane, table.createdAt),
]);

export type ProviderLookupLog = typeof providerLookupLog.$inferSelect;

// Model calibration log (migration 0152, Tier 2A) — persisted snapshots of
// learned model weights. The LCS calibrator (server/services/lcsCalibrator.ts)
// kept its EMA-adjusted per-org dimension weights in in-memory Maps, so every
// deploy erased everything the calibration loop had learned. Each adjusted
// calibration run appends one row here; the latest row per (org, model) is the
// live weight set loaded on first use after a deploy. Append-only by
// convention — history doubles as the calibration audit trail.
export const modelCalibrationLog = pgTable("model_calibration_log", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }),
  modelName: text("model_name").notNull().default("lcs_calibrator"),
  weights: jsonb("weights").$type<Record<string, number>>().notNull(),
  correlations: jsonb("correlations").$type<Record<string, number>>(),
  sampleSize: integer("sample_size").notNull().default(0),
  adjusted: boolean("adjusted").notNull().default(false),
  reason: text("reason"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  index("model_calibration_log_org_idx").on(table.organizationId, table.modelName, table.createdAt),
]);

export type ModelCalibrationLog = typeof modelCalibrationLog.$inferSelect;
export type InsertModelCalibrationLog = typeof modelCalibrationLog.$inferInsert;

// ── Per-source synthetic-probe health (Tess SRE item 2, migration 0122) ──────
// The free data sources ARE the product, but a 200 OK from a MapServer root
// does NOT prove a real flood-zone lookup still works (schemas drift, layers
// get renumbered). The dataSourceProbe job runs golden parcels through the
// registry every ~30m and asserts the *shape + a plausible value*, writing the
// pass/fail + measured latency here. This is the canary that turns "the county
// changed their API" from a customer ticket into a founder alert. Global infra
// (no organization_id) — the leading-org-index lint correctly skips it.
export const providerHealth = pgTable("provider_health", {
  id: serial("id").primaryKey(),
  // Probe identity: the registry provider name (e.g. "open-data", "county-gis")
  // and the golden parcel / category exercised.
  source: text("source").notNull(),
  category: text("category").notNull(),
  // Label of the golden fixture probed, e.g. "travis-tx-flood".
  probe: text("probe").notNull(),
  healthy: boolean("healthy").notNull(),
  latencyMs: integer("latency_ms"),
  // Why it failed (shape mismatch / implausible value / error) — short string.
  detail: text("detail"),
  checkedAt: timestamp("checked_at").notNull().defaultNow(),
}, (table) => [
  index("provider_health_source_idx").on(table.source, table.checkedAt),
  index("provider_health_checked_idx").on(table.checkedAt),
]);

export type ProviderHealth = typeof providerHealth.$inferSelect;
export type InsertProviderHealth = typeof providerHealth.$inferInsert;

// Decision experiments — A/B test at the agent-decision layer.
// Not UI A/B tests; these split how agents *decide* for different
// organizations. Example: half of past-due customers get 7-day
// dunning, half get 10-day, measure which recovers more.
export const decisionExperiments = pgTable("decision_experiments", {
  id: serial("id").primaryKey(),
  name: text("name").notNull().unique(),
  description: text("description").notNull(),
  category: text("category").notNull(), // dunning | onboarding_step | nudge | upsell_offer | custom
  itemType: text("item_type"), // decisionsInboxItems.itemType this hooks into
  variants: jsonb("variants").$type<Array<{
    key: string;           // e.g. "retry_7d", "retry_10d"
    label: string;
    weight: number;        // 0-100 percentage; variants sum to 100
    config: Record<string, any>; // variant-specific params
  }>>().notNull(),
  successMetric: text("success_metric").notNull(), // "outcome_score_positive" | "conversion" | "custom"
  status: text("status").notNull().default("draft"), // draft | running | paused | completed | aborted
  winningVariant: text("winning_variant"),
  founderNotes: text("founder_notes"),
  startedAt: timestamp("started_at"),
  endedAt: timestamp("ended_at"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  index("decision_experiments_status_idx").on(table.status),
  index("decision_experiments_category_idx").on(table.category),
  index("decision_experiments_item_type_idx").on(table.itemType),
]);

export type DecisionExperiment = typeof decisionExperiments.$inferSelect;

// Per-(experiment, org) variant assignment. Deterministic via hash
// so the same org always gets the same variant for a given experiment.
export const decisionExperimentAssignments = pgTable("decision_experiment_assignments", {
  id: serial("id").primaryKey(),
  experimentId: integer("experiment_id").notNull().references(() => decisionExperiments.id, { onDelete: "cascade" }),
  organizationId: integer("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  variantKey: text("variant_key").notNull(),
  assignedAt: timestamp("assigned_at").notNull().defaultNow(),
  outcomeRecorded: boolean("outcome_recorded").notNull().default(false),
  outcomeValue: integer("outcome_value"), // raw metric (e.g. outcomeScore)
  outcomeAt: timestamp("outcome_at"),
}, (table) => [
  index("dea_experiment_org_unique").on(table.experimentId, table.organizationId),
  index("dea_experiment_idx").on(table.experimentId),
  index("dea_variant_idx").on(table.variantKey),
]);

export type DecisionExperimentAssignment = typeof decisionExperimentAssignments.$inferSelect;

// Expansion candidates — weekly-computed list of customers who look
// ready to upgrade, with a composite readiness score and the specific
// signals that qualify them. Founder approves → upgrade offer goes
// out (wrapped by SIMULATION_MODE in sim runs).
export const expansionCandidates = pgTable("expansion_candidates", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  weekKey: text("week_key").notNull(),
  currentTier: text("current_tier").notNull(),
  proposedTier: text("proposed_tier").notNull(),
  score: integer("score").notNull(), // 0-100 composite readiness
  signals: jsonb("signals").$type<Record<string, any>>().notNull(),
  reasoning: text("reasoning").notNull(),
  estimatedMrrLiftCents: integer("estimated_mrr_lift_cents"),
  status: text("status").notNull().default("proposed"), // proposed | approved | rejected | offered | converted | declined
  founderNotes: text("founder_notes"),
  resolvedAt: timestamp("resolved_at"),
  resolvedBy: text("resolved_by"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  index("expansion_candidates_week_idx").on(table.weekKey),
  index("expansion_candidates_status_idx").on(table.status),
  index("expansion_candidates_org_idx").on(table.organizationId),
  index("expansion_candidates_score_idx").on(table.score),
]);

export type ExpansionCandidate = typeof expansionCandidates.$inferSelect;

// Onboarding journeys — per-org 30-day scripted activation sequence
// owned by Sophie. One journey per organization (unique), tracking
// activation status. The single biggest conversion lever in SaaS:
// instead of "sign up and figure it out," every Land Investor
// walks a defined path with checkpoints at 7/14/30 days.
export const onboardingJourneys = pgTable("onboarding_journeys", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull().unique().references(() => organizations.id, { onDelete: "cascade" }),
  startedAt: timestamp("started_at").notNull().defaultNow(),
  currentStepKey: text("current_step_key").notNull().default("day0_welcome"),
  activationStatus: text("activation_status").notNull().default("pending"), // pending | active | at_risk | churned | completed
  activationDeterminedAt: timestamp("activation_determined_at"),
  firstDealAt: timestamp("first_deal_at"),
  firstLeadAddedAt: timestamp("first_lead_added_at"),
  founderFlag: text("founder_flag"), // null | "watch" | "escalate"
  notes: jsonb("notes").$type<Record<string, any>>().default({}),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  index("onboarding_journeys_status_idx").on(table.activationStatus),
  index("onboarding_journeys_started_at_idx").on(table.startedAt),
]);

export type OnboardingJourney = typeof onboardingJourneys.$inferSelect;

// Per-step execution log. Scheduled ahead by the journey starter,
// fired by the daily cron when the scheduledAt threshold is crossed.
export const onboardingSteps = pgTable("onboarding_steps", {
  id: serial("id").primaryKey(),
  journeyId: integer("journey_id").notNull().references(() => onboardingJourneys.id, { onDelete: "cascade" }),
  stepKey: text("step_key").notNull(),
  scheduledAt: timestamp("scheduled_at").notNull(),
  firedAt: timestamp("fired_at"),
  status: text("status").notNull().default("scheduled"), // scheduled | fired | skipped | failed
  outcome: jsonb("outcome").$type<Record<string, any>>().default({}),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  index("onboarding_steps_journey_idx").on(table.journeyId),
  index("onboarding_steps_scheduled_at_idx").on(table.scheduledAt),
  index("onboarding_steps_status_idx").on(table.status),
]);

export type OnboardingStep = typeof onboardingSteps.$inferSelect;

// Customer letters — per-org monthly narrative mirroring the
// founder letter. Written by Sophie (CSM agent) voice. One row per
// (organizationId, monthKey). The customer-facing primary surface
// for recurring engagement.
export const customerLetters = pgTable("customer_letters", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  monthKey: text("month_key").notNull(),
  letterMarkdown: text("letter_markdown").notNull(),
  summaryJson: jsonb("summary_json").$type<Record<string, any>>().notNull(),
  recommendedAction: text("recommended_action"),
  generatedAt: timestamp("generated_at").notNull().defaultNow(),
  deliveredAt: timestamp("delivered_at"),
  openedAt: timestamp("opened_at"),
  status: text("status").notNull().default("draft"), // draft | delivered | opened | archived
}, (table) => [
  index("customer_letters_org_month_idx").on(table.organizationId, table.monthKey),
  index("customer_letters_status_idx").on(table.status),
]);

export type CustomerLetter = typeof customerLetters.$inferSelect;

// Tool proposals — agents (or the strategic synthesis pass) propose
// new integrations / data sources / capabilities the company needs
// to operate better. Always founder-gated.
export const toolProposals = pgTable("tool_proposals", {
  id: serial("id").primaryKey(),
  proposedBy: text("proposed_by").notNull(), // agent codename or 'synthesis'
  title: text("title").notNull(),
  description: text("description").notNull(),
  category: text("category").notNull(), // integration | data_source | capability | rubric
  capabilityGap: text("capability_gap").notNull(), // what's missing today
  expectedBenefit: text("expected_benefit").notNull(),
  estimatedComplexity: text("estimated_complexity").notNull().default("medium"), // low | medium | high
  estimatedImpactCents: integer("estimated_impact_cents"),
  supportingEvidence: jsonb("supporting_evidence").$type<Record<string, any>>(),
  status: text("status").notNull().default("proposed"), // proposed | approved | rejected | building | shipped
  founderNotes: text("founder_notes"),
  resolvedAt: timestamp("resolved_at"),
  resolvedBy: text("resolved_by"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  index("tool_proposals_status_idx").on(table.status),
  index("tool_proposals_category_idx").on(table.category),
  index("tool_proposals_proposed_by_idx").on(table.proposedBy),
]);

export type ToolProposal = typeof toolProposals.$inferSelect;

// Action previews — every auto-approved executor action writes a
// preview row that records WHAT was about to happen, WHY, and gives
// the founder a cancel-before-commit window (0 by default, tunable
// via settings). Also works as a permanent audit trail of
// autonomous side effects.
export const actionPreviews = pgTable("action_previews", {
  id: serial("id").primaryKey(),
  decisionId: integer("decision_id"),
  agentCodename: text("agent_codename").notNull(),
  itemType: text("item_type").notNull(),
  actionSummary: text("action_summary").notNull(),  // plain-English
  actionReasoning: text("action_reasoning"),
  actionPayload: jsonb("action_payload").$type<Record<string, any>>(),
  estimatedImpactCents: integer("estimated_impact_cents"),
  confidence: integer("confidence"),
  plannedAt: timestamp("planned_at").notNull().defaultNow(),
  commitAt: timestamp("commit_at").notNull(), // when the window closes
  committedAt: timestamp("committed_at"),
  cancelledAt: timestamp("cancelled_at"),
  cancelledBy: text("cancelled_by"),
  cancelReason: text("cancel_reason"),
  status: text("status").notNull().default("pending"), // pending | executing | committed | cancelled | failed
  executionResult: text("execution_result"),
}, (table) => [
  index("action_previews_status_idx").on(table.status),
  index("action_previews_commit_at_idx").on(table.commitAt),
  index("action_previews_decision_idx").on(table.decisionId),
  index("action_previews_agent_idx").on(table.agentCodename),
]);

export type ActionPreview = typeof actionPreviews.$inferSelect;

// Founder settings — editable operational knobs. Simple key-value
// store so adding a new tunable doesn't require a migration. The
// service layer reads this first, falls back to process.env, then
// falls back to a hardcoded default.
export const founderSettings = pgTable("founder_settings", {
  id: serial("id").primaryKey(),
  key: text("key").notNull().unique(),
  value: text("value").notNull(),
  valueType: text("value_type").notNull().default("string"), // string | number | boolean | json
  description: text("description"),
  category: text("category").notNull().default("general"), // safety | learning | scheduling | general
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  updatedBy: text("updated_by"),
}, (table) => [
  index("founder_settings_key_idx").on(table.key),
  index("founder_settings_category_idx").on(table.category),
]);

export type FounderSetting = typeof founderSettings.$inferSelect;

// ============================================
// PLATFORM FEATURE FLAGS (Founder-controlled feature visibility)
// ============================================

/**
 * Feature flag state machine (design-system §8). 5 possible states:
 *   off            — invisible everywhere; routes 404, sidebar hides, APIs reject
 *   founder-only   — only the founder sees / hits
 *   beta           — opted-in users (audience.betaUserIds)
 *   tier:<X>       — subscription-gated (X = free | starter | pro | scale)
 *   on             — live for everyone
 *
 * `enabled` boolean kept for back-compat with pre-port consumers; derive
 * from `state IN ('on', ...)` at read time when migrating call sites.
 */
export const FEATURE_FLAG_STATES = [
  "off",
  "founder-only",
  "beta",
  "tier:free",
  "tier:starter",
  "tier:pro",
  "tier:scale",
  "on",
] as const;
export type FeatureFlagState = typeof FEATURE_FLAG_STATES[number];

export interface FeatureFlagAudience {
  betaUserIds?: string[];
  // Future: orgIds, region, percent rollout, etc.
}

export const platformFeatureFlags = pgTable("platform_feature_flags", {
  id: serial("id").primaryKey(),
  key: text("key").notNull().unique(),            // e.g. "feature.autonomy-matrix"
  label: text("label").notNull(),                  // human-readable name
  description: text("description").notNull(),
  enabled: boolean("enabled").notNull().default(false), // back-compat — derived from state
  state: text("state").default("off"),             // FeatureFlagState — canonical post-port
  audience: jsonb("audience").$type<FeatureFlagAudience>().default({}),
  changedBy: text("changed_by"),                   // userId of last editor
  changedAt: timestamp("changed_at"),
  // which nav items this flag controls (JSON array of hrefs like ["/academy"])
  controlledRoutes: jsonb("controlled_routes").$type<string[]>().notNull().default([]),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertPlatformFeatureFlagSchema = createInsertSchema(platformFeatureFlags).omit({
  id: true, createdAt: true, updatedAt: true,
});
export type PlatformFeatureFlag = typeof platformFeatureFlags.$inferSelect;
export type InsertPlatformFeatureFlag = z.infer<typeof insertPlatformFeatureFlagSchema>;

// ============================================
// PRICING CONFIG (Founder-controlled pricing + promotions)
// ============================================

export const pricingConfig = pgTable("pricing_config", {
  id: serial("id").primaryKey(),
  tier: text("tier").notNull().unique(),           // 'pro', 'growth', 'enterprise'
  displayPriceMonthly: integer("display_price_monthly").notNull(), // cents
  displayPriceYearly: integer("display_price_yearly").notNull(),   // cents (per month, billed annually)
  // Active promotion (null = no promo)
  promoLabel: text("promo_label"),                 // e.g. "Spring Sale"
  promoDiscountPercent: integer("promo_discount_percent"), // 0-100
  promoEndsAt: timestamp("promo_ends_at"),
  // Stripe coupon ID (created on-the-fly when promo is set)
  stripeCouponId: text("stripe_coupon_id"),
  // Allow user-entered promo codes at checkout
  allowPromoCodes: boolean("allow_promo_codes").notNull().default(false),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertPricingConfigSchema = createInsertSchema(pricingConfig).omit({
  id: true, updatedAt: true,
});
export type PricingConfig = typeof pricingConfig.$inferSelect;
export type InsertPricingConfig = z.infer<typeof insertPricingConfigSchema>;

// GROWTH / AD MARKETING moved to shared/schema/growth-marketing.ts (DEFECT-0048).

// ============================================
// AUTONOMOUS OBSERVATORY
// ============================================

// System activity log: every meaningful autonomous action the system takes
export const systemActivity = pgTable("system_activity", {
  id: serial("id").primaryKey(),
  orgId: integer("org_id").references(() => organizations.id, { onDelete: "set null" }),
  jobName: text("job_name").notNull(),   // 'finance_agent', 'pax', 'dunning', etc.
  action: text("action").notNull(),      // 'payment_reminder_sent', 'ticket_resolved', etc.
  summary: text("summary").notNull(),    // human-readable narrative
  entityType: text("entity_type"),       // 'note', 'lead', 'campaign', 'support_case'
  entityId: text("entity_id"),
  metadata: jsonb("metadata").$type<Record<string, any>>(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  index("IDX_sysact_created").on(table.createdAt),
  index("IDX_sysact_org").on(table.orgId, table.createdAt),
  index("IDX_sysact_job").on(table.jobName, table.createdAt),
]);
export type SystemActivity = typeof systemActivity.$inferSelect;

// System meta: key-value store for operational state
export const systemMeta = pgTable("system_meta", {
  key: text("key").primaryKey(),
  value: text("value"),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});
export type SystemMeta = typeof systemMeta.$inferSelect;

// ============================================
// SELF-EVOLUTION ENGINE TABLES
// ============================================

// Cache of all models available on OpenRouter, refreshed weekly.
// The model intelligence service benchmarks new models and auto-updates aiModelConfigs.
export const openrouterModelCatalog = pgTable("openrouter_model_catalog", {
  id: serial("id").primaryKey(),
  modelId: text("model_id").notNull().unique(), // e.g. "anthropic/claude-opus-4-6"
  displayName: text("display_name").notNull(),
  inputCostPerMillion: numeric("input_cost_per_million", { precision: 12, scale: 6 }),
  outputCostPerMillion: numeric("output_cost_per_million", { precision: 12, scale: 6 }),
  contextWindow: integer("context_window"),
  capabilities: text("capabilities").array().default([]), // ["vision","reasoning","code",...]
  isNew: boolean("is_new").default(false), // flagged on first discovery for benchmarking
  lastBenchmarkedAt: timestamp("last_benchmarked_at"),
  benchmarkScoreSimple: numeric("benchmark_score_simple", { precision: 5, scale: 2 }),
  benchmarkScoreModerate: numeric("benchmark_score_moderate", { precision: 5, scale: 2 }),
  benchmarkScoreComplex: numeric("benchmark_score_complex", { precision: 5, scale: 2 }),
  isActive: boolean("is_active").default(true), // false = removed from OpenRouter
  discoveredAt: timestamp("discovered_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("openrouter_catalog_active_idx").on(table.isActive),
  index("openrouter_catalog_new_idx").on(table.isNew),
]);
export type OpenrouterModelCatalog = typeof openrouterModelCatalog.$inferSelect;

// Audit log of every autonomous code evolution attempt.
// Each record covers one proposal from generation through deployment/abandonment.
export const evolutionHistory = pgTable("evolution_history", {
  id: serial("id").primaryKey(),
  proposalId: integer("proposal_id"), // FK → agentTasks.id (the self-assessment proposal)
  proposalDescription: text("proposal_description").notNull(),
  targetFile: text("target_file").notNull(), // which file was modified
  generatedCode: text("generated_code"), // the actual code diff generated
  // Multi-stage gauntlet tracking
  stagesCompleted: text("stages_completed").array().default([]),
  stageFailedAt: text("stage_failed_at"), // stage name where failure occurred, null = success
  stageFailureReason: text("stage_failure_reason"),
  reviewModelOutput: text("review_model_output"), // Stage 2 adversarial review JSON
  intentVerificationOutput: text("intent_verification_output"), // Stage 3 JSON
  staticAnalysisOutput: text("static_analysis_output"), // Stage 4 compiler/lint/test output
  // Git tracking
  branchName: text("branch_name"),
  commitHash: text("commit_hash"),
  // Lifecycle
  status: text("status").notNull().default("proposed"), // proposed|stage1_pass|stage2_pass|stage3_pass|stage4_pass|deployed|reverted|abandoned
  deployedAt: timestamp("deployed_at"),
  revertedAt: timestamp("reverted_at"),
  revertReason: text("revert_reason"),
  // Metrics
  errorRateBeforeDeploy: numeric("error_rate_before_deploy", { precision: 8, scale: 4 }),
  errorRateAfterDeploy: numeric("error_rate_after_deploy", { precision: 8, scale: 4 }),
  qualityScoreBefore: numeric("quality_score_before", { precision: 5, scale: 2 }),
  qualityScoreAfter: numeric("quality_score_after", { precision: 5, scale: 2 }),
  // Rosy River C3 — GitHub PR generation. Stage 5 pushes the evolution
  // branch and opens a PR via `gh` instead of marking deployed directly.
  // Founder reviews + merges in GitHub. Null until the PR is opened.
  prNumber: integer("pr_number"),
  prUrl: text("pr_url"),
  // Step-away gap #6 — persisted Stage-6 due-time. The old in-process
  // setTimeout was lost on redeploy and never armed in PR mode; the
  // evolution_regression_scan job now fires stage6RegressionCheck for any
  // deployed row whose due-time has passed. NULL = no check owed (either
  // already run — the scanner claims by nulling it — or not deployed yet).
  regressionCheckDueAt: timestamp("regression_check_due_at", { withTimezone: true }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("evolution_history_status_idx").on(table.status),
  index("evolution_history_created_idx").on(table.createdAt),
]);
export type EvolutionHistory = typeof evolutionHistory.$inferSelect;

// Tracks circuit breaker state for the autonomous evolution pipeline.
// Prevents runaway deployments when consecutive reverts occur.
export const evolutionCircuitBreaker = pgTable("evolution_circuit_breaker", {
  id: serial("id").primaryKey(),
  isTripped: boolean("is_tripped").notNull().default(false),
  consecutiveReverts: integer("consecutive_reverts").notNull().default(0),
  trippedAt: timestamp("tripped_at"),
  resumeAt: timestamp("resume_at"), // auto-resume after 7 days
  resumedBy: text("resumed_by"), // founder email if manually resumed
  updatedAt: timestamp("updated_at").defaultNow(),
});
export type EvolutionCircuitBreaker = typeof evolutionCircuitBreaker.$inferSelect;

// Rosy River (2026-05-12) initially added proposed_changes, agent_cost_log,
// and founder_notifications tables here. Those were architecturally redundant:
// codebase-monitor proposals belong in `agentTasks`, LLM cost belongs in
// `agentLlmTraces`, and founder review events belong in `decisionsInboxItems`.
// Removed before deploy; see server/services/rosyRiver.ts for the integration
// helpers that route through the existing tables.

// ============================================
// BETA ANALYTICS TABLES
// ============================================

export const userSessions = pgTable("user_sessions", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull(),
  orgId: integer("org_id").references(() => organizations.id).notNull(),
  startedAt: timestamp("started_at").defaultNow(),
  endedAt: timestamp("ended_at"),
  pageViews: jsonb("page_views").$type<Array<{ path: string; timestamp: string }>>().default([]),
}, (table) => [
  index("user_sessions_org_idx").on(table.orgId),
  index("user_sessions_user_idx").on(table.userId),
]);

export const userActivationEvents = pgTable("user_activation_events", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull(),
  orgId: integer("org_id").references(() => organizations.id).notNull(),
  eventName: text("event_name").notNull(),
  occurredAt: timestamp("occurred_at").defaultNow(),
}, (table) => [
  index("user_activation_events_org_idx").on(table.orgId),
  index("user_activation_events_event_idx").on(table.eventName),
]);

export const userFeedback = pgTable("user_feedback", {
  id: serial("id").primaryKey(),
  userId: text("user_id").notNull(),
  orgId: integer("org_id").references(() => organizations.id).notNull(),
  page: text("page").notNull(),
  feedback: text("feedback").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("user_feedback_org_idx").on(table.orgId),
]);

// ============================================
// FOUNDER BRIEFS TABLE (for agent digest/reports)
// ============================================

export const founderBriefs = pgTable("founder_briefs", {
  id: serial("id").primaryKey(),
  agentType: text("agent_type").notNull(), // customer_success, growth, revenue, operations, digest
  briefType: text("brief_type").notNull(), // daily, weekly, monthly
  content: jsonb("content").$type<Record<string, any>>().notNull(),
  generatedAt: timestamp("generated_at").defaultNow(),
  readAt: timestamp("read_at"),
});

// ============================================
// PROCESSED FEEDBACK TABLE (for AI categorization)
// ============================================

export const processedFeedback = pgTable("processed_feedback", {
  id: serial("id").primaryKey(),
  feedbackId: integer("feedback_id").references(() => userFeedback.id).notNull(),
  category: text("category"), // bug, feature, confusion, praise, complaint
  coreRequest: text("core_request"),
  severity: text("severity"), // low, medium, high, critical
  productArea: text("product_area"),
  processedAt: timestamp("processed_at").defaultNow(),
});

// ============================================
// PLATFORM COMPLETION TABLES
// ============================================

// Legacy `leases` and `maintenance_requests` schema definitions removed
// (FW-7). Superseded by BH-1 schema (rental_leases + maintenance_tickets).
// The underlying database tables remain on disk pending data-migration
// review; no application code reads or writes them.

// Shared deal links — attorney/partner sharing
export const sharedDealLinks = pgTable("shared_deal_links", {
  id: serial("id").primaryKey(),
  dealId: integer("deal_id").references(() => deals.id).notNull(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  token: text("token").notNull().unique(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

// Webhook delivery log — production reliability tracking
export const webhookDeliveries = pgTable("webhook_deliveries", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  endpointUrl: text("endpoint_url").notNull(),
  eventType: text("event_type").notNull(),
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  statusCode: integer("status_code"),
  responseBody: text("response_body"),
  attemptNumber: integer("attempt_number").notNull().default(1),
  deliveredAt: timestamp("delivered_at"),
  nextRetryAt: timestamp("next_retry_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

// Personal bests — milestone tracking
export const personalBests = pgTable("personal_bests", {
  id: serial("id").primaryKey(),
  orgId: integer("org_id").references(() => organizations.id).notNull(),
  metric: text("metric").notNull(),
  value: numeric("value").notNull(),
  previousValue: numeric("previous_value"),
  achievedAt: timestamp("achieved_at").defaultNow(),
  dealId: integer("deal_id").references(() => deals.id),
});

// Model calibration log: the previous dead definition that lived here
// (model_type/records_analyzed/correlation/adjustments — flagged "never
// queried" by the 0013 index audit and never created by migrate.mjs) was
// removed 2026-06-10 (Tier 2A). The live modelCalibrationLog table — the LCS
// calibrator's durable weight store — is defined earlier in this file and
// created by migration 0152.

// Lead emails — inbound/outbound email thread per lead
export const leadEmails = pgTable("lead_emails", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id).notNull(),
  leadId: integer("lead_id").references(() => leads.id).notNull(),
  direction: text("direction").notNull(), // "inbound" | "outbound"
  fromEmail: text("from_email").notNull(),
  toEmail: text("to_email").notNull(),
  subject: text("subject"),
  bodyText: text("body_text"),
  bodyHtml: text("body_html"),
  messageId: text("message_id"), // SES message ID or inbound Message-ID header
  inReplyTo: text("in_reply_to"), // threading
  receivedAt: timestamp("received_at").defaultNow(),
  readAt: timestamp("read_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertLeadEmailSchema = createInsertSchema(leadEmails).omit({
  id: true, createdAt: true,
});

// ============================================
// PLATFORM ISSUES (Atlas CTO issue tracking)
// ============================================

export const platformIssues = pgTable("platform_issues", {
  id: serial("id").primaryKey(),
  title: text("title").notNull(),
  description: text("description").notNull(),
  severity: text("severity").notNull(), // critical | high | medium | low
  affectedFiles: jsonb("affected_files").$type<string[]>(),
  reportedBy: text("reported_by").notNull(),
  status: text("status").notNull().default("open"), // open | in_progress | resolved
  fixPrompt: text("fix_prompt"),
  resolvedAt: timestamp("resolved_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

// ============================================
// CONTENT DRAFTS (Beacon marketing drafts)
// ============================================

export const contentDrafts = pgTable("content_drafts", {
  id: serial("id").primaryKey(),
  type: text("type").notNull(), // social_post | blog_post | email
  platform: text("platform"), // twitter | linkedin | substack | null
  title: text("title"),
  content: text("content").notNull(),
  draftedBy: text("drafted_by").notNull(),
  status: text("status").notNull().default("draft"), // draft | approved | published | rejected
  approvedAt: timestamp("approved_at"),
  publishedAt: timestamp("published_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

// ─── Phase 6-20 Inferred Types ───────────────────────────────────────────────

export type FinancialApproval = typeof financialApprovals.$inferSelect;
export type InsertFinancialApproval = typeof financialApprovals.$inferInsert;
export type AgentBudgetEnvelope = typeof agentBudgetEnvelopes.$inferSelect;
export type SpendAnomaly = typeof spendAnomalies.$inferSelect;
export type LegalAction = typeof legalActions.$inferSelect;
export type ContractTemplate = typeof contractTemplates.$inferSelect;
export type RegulatoryFilingEntry = typeof regulatoryFilingCalendar.$inferSelect;
export type BoardMeeting = typeof boardMeetings.$inferSelect;
export type BoardVote = typeof boardVotes.$inferSelect;
export type BoardDecision = typeof boardDecisions.$inferSelect;
export type ConstitutionalPrinciple = typeof constitutionalPrinciples.$inferSelect;
export type StrategicPlan = typeof strategicPlans.$inferSelect;
// ProductSpecification / BuildBuyDecision / FeatureImpactScore removed with
// their tables on 2026-08-16 (migration 0236).
export type AgentPromptEvolution = typeof agentPromptEvolutions.$inferSelect;
export type AgentSpawnProposal = typeof agentSpawnProposals.$inferSelect;
export type MetaLearningInsight = typeof metaLearningInsights.$inferSelect;

// ─── SCP v2: Structured Memory System ──────────────────────────────────────

// Semantic Memory v2 — SPO (Subject-Predicate-Object) triples with versioning
export const scpSemanticFacts = pgTable("scp_semantic_facts", {
  id: serial("id").primaryKey(),
  factId: text("fact_id").notNull().unique(),
  agentCodename: text("agent_codename").notNull(),
  subject: text("subject").notNull(),
  predicate: text("predicate").notNull(),
  object: text("object").notNull(),
  naturalLanguage: text("natural_language").notNull(),
  sourceEpisodeIds: jsonb("source_episode_ids").$type<string[]>().notNull().default([]),
  confidence: integer("confidence").notNull().default(50), // 0-100 (mapped from 0-1)
  validFrom: timestamp("valid_from").notNull().defaultNow(),
  validUntil: timestamp("valid_until"),
  version: integer("version").notNull().default(1),
  previousVersionId: text("previous_version_id"),
  category: text("category").notNull().default("domain_knowledge"), // ceo_preference, domain_knowledge, team, codebase, process, tool, customer, market
  tags: jsonb("tags").$type<string[]>().notNull().default([]),
  orgId: integer("org_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  index("ssf_agent_idx").on(table.agentCodename),
  index("ssf_subject_idx").on(table.subject),
  index("ssf_category_idx").on(table.category),
  index("ssf_confidence_idx").on(table.confidence),
  index("ssf_valid_idx").on(table.validUntil),
]);
export type ScpSemanticFact = typeof scpSemanticFacts.$inferSelect;

// Procedural Memory — learned procedures with steps and success tracking
export const scpProcedures = pgTable("scp_procedures", {
  id: serial("id").primaryKey(),
  procedureId: text("procedure_id").notNull().unique(),
  agentCodename: text("agent_codename").notNull(),
  name: text("name").notNull(),
  description: text("description").notNull(),
  trigger: text("trigger").notNull(), // When to use this procedure
  steps: jsonb("steps").$type<Array<{
    order: number;
    action: string;
    tool: string | null;
    expectedOutcome: string;
    errorHandling: string | null;
    decisionPoint: boolean;
  }>>().notNull().default([]),
  preconditions: jsonb("preconditions").$type<string[]>().notNull().default([]),
  postconditions: jsonb("postconditions").$type<string[]>().notNull().default([]),
  parameters: jsonb("parameters").$type<Record<string, { type: string; description: string; required: boolean }>>().notNull().default({}),
  sourceEpisodeIds: jsonb("source_episode_ids").$type<string[]>().notNull().default([]),
  successCount: integer("success_count").notNull().default(0),
  failureCount: integer("failure_count").notNull().default(0),
  lastUsedAt: timestamp("last_used_at"),
  confidence: integer("confidence").notNull().default(50), // 0-100
  version: integer("version").notNull().default(1),
  orgId: integer("org_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  index("scp_agent_idx").on(table.agentCodename),
  index("sp_name_idx").on(table.name),
  index("sp_confidence_idx").on(table.confidence),
]);
export type ScpProcedure = typeof scpProcedures.$inferSelect;

// Golden Suite — permanent regression test cases from CEO corrections
export const scpGoldenCases = pgTable("scp_golden_cases", {
  id: serial("id").primaryKey(),
  caseId: text("case_id").notNull().unique(),
  agentCodename: text("agent_codename").notNull(),
  description: text("description").notNull(),
  lesson: text("lesson").notNull(),
  sessionId: text("session_id").notNull(),
  context: jsonb("context").$type<Record<string, any>>().notNull().default({}),
  orgId: integer("org_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  index("sgc_agent_idx").on(table.agentCodename),
  index("sgc_session_idx").on(table.sessionId),
]);
export type ScpGoldenCase = typeof scpGoldenCases.$inferSelect;

// Cross-Agent Shared Memory — validated shared knowledge
export const scpSharedMemory = pgTable("scp_shared_memory", {
  id: serial("id").primaryKey(),
  memoryId: text("memory_id").notNull().unique(),
  writtenByAgent: text("written_by_agent").notNull(),
  category: text("category").notNull(), // company_fact, cross_domain_insight, ceo_directive
  subject: text("subject").notNull(),
  content: text("content").notNull(),
  confidence: integer("confidence").notNull().default(70),
  validatedAt: timestamp("validated_at"),
  validationGatesPassed: jsonb("validation_gates_passed").$type<string[]>().notNull().default([]),
  readByAgents: jsonb("read_by_agents").$type<string[]>().notNull().default([]),
  orgId: integer("org_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  index("ssm_agent_idx").on(table.writtenByAgent),
  index("ssm_category_idx").on(table.category),
]);
export type ScpSharedMemoryEntry = typeof scpSharedMemory.$inferSelect;

// Evolution Metrics — per-agent v2 evolution tracking
export const scpEvolutionMetrics = pgTable("scp_evolution_metrics", {
  id: serial("id").primaryKey(),
  agentCodename: text("agent_codename").notNull(),
  totalSessions: integer("total_sessions").notNull().default(0),
  successRate: integer("success_rate").notNull().default(0), // 0-100
  correctionRate: integer("correction_rate").notNull().default(0), // 0-100
  overrideRate: integer("override_rate").notNull().default(0), // 0-100
  escalationAccuracy: integer("escalation_accuracy").notNull().default(0), // 0-100
  goldenSuiteSize: integer("golden_suite_size").notNull().default(0),
  currentVersion: integer("current_version").notNull().default(1),
  evolutionCadence: text("evolution_cadence").notNull().default("aggressive"), // aggressive, moderate, conservative
  lastEvolvedAt: timestamp("last_evolved_at"),
  lastRollbackAt: timestamp("last_rollback_at"),
  rollbackCount: integer("rollback_count").notNull().default(0),
  orgId: integer("org_id"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => [
  index("sem_agent_idx").on(table.agentCodename),
]);
export type ScpEvolutionMetric = typeof scpEvolutionMetrics.$inferSelect;

// ── Field Scout ─────────────────────────────────────────────────────────────

export const fieldScoutVisits = pgTable("field_scout_visits", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull(),
  visitorId: text("visitor_id").notNull(),
  leadId: integer("lead_id"),
  propertyId: integer("property_id"),
  latitude: numeric("latitude", { mode: "number" }),
  longitude: numeric("longitude", { mode: "number" }),
  notes: text("notes"),
  status: varchar("status", { length: 50 }).default("completed"),
  startedAt: timestamp("started_at"),
  completedAt: timestamp("completed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (t) => [
  index("fsv_org_idx").on(t.organizationId),
  index("fsv_visitor_idx").on(t.visitorId),
]);

export const insertFieldScoutVisitSchema = createInsertSchema(fieldScoutVisits).omit({ id: true, createdAt: true, updatedAt: true });
export type FieldScoutVisit = typeof fieldScoutVisits.$inferSelect;
export type InsertFieldScoutVisit = z.infer<typeof insertFieldScoutVisitSchema>;

export const fieldScoutPhotos = pgTable("field_scout_photos", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").notNull(),
  // Nullable since 0324 (data audit D-2): a DriveMode photo is taken outside a
  // logged visit and has none. It used to be written as 0, which is no visit.
  visitId: integer("visit_id"),
  leadId: integer("lead_id"),
  url: text("url").notNull(),
  caption: text("caption"),
  latitude: numeric("latitude", { mode: "number" }),
  longitude: numeric("longitude", { mode: "number" }),
  // Phase 8 Mo 12 — Yara §1 photo-hash + resize pipeline (migration 0067).
  // SHA-256 of the post-EXIF-strip bytes; per-org dedup key.
  imageHash: varchar("image_hash", { length: 64 }),
  // Resize variants (re-encoded JPEG, generated on upload). Surface APIs
  // return whichever size was requested instead of the 12 MP original.
  thumbnailUrl: text("thumbnail_url"),
  cardUrl: text("card_url"),
  fullUrl: text("full_url"),
  bytes: integer("bytes"),
  mime: varchar("mime", { length: 64 }),
  createdAt: timestamp("created_at").defaultNow().notNull(),
}, (t) => [
  index("fsp_visit_idx").on(t.visitId),
  index("fsp_lead_idx").on(t.leadId),
  index("fsp_org_hash_idx").on(t.organizationId, t.imageHash),
]);

export const insertFieldScoutPhotoSchema = createInsertSchema(fieldScoutPhotos).omit({ id: true, createdAt: true });
export type FieldScoutPhoto = typeof fieldScoutPhotos.$inferSelect;
export type InsertFieldScoutPhoto = z.infer<typeof insertFieldScoutPhotoSchema>;

// ============================================
// ADJACENT VERTICALS WAITLIST
// ============================================

export const adjacentVerticalsWaitlist = pgTable("adjacent_verticals_waitlist", {
  id: serial("id").primaryKey(),
  email: text("email").notNull(),
  vertical: text("vertical").notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertAdjacentVerticalsWaitlistSchema = createInsertSchema(adjacentVerticalsWaitlist).omit({ id: true, createdAt: true });
export type AdjacentVerticalsWaitlistEntry = typeof adjacentVerticalsWaitlist.$inferSelect;

// ============================================
// FEEDBACK SUBMISSIONS
// ============================================

// Unified feedback table. Serves BOTH the in-app signed-in feedback widget
// (legacy, populated with userId + userEmail) AND the public support/feedback/
// question form on the landing page (populated with name + email; no userId).
// `userId` is nullable to support anonymous public submissions.
export const feedbackSubmissions = pgTable("feedback_submissions", {
  id: serial("id").primaryKey(),
  // Identity — exactly one of (userId+userEmail) OR (name?+email?) populated
  userId: text("user_id"),                         // signed-in submissions only
  userEmail: text("user_email"),                   // signed-in submissions only
  name: text("name"),                              // public submissions only
  email: text("email"),                            // public submissions only
  // Content
  category: text("category").notNull(),            // bug | feature_request | confusion | other | support | feedback | question
  message: text("message").notNull(),
  source: text("source"),                          // landing_footer | final_cta | in_app_widget | help_page
  allowFollowUp: boolean("allow_follow_up").default(true).notNull(),
  pageUrl: text("page_url"),
  userAgent: text("user_agent"),
  ipAddress: text("ip_address"),
  // Founder triage state
  status: text("status").default("new").notNull(), // new | read | replied | archived | reviewed | resolved
  readAt: timestamp("read_at"),
  repliedAt: timestamp("replied_at"),
  founderNotes: text("founder_notes"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const insertFeedbackSubmissionSchema = createInsertSchema(feedbackSubmissions).omit({ id: true, createdAt: true });
export type FeedbackSubmission = typeof feedbackSubmissions.$inferSelect;
export type InsertFeedbackSubmission = z.infer<typeof insertFeedbackSubmissionSchema>;

// ============================================
// INTEGRATION STATUS (Founder Dashboard)
// ============================================

export const integrationStatus = pgTable("integration_status", {
  id: serial("id").primaryKey(),
  integrationKey: text("integration_key").notNull().unique(),
  displayName: text("display_name").notNull(),
  isConfigured: boolean("is_configured").default(false).notNull(),
  isCritical: boolean("is_critical").default(false).notNull(),
  lastVerifiedAt: timestamp("last_verified_at"),
  lastVerificationStatus: text("last_verification_status").default("never_tested").notNull(),
  setupDocsUrl: text("setup_docs_url"),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const insertIntegrationStatusSchema = createInsertSchema(integrationStatus).omit({ id: true, updatedAt: true });
export type IntegrationStatus = typeof integrationStatus.$inferSelect;
export type InsertIntegrationStatus = z.infer<typeof insertIntegrationStatusSchema>;
