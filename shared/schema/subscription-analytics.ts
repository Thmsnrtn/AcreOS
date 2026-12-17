/**
 * subscription-analytics — extracted from the shared/schema.ts monolith on 2026-12-17
 * (DEFECT-0048, batch 3) and re-exported through that barrel, so every
 * `import { … } from "@shared/schema"` is unchanged. Theme: subscription events, history, MRR snapshots and unit economics.
 * Sections, verbatim:
 *   - SUBSCRIPTION EVENTS (Tier change tracking for analytics)
 *   - SUBSCRIPTION HISTORY (Reactivation context — Renoir §1-§2)
 *   - MRR SNAPSHOTS (roadmap W4.5, 2026-07)
 *   - CUSTOMER UNIT ECONOMICS (Lavender Week 12)
 *
 * Monolith tables are imported from "../schema" and used only lazily
 * (inside references(() => …) or a table's index callback); the barrel's
 * `export *` is hoisted, so this module evaluates before the monolith's body
 * and must never read one eagerly. Nothing in the monolith reads this
 * module's tables eagerly either.
 */
import { bigint, boolean, date, index, integer, jsonb, numeric, pgTable, primaryKey, serial, text, timestamp, uniqueIndex, varchar } from "drizzle-orm/pg-core";
import { createInsertSchema } from "../db/createInsertSchema";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { organizations } from "../schema";

// ============================================
// SUBSCRIPTION EVENTS (Tier change tracking for analytics)
// ============================================

export const subscriptionEvents = pgTable("subscription_events", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id),
  eventType: text("event_type").notNull(), // 'signup', 'upgrade', 'downgrade', 'cancel', 'reactivate', 'trial_start', 'trial_end'
  fromTier: text("from_tier"), // null for signup
  toTier: text("to_tier"), // null for cancel
  createdAt: timestamp("created_at").defaultNow(),
});

export const insertSubscriptionEventSchema = createInsertSchema(subscriptionEvents).omit({
  id: true,
  createdAt: true,
});
export type InsertSubscriptionEvent = z.infer<typeof insertSubscriptionEventSchema>;
export type SubscriptionEvent = typeof subscriptionEvents.$inferSelect;

// ─── FW-OLU-2 (push-forward 2026-05-08): synthetic checks (180-5) ────────
// Olu's spec: every 15min, ping the critical vendor surfaces (SES, Twilio,
// Stripe webhook freshness, Clerk proxy) so the founder gets paged before
// customers do. One row per (check_key, run_at).
export const syntheticCheckRuns = pgTable(
  "synthetic_check_runs",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    checkKey: text("check_key").notNull(), // ses_send | twilio_status | stripe_webhook_freshness | clerk_proxy_health | db_writeable
    runAt: timestamp("run_at", { withTimezone: true }).notNull().defaultNow(),
    status: text("status").notNull(), // ok | degraded | failing
    latencyMs: integer("latency_ms"),
    errorMessage: text("error_message"),
    metadata: jsonb("metadata"),
  },
  (table) => [
    index("synthetic_check_runs_key_run_idx").on(table.checkKey, table.runAt),
  ],
);
export type SyntheticCheckRun = typeof syntheticCheckRuns.$inferSelect;
export type InsertSyntheticCheckRun = typeof syntheticCheckRuns.$inferInsert;

// ─── Panel-300 #30 — CMA reports + auction-readiness + lien-search ───────
// Domain-real-estate moats. Each is a workflow surface a domain expert
// can sign off on; the data row is the legal artifact.
export const cmaReports = pgTable(
  "cma_reports",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").notNull(),
    propertyId: integer("property_id"),
    subjectAddress: text("subject_address"),
    subjectAcres: numeric("subject_acres"),
    compIds: jsonb("comp_ids").$type<number[]>(), // array of comp property IDs
    subjectAttributes: jsonb("subject_attributes"),
    valuationLowCents: integer("valuation_low_cents"),
    valuationMidCents: integer("valuation_mid_cents"),
    valuationHighCents: integer("valuation_high_cents"),
    methodologyNotes: text("methodology_notes"),
    preparedBy: text("prepared_by"), // user_id
    domainExpertReviewedAt: timestamp("domain_expert_reviewed_at", { withTimezone: true }),
    domainExpertReviewer: text("domain_expert_reviewer"),
    status: text("status").notNull().default("draft"), // draft | reviewed | sent_to_buyer
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("cma_reports_org_idx").on(table.organizationId, table.createdAt),
    index("cma_reports_property_idx").on(table.propertyId),
  ],
);
export type CmaReport = typeof cmaReports.$inferSelect;
export type InsertCmaReport = typeof cmaReports.$inferInsert;

// auction_readiness_checklists was retired 2026-10-29 (V-Tax-1 T2b, migration
// 0296): nothing read or wrote it. Bidder registration is T3's stage gate.

// lien_search_records was retired 2026-10-28 (V-Tax-1 T1, migration 0294):
// nothing read or wrote it. tax_lot_observations records lien searches and
// their absences instead.

// ─── Panel-300 #25 — vendor adoption telemetry ───────────────────────────
// Vendor-partners panel: 5 vendors (Stripe, Clerk, Lob, Sentry, Regrid)
// each have an account-team-level conversation about adoption %, DAU,
// error rate, data freshness. One row per (vendor, period_key, metric_key).
export const vendorAdoptionMetrics = pgTable(
  "vendor_adoption_metrics",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    vendor: text("vendor").notNull(), // stripe | clerk | lob | sentry | regrid
    metricKey: text("metric_key").notNull(), // adoption_pct | dau | error_rate | freshness_minutes
    periodKey: text("period_key").notNull(), // YYYY-MM-DD or YYYY-MM
    value: numeric("value").notNull(),
    unit: text("unit"), // pct | count | seconds
    notes: text("notes"),
    capturedAt: timestamp("captured_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("vendor_metrics_unique_idx").on(
      table.vendor,
      table.metricKey,
      table.periodKey,
    ),
    index("vendor_metrics_vendor_period_idx").on(table.vendor, table.periodKey),
  ],
);
export type VendorAdoptionMetric = typeof vendorAdoptionMetrics.$inferSelect;
export type InsertVendorAdoptionMetric = typeof vendorAdoptionMetrics.$inferInsert;

// ─── Panel-300 #26 — GDPR DSAR tracking ───────────────────────────────────
// Adversarial-stress (Mei-Lin) + security-compliance: 24h SLA on
// data-subject access requests. Each request gets a tracking row;
// quarterly self-DSAR audit verifies the SLA is actually met.
export const dsarRequestsLifecycle = pgTable(
  "dsar_requests_lifecycle",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    requestType: text("request_type").notNull(), // access | erasure | portability | rectification
    requesterEmail: text("requester_email").notNull(),
    requesterIdentityVerified: boolean("requester_identity_verified").notNull().default(false),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    slaDeadlineAt: timestamp("sla_deadline_at", { withTimezone: true }).notNull(), // received_at + 24h
    fulfilledAt: timestamp("fulfilled_at", { withTimezone: true }),
    deliveryMethod: text("delivery_method"), // email | secure_download | in_app
    bytesDelivered: integer("bytes_delivered"),
    auditNotes: text("audit_notes"),
    isSelfTest: boolean("is_self_test").notNull().default(false),
  },
  (table) => [
    index("dsar_lifecycle_received_idx").on(table.receivedAt),
    index("dsar_lifecycle_unfulfilled_idx").on(table.fulfilledAt),
  ],
);
export type DsarRequestLifecycle = typeof dsarRequestsLifecycle.$inferSelect;
export type InsertDsarRequestLifecycle = typeof dsarRequestsLifecycle.$inferInsert;

// ─── Panel-300 #27 — pricing-elasticity A/B test instrumentation ──────────
// Product-leadership + investors-capital: $199 vs $249 Solo before
// Series-A pitch. One row per assignment; conversion event flips
// converted_at + amount_paid_cents.
export const pricingExperiments = pgTable(
  "pricing_experiments",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    experimentKey: text("experiment_key").notNull(), // 'solo_price_2026_05'
    variantKey: text("variant_key").notNull(), // 'control_249' | 'test_199'
    organizationId: integer("organization_id"),
    visitorId: text("visitor_id"), // anonymous-visitor cookie if pre-signup
    assignedAt: timestamp("assigned_at", { withTimezone: true }).notNull().defaultNow(),
    convertedAt: timestamp("converted_at", { withTimezone: true }),
    amountPaidCents: integer("amount_paid_cents"),
    conversionEvent: text("conversion_event"), // 'subscribed' | 'upgraded' | 'churned'
  },
  (table) => [
    index("pricing_experiments_key_variant_idx").on(table.experimentKey, table.variantKey),
    index("pricing_experiments_org_idx").on(table.organizationId),
    index("pricing_experiments_visitor_idx").on(table.visitorId),
  ],
);
export type PricingExperiment = typeof pricingExperiments.$inferSelect;
export type InsertPricingExperiment = typeof pricingExperiments.$inferInsert;

// ─── Panel-300 #34 — fair-lending audit + RESPA referral-fee transparency ─
// Adversarial-stress + security-compliance + customers-verticals.
// Monthly disparate-impact analysis (>5% divergence in approval rate
// across protected classes flags). RESPA referral-fee table feeds
// public /transparency/vendor-partnerships page.
export const fairLendingAuditRuns = pgTable(
  "fair_lending_audit_runs",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").notNull(),
    periodKey: text("period_key").notNull(), // YYYY-MM
    sampleSize: integer("sample_size").notNull(),
    approvalRateOverall: numeric("approval_rate_overall"),
    approvalRateByCategory: jsonb("approval_rate_by_category"), // {protected_class: rate}
    maxDivergencePct: numeric("max_divergence_pct"),
    status: text("status").notNull(), // ok | divergent | insufficient_sample
    runAt: timestamp("run_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("fair_lending_org_period_idx").on(table.organizationId, table.periodKey),
  ],
);
export type FairLendingAuditRun = typeof fairLendingAuditRuns.$inferSelect;

export const vendorReferralFees = pgTable(
  "vendor_referral_fees",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    vendor: text("vendor").notNull(),
    relationshipKind: text("relationship_kind").notNull(), // affiliate | reseller | referral
    feeStructure: text("fee_structure").notNull(), // 'flat $X' | 'pct of customer revenue' | 'volume bonus'
    feeAmountCents: integer("fee_amount_cents"),
    feePct: numeric("fee_pct"),
    publicDisclosed: boolean("public_disclosed").notNull().default(false),
    disclosedAt: timestamp("disclosed_at", { withTimezone: true }),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("vendor_referral_fees_vendor_idx").on(table.vendor),
    index("vendor_referral_fees_disclosed_idx").on(table.publicDisclosed),
  ],
);
export type VendorReferralFee = typeof vendorReferralFees.$inferSelect;

// ─── Panel-300 #9 — reconciliation rules + run history ──────────────────
// Adjacent-industries (Yusra) + executive-strategy (Marisol). Nightly
// cron compares source-system totals against AcreOS DB totals; if
// divergence > tolerance, log + alert. Replaces "trust the webhook"
// with "verify the webhook landed."
export const reconciliationRules = pgTable(
  "reconciliation_rules",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    sourceSystem: text("source_system").notNull(), // stripe | wire | irs_1099 | sendgrid
    entityType: text("entity_type").notNull(), // subscription | invoice | wire_transfer | 1099_filing | email_send
    aggregationKey: text("aggregation_key").notNull(), // e.g. "monthly_invoice_total"
    expectedQuery: text("expected_query"), // SQL query (or descriptor) for AcreOS-side total
    toleranceDollars: numeric("tolerance_dollars").notNull().default("1.00"),
    enabled: boolean("enabled").notNull().default(true),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("reconciliation_rules_key_idx").on(
      table.sourceSystem,
      table.entityType,
      table.aggregationKey,
    ),
  ],
);
export type ReconciliationRule = typeof reconciliationRules.$inferSelect;
export type InsertReconciliationRule = typeof reconciliationRules.$inferInsert;

export const reconciliationRuns = pgTable(
  "reconciliation_runs",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    ruleId: varchar("rule_id").notNull(),
    runAt: timestamp("run_at", { withTimezone: true }).notNull().defaultNow(),
    sourceTotal: numeric("source_total"),
    acreosTotal: numeric("acreos_total"),
    differenceDollars: numeric("difference_dollars"),
    status: text("status").notNull(), // ok | divergent | failing | indeterminate (REC-DEF-1: source total is a lower bound — unresolved-customer invoices excluded and reported in error_message)
    errorMessage: text("error_message"),
  },
  (table) => [
    index("reconciliation_runs_rule_run_idx").on(table.ruleId, table.runAt),
    index("reconciliation_runs_status_idx").on(table.status),
  ],
);
export type ReconciliationRun = typeof reconciliationRuns.$inferSelect;

// ─── Panel-300 #10 + #20 — statutory form registry + disclosure timing ──
// Domain-real-estate + adjacent-industries + adversarial-stress. Per-state
// forms with version + attorney-review status; disclosure-timing cron
// fires off `closing_date - 3 days` automatically so TILA timing is
// never violated by a manual workflow.
export const statutoryForms = pgTable(
  "statutory_forms",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    state: text("state").notNull(), // 'TX' | 'CA' | 'NY' etc.
    formKey: text("form_key").notNull(), // 'contract_for_deed' | 'fcra_disclosure' | 'tila_disclosure'
    statuteCitation: text("statute_citation"),
    version: text("version").notNull(),
    body: text("body").notNull(),
    attorneyReviewedAt: timestamp("attorney_reviewed_at", { withTimezone: true }),
    attorneyReviewer: text("attorney_reviewer"),
    enabled: boolean("enabled").notNull().default(false), // disabled by default; flip after attorney sign-off
    expiresAt: timestamp("expires_at", { withTimezone: true }), // 2-year resign cadence
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("statutory_forms_state_key_version_idx").on(
      table.state,
      table.formKey,
      table.version,
    ),
    index("statutory_forms_enabled_idx").on(table.enabled),
  ],
);
export type StatutoryForm = typeof statutoryForms.$inferSelect;
export type InsertStatutoryForm = typeof statutoryForms.$inferInsert;

export const disclosureTimingScheduled = pgTable(
  "disclosure_timing_scheduled",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").notNull(),
    dealId: integer("deal_id"),
    propertyId: integer("property_id"),
    statutoryFormId: varchar("statutory_form_id").notNull(),
    closingDate: timestamp("closing_date", { withTimezone: true }).notNull(),
    sendDate: timestamp("send_date", { withTimezone: true }).notNull(), // closing_date - 3 days
    sentAt: timestamp("sent_at", { withTimezone: true }),
    status: text("status").notNull().default("scheduled"), // scheduled | sent | skipped | failed
    sendErrorMessage: text("send_error_message"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("disclosure_timing_send_date_idx").on(table.sendDate, table.status),
    index("disclosure_timing_org_idx").on(table.organizationId),
  ],
);
export type DisclosureTimingScheduled = typeof disclosureTimingScheduled.$inferSelect;

// ─── Panel-300 G3 — auth-fail lockout tracker ────────────────────────────
// Adversarial-stress (Magdalena, Galvin) + security-compliance: record
// failed auth attempts per (ip, email) tuple; lock after 5 failures within
// 15 minutes. Service helper reads + writes this table; route layer calls
// recordAuthFailure() on each failed login.
export const authFailAttempts = pgTable(
  "auth_fail_attempts",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    ip: text("ip"),
    email: text("email"),
    attemptedAt: timestamp("attempted_at", { withTimezone: true }).notNull().defaultNow(),
    failureReason: text("failure_reason"), // password | mfa | session | unknown
    userAgent: text("user_agent"),
  },
  (table) => [
    index("auth_fail_attempts_ip_idx").on(table.ip, table.attemptedAt),
    index("auth_fail_attempts_email_idx").on(table.email, table.attemptedAt),
  ],
);
export type AuthFailAttempt = typeof authFailAttempts.$inferSelect;
export type InsertAuthFailAttempt = typeof authFailAttempts.$inferInsert;

// ─── FW-WYNNE-3 (push-forward 2026-05-08): data-retention policy ─────────
// Wynne's 180-day item (180-14). One row per (table_key, retention_kind).
// Holds the policy that the nightly retention job consults. table_key
// references actual tables (leads, properties, audit_events, etc).
// retention_kind ∈ {hard_delete | anonymize | archive}.
export const retentionPolicies = pgTable(
  "retention_policies",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    tableKey: text("table_key").notNull(), // 'leads' | 'audit_events' | etc
    retentionKind: text("retention_kind").notNull(), // hard_delete | anonymize | archive
    retentionDays: integer("retention_days").notNull(),
    legalBasis: text("legal_basis"), // citation for why we keep this long
    enabled: boolean("enabled").notNull().default(true),
    lastRunAt: timestamp("last_run_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("retention_policies_table_idx").on(table.tableKey),
  ],
);
export type RetentionPolicy = typeof retentionPolicies.$inferSelect;
export type InsertRetentionPolicy = typeof retentionPolicies.$inferInsert;

// ─── FW-CAMILA-2 (push-forward 2026-05-08): D7 NPS micro-survey ──────────
// Camila's 180-day item (180-7). One row per (org, surveyDate). Score 0-10.
// Score wired into customer-health rollup downstream.
export const npsMicroSurveys = pgTable(
  "nps_micro_surveys",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").notNull(),
    userId: text("user_id"),
    score: integer("score").notNull(), // 0-10
    comment: text("comment"),
    surveyTrigger: text("survey_trigger").notNull().default("d7"), // d7 | d30 | adhoc
    submittedAt: timestamp("submitted_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    index("nps_micro_org_idx").on(table.organizationId, table.submittedAt),
  ],
);
export type NpsMicroSurvey = typeof npsMicroSurveys.$inferSelect;
export type InsertNpsMicroSurvey = typeof npsMicroSurveys.$inferInsert;

// ─── FW-CAMILA-3 (push-forward 2026-05-08): pre-churn ladder automation ──
// Camila's 180-day item (180-8). Activity-silence escalation: 5d/10d/14d/
// 21d/30d ladder. One row per (org, rung) so we don't re-fire the same
// rung. status flips to 'recovered' if activity resumes; 'churned' if
// 30d hits with no activity.
export const preChurnRungs = pgTable(
  "pre_churn_rungs",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").notNull(),
    rung: text("rung").notNull(), // d5 | d10 | d14 | d21 | d30
    firedAt: timestamp("fired_at", { withTimezone: true }).notNull().defaultNow(),
    status: text("status").notNull().default("fired"), // fired | recovered | churned
    notes: text("notes"),
  },
  (table) => [
    uniqueIndex("pre_churn_rungs_org_rung_idx").on(table.organizationId, table.rung),
    index("pre_churn_rungs_status_idx").on(table.status),
  ],
);
export type PreChurnRung = typeof preChurnRungs.$inferSelect;
export type InsertPreChurnRung = typeof preChurnRungs.$inferInsert;

// ─── FW-WYNNE-2 (push-forward 2026-05-08): substantive FCRA attestation ──
// Wynne's 180-day item (180-15). The current annual attestation is a
// checkbox; this column captures the structured form: which permissible-
// purpose category, what specific use-case, what data category. Stored as
// jsonb on the existing `fcra_attestations` row via a new column. Keeps
// backward-compat (NULL means legacy checkbox).
// (column added via ALTER on fcra_attestations in scripts/migrate.mjs)

// ─── FW-TEGAN-1 + FW-ASHOK-1 (push-forward 2026-05-08): vertical packs ───
// REPURPOSED 2026-10-18 (founder decision): verticals are INCLUDED profiles,
// not paid add-ons — a customer's subscription price is determined ONLY by
// tier. This table now tracks which verticals an org has SELECTED (free,
// via POST /api/verticals/select), not purchased. One row per
// (organization, pack_key) — the org has a vertical selected when
// status='active' AND (cancel_at IS NULL OR cancel_at > now()).
// Purchase-era columns (billing_interval, price_cents,
// stripe_subscription_item_id) are vestigial: new selection rows write
// price_cents=0 and leave them null/default. Kept (not dropped) so the
// table's history stays queryable and no migration is needed on an empty
// table — every row predating the decision describes a purchase that can no
// longer exist (products archived, checkout route removed).
export const orgVerticalPacks = pgTable(
  "org_vertical_packs",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").notNull(),
    packKey: text("pack_key").notNull(), // note_investor | buy_and_hold | etc
    status: text("status").notNull().default("active"), // active | cancelled | past_due
    activatedAt: timestamp("activated_at", { withTimezone: true }).notNull().defaultNow(),
    cancelAt: timestamp("cancel_at", { withTimezone: true }),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    billingInterval: text("billing_interval").notNull().default("monthly"),
    priceCents: integer("price_cents").notNull(),
    stripeSubscriptionItemId: text("stripe_subscription_item_id"),
    activatedBy: text("activated_by"), // user_id
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("org_vertical_packs_org_pack_idx").on(table.organizationId, table.packKey),
    index("org_vertical_packs_status_idx").on(table.status),
  ],
);
export type OrgVerticalPack = typeof orgVerticalPacks.$inferSelect;
export type InsertOrgVerticalPack = typeof orgVerticalPacks.$inferInsert;

// ─── FW-MARISOL-2 (push-forward 2026-05-08): ASC 606 revenue recognition ──
// Marisol/Ashok/Harlowe/Bryn/Tegan all converged: annual subscriptions
// violate ASC 606 unless we defer + recognize ratably. One row per
// (organization, period_key) — period_key is "YYYY-MM" so we can re-run
// the recognition cron idempotently. recognized_cents is what hits the
// P&L this month; deferred_cents is the unrecognized balance carried
// forward. Source distinguishes monthly_sub / annual_sub / credit_topup
// so the founder can audit which subscription type drove which row.
export const revenueRecognitionPeriods = pgTable(
  "revenue_recognition_periods",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").notNull(),
    periodKey: text("period_key").notNull(), // "2026-05"
    periodStart: timestamp("period_start", { withTimezone: true }).notNull(),
    periodEnd: timestamp("period_end", { withTimezone: true }).notNull(),
    source: text("source").notNull(), // monthly_sub | annual_sub | credit_topup
    tier: text("tier"),
    billingInterval: text("billing_interval"), // monthly | yearly
    recognizedCents: integer("recognized_cents").notNull().default(0),
    deferredCents: integer("deferred_cents").notNull().default(0),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("rev_recog_org_period_source_idx").on(
      table.organizationId,
      table.periodKey,
      table.source,
    ),
    index("rev_recog_period_idx").on(table.periodKey),
  ],
);
export type RevenueRecognitionPeriod = typeof revenueRecognitionPeriods.$inferSelect;
export type InsertRevenueRecognitionPeriod = typeof revenueRecognitionPeriods.$inferInsert;

// ============================================
// SUBSCRIPTION HISTORY (Reactivation context — Renoir §1-§2)
// ============================================
//
// Priced lifecycle audit log. Each row captures a subscribed / tier_changed /
// canceled / reactivated event with the price + interval at that moment so
// the reactivation flow can show "you were on Operator @ $49/mo when you
// cancelled" and compute total active tenure across multiple lifecycles.

export const subscriptionHistory = pgTable("subscription_history", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
  eventType: text("event_type").notNull(), // subscribed | tier_changed | canceled | reactivated
  tier: text("tier"), // nullable for canceled
  billingInterval: text("billing_interval"), // monthly | yearly | null
  priceCents: integer("price_cents"),
  eventAt: timestamp("event_at").defaultNow().notNull(),
  metadata: jsonb("metadata").default({}).notNull(),
});

export const insertSubscriptionHistorySchema = createInsertSchema(subscriptionHistory).omit({
  id: true,
  eventAt: true,
});
export type InsertSubscriptionHistory = z.infer<typeof insertSubscriptionHistorySchema>;
export type SubscriptionHistoryRow = typeof subscriptionHistory.$inferSelect;

// ============================================
// MRR SNAPSHOTS (roadmap W4.5, 2026-07)
// ============================================
// Weekly point-in-time MRR so week-over-week growth is computed from
// HISTORY instead of defaulting to zero (which made the runway "upside"
// scenario identical to base since launch). Written by the
// mrr_snapshot_weekly job; read by runwayModel + founder bridge.

export const mrrSnapshots = pgTable("mrr_snapshots", {
  id: serial("id").primaryKey(),
  capturedAt: timestamp("captured_at").defaultNow().notNull(),
  mrrCents: integer("mrr_cents").notNull(),
  payingOrgs: integer("paying_orgs").notNull().default(0),
});

// ── 0197 — Marketing spend ledger (the CAC numerator) ───────────────────────
// Until this table existed the unit-economics dashboard honestly reported
// cacAvailable:false and the budget ramp computed CAC from AI-dispatch spend
// alone — real ad dollars had no ledger anywhere (2026-07-07 cost audit).
// One row per spend entry. PLATFORM-GLOBAL (no organization_id): this is
// AcreOS's own acquisition spend, not tenant data. Sources: 'manual'
// (founder-entered), 'ad_provider' (a future Meta/Google spend-sync), or
// 'autopilot'. Amounts are ACTUALS — never record budgets/commitments here;
// a budget is not spend (no-fabrication).
//
// Mirrors scripts/migrate.mjs STATEMENTS + migrations/0197_marketing_spend.sql.
export const marketingSpend = pgTable("marketing_spend", {
  id: serial("id").primaryKey(),
  // "meta" | "google" | "content" | "referral" | "sponsorship" | "other"
  channel: text("channel").notNull(),
  amountCents: integer("amount_cents").notNull(),
  // The date the spend occurred (provider-reported date for synced rows).
  spentAt: timestamp("spent_at").notNull(),
  // "manual" | "ad_provider" | "autopilot"
  source: text("source").notNull().default("manual"),
  // Provider-side campaign id / name, when known.
  campaignRef: text("campaign_ref"),
  note: text("note"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => ({
  bySpentAt: index("marketing_spend_spent_at_idx").on(table.spentAt),
  byChannelSpentAt: index("marketing_spend_channel_spent_at_idx").on(
    table.channel,
    table.spentAt,
  ),
}));

export type MarketingSpendEntry = typeof marketingSpend.$inferSelect;

// ── 0201 — County market signals (Open-Data Program Phase 2.1/2.2) ──────────
// PLATFORM-GLOBAL reference data (no organization_id, like marketing_spend)
// feeding the County Opportunity Score. Ingested by the irs_soi_migration_v1 /
// census_bps_permits_v1 ETL jobs (server/services/etlHandlers.ts); read via
// server/services/openData/countyMarketSignals.ts.
//
// county_migration_summary: one row per (county, IRS filing year 'YYZZ').
// Values come from the IRS-published per-county "Total Migration-US and
// Foreign" summary rows — never summed from suppressed pair detail. AGI is
// in thousands of dollars as published; IRS-suppressed values (-1) are NULL.
//
// Mirrors scripts/migrate.mjs STATEMENTS + migrations/0201_county_market_signals.sql.
export const countyMigrationSummary = pgTable("county_migration_summary", {
  id: serial("id").primaryKey(),
  stateFips: text("state_fips").notNull(),
  countyFips: text("county_fips").notNull(),
  // IRS filing-year pair label, e.g. '2122' = tax years 2021→2022.
  filingYear: text("filing_year").notNull(),
  inflowReturns: integer("inflow_returns"),
  inflowIndividuals: integer("inflow_individuals"),
  inflowAgiThousands: bigint("inflow_agi_thousands", { mode: "number" }),
  outflowReturns: integer("outflow_returns"),
  outflowIndividuals: integer("outflow_individuals"),
  outflowAgiThousands: bigint("outflow_agi_thousands", { mode: "number" }),
  netReturns: integer("net_returns"),
  netAgiThousands: bigint("net_agi_thousands", { mode: "number" }),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  byFipsYear: uniqueIndex("county_migration_summary_fips_year_idx").on(
    table.stateFips,
    table.countyFips,
    table.filingYear,
  ),
}));

export type CountyMigrationSummaryRow = typeof countyMigrationSummary.$inferSelect;

// county_building_permits: Census BPS annual county permit UNITS (co{YYYY}a.txt).
// single_family = 1-unit structures; multi_family = 2 + 3-4 + 5+ unit
// structures; total = the sum. Covers permit-issuing places only — rural
// non-permitting counties are simply absent (never estimated here).
export const countyBuildingPermits = pgTable("county_building_permits", {
  id: serial("id").primaryKey(),
  stateFips: text("state_fips").notNull(),
  countyFips: text("county_fips").notNull(),
  year: integer("year").notNull(),
  totalUnits: integer("total_units").notNull(),
  singleFamilyUnits: integer("single_family_units").notNull(),
  multiFamilyUnits: integer("multi_family_units").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  byFipsYear: uniqueIndex("county_building_permits_fips_year_idx").on(
    table.stateFips,
    table.countyFips,
    table.year,
  ),
}));

export type CountyBuildingPermitsRow = typeof countyBuildingPermits.$inferSelect;

// ── 0202 — County employment & wages (Open-Data Program Phase 2.3) ──────────
// county_employment_wages: BLS QCEW annual county averages from the keyless
// open-data slice (data.bls.gov/cew/data/api/{year}/a/industry/10.csv,
// industry 10 = total all industries). Filtered to own_code=0 +
// agglvl_code=70 (county, total covered, all ownerships) — national/state/
// MSA rollups, per-ownership detail, and the XX999 "unknown or undefined"
// pseudo-counties never land here. BLS-suppressed counties (disclosure_code
// 'N', published as zeros) store NULL employment/wage — nulls are honest;
// establishment counts stay published even under suppression and are kept.
// Ingested by the bls_qcew_employment_v1 ETL job (server/services/
// etlHandlers.ts); read via server/services/openData/countyMarketSignals.ts.
//
// Mirrors scripts/migrate.mjs STATEMENTS + migrations/0202_county_employment_wages.sql.
export const countyEmploymentWages = pgTable("county_employment_wages", {
  id: serial("id").primaryKey(),
  stateFips: text("state_fips").notNull(),
  countyFips: text("county_fips").notNull(),
  year: integer("year").notNull(),
  // Annual average of monthly employment levels (QCEW annual_avg_emplvl).
  avgEmployment: integer("avg_employment"),
  // Annual average weekly wage in whole dollars (QCEW annual_avg_wkly_wage).
  avgWeeklyWage: integer("avg_weekly_wage"),
  // Annual average establishment count (QCEW annual_avg_estabs).
  establishments: integer("establishments"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
}, (table) => ({
  byFipsYear: uniqueIndex("county_employment_wages_fips_year_idx").on(
    table.stateFips,
    table.countyFips,
    table.year,
  ),
}));

export type CountyEmploymentWagesRow = typeof countyEmploymentWages.$inferSelect;

export const customerConcentration = pgTable("customer_concentration", {
  id: serial("id").primaryKey(),
  computedAt: timestamp("computed_at", { withTimezone: true }).defaultNow().notNull(),
  topMrrPctSingle: numeric("top_mrr_pct_single", { precision: 5, scale: 2 }).notNull().default("0"),
  topMrrPctTop3: numeric("top_mrr_pct_top3", { precision: 5, scale: 2 }).notNull().default("0"),
  totalMrrCents: bigint("total_mrr_cents", { mode: "number" }).notNull().default(0),
  activeOrgCount: integer("active_org_count").notNull().default(0),
  snapshot: jsonb("snapshot").$type<{
    topOrgs: Array<{
      organizationId: number;
      name: string;
      tier: string;
      billingInterval: string;
      mrrCents: number;
      pctOfTotal: number;
    }>;
  }>().notNull().default({ topOrgs: [] }),
  alertTriggered: boolean("alert_triggered").notNull().default(false),
  alertSeverity: text("alert_severity"), // null | 'warning' | 'critical'
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
});

export const insertCustomerConcentrationSchema = createInsertSchema(customerConcentration).omit({
  id: true,
  computedAt: true,
  createdAt: true,
});
export type InsertCustomerConcentration = z.infer<typeof insertCustomerConcentrationSchema>;
export type CustomerConcentrationRow = typeof customerConcentration.$inferSelect;

// Concentration alert thresholds — kept here so the job and dashboard share
// the same numbers. Adjust both via this constant only.
export const CONCENTRATION_THRESHOLDS = {
  singleCustomerCriticalPct: 20, // > 20% in one customer is critical
  top3CustomersWarningPct: 40,   // > 40% in top three is a warning
} as const;

// ============================================
// CUSTOMER UNIT ECONOMICS (Lavender Week 12)
// ============================================
// Per-org per-day rollup of MRR vs total COGS — variable (AI / mail / SMS /
// email / skip-trace) plus a fair share of fixed infra (Fly / Postgres /
// Clerk / Sentry). Computed nightly by services/unitEconomics.ts and read by
// /founder/unit-economics. See migrations/0063_customer_unit_economics.sql
// for column-by-column rationale.
//
// The unique (organizationId, computedDate) constraint means re-running the
// job on the same day upserts in place; that keeps the fixed-cost share
// from double-counting and gives the trend chart one clean point per day.

export const customerUnitEconomics = pgTable("customer_unit_economics", {
  id: serial("id").primaryKey(),
  organizationId: integer("organization_id")
    .references(() => organizations.id, { onDelete: "cascade" })
    .notNull(),
  computedAt: timestamp("computed_at", { withTimezone: true }).defaultNow().notNull(),
  computedDate: date("computed_date").defaultNow().notNull(),
  windowDays: integer("window_days").notNull().default(30),

  mrrUsd: numeric("mrr_usd", { precision: 12, scale: 6 }).notNull().default("0"),

  aiCostUsd: numeric("ai_cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
  directMailCostUsd: numeric("direct_mail_cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
  smsCostUsd: numeric("sms_cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
  emailCostUsd: numeric("email_cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
  skipTraceCostUsd: numeric("skip_trace_cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),

  fixedCostShareUsd: numeric("fixed_cost_share_usd", { precision: 12, scale: 6 }).notNull().default("0"),

  totalCogsUsd: numeric("total_cogs_usd", { precision: 12, scale: 6 }).notNull().default("0"),
  profitMarginUsd: numeric("profit_margin_usd", { precision: 12, scale: 6 }).notNull().default("0"),
  profitMarginPct: numeric("profit_margin_pct", { precision: 7, scale: 2 }).notNull().default("0"),

  aiCallCount: integer("ai_call_count").notNull().default(0),
  smsCount: integer("sms_count").notNull().default(0),
  emailCount: integer("email_count").notNull().default(0),
  directMailPieces: integer("direct_mail_pieces").notNull().default(0),
  skipTraceCount: integer("skip_trace_count").notNull().default(0),

  // breakdown.aiByFeature, breakdown.fixedCostInputs, breakdown.notes etc.
  breakdown: jsonb("breakdown").$type<{
    aiByFeature?: Record<string, { usd: number; calls: number }>;
    notes?: string[];
    fixedCostInputs?: {
      flyMonthlyUsd: number;
      postgresMonthlyUsd: number;
      clerkMonthlyUsd: number;
      sentryMonthlyUsd: number;
      activeCustomers: number;
    };
  }>().notNull().default({}),

  consecutiveUnprofitableDays: integer("consecutive_unprofitable_days").notNull().default(0),
}, (table) => [
  uniqueIndex("customer_unit_economics_org_date_uniq").on(
    table.organizationId,
    table.computedDate,
  ),
  index("customer_unit_economics_org_computed_idx").on(
    table.organizationId,
    table.computedAt,
  ),
  index("customer_unit_economics_computed_date_idx").on(table.computedDate),
  index("customer_unit_economics_margin_idx").on(table.profitMarginUsd),
]);

export const insertCustomerUnitEconomicsSchema = createInsertSchema(customerUnitEconomics).omit({
  id: true,
  computedAt: true,
});
export type InsertCustomerUnitEconomics = z.infer<typeof insertCustomerUnitEconomicsSchema>;
export type CustomerUnitEconomicsRow = typeof customerUnitEconomics.$inferSelect;

// Default fixed-cost inputs (USD per month). Sourced from the actual Fly +
// Neon + Clerk + Sentry invoices; nudge as the infra footprint grows. The
// unit-economics service divides these by the active-customer count to
// derive each org's fair share. Kept here so jobs and dashboards can share
// the same numbers.
export const FIXED_COST_INPUTS_USD_MONTHLY = {
  fly: 50,         // Fly compute (web + worker) — typical 2 machine fleet
  postgres: 25,    // Neon/Postgres baseline
  clerk: 25,       // Clerk MAU floor
  sentry: 26,      // Sentry team plan
} as const;

// Threshold for filing a "customer X is unprofitable for 7d" alert.
export const UNPROFITABLE_ALERT_DAYS = 7;
